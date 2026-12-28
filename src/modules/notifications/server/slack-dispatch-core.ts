import { createHash } from "node:crypto";

import type {
  SlackDispatchEventInput,
  SlackNotificationEventType,
} from "../types";
import { decryptSlackCredentials, type SlackStoredCredentials } from "./slack-crypto";
import {
  buildSlackNotificationPayload,
  sanitizeErrorForLog,
  sanitizeEventContext,
} from "./slack-payload";
import {
  validateSlackChannelId,
  validateSlackWebhookUrl,
} from "./slack-validation";

export type SlackAuthMode = "webhook" | "oauth";
export type SlackIntegrationStatus = "active" | "revoked";
export type SlackDeliveryStatus = "pending" | "sent" | "failed" | "skipped";

export interface SlackDestinationRecord {
  id: string;
  userId: string;
  authMode: SlackAuthMode;
  status: SlackIntegrationStatus;
  channelId: string | null;
  channelName: string | null;
  maskedDestination: string;
  encryptedCredentials: string;
  enabledEvents: string[];
}

export interface SlackDeliveryRecord {
  id: string;
  integrationId: string;
  userId: string;
  meetingId: string | null;
  eventType: string;
  dedupKey: string;
  status: SlackDeliveryStatus;
  attemptCount: number;
  httpStatus: number | null;
  errorMessage: string | null;
  eventContext: Record<string, unknown> | null;
  payloadPreview: Record<string, unknown> | null;
  lastAttemptAt: Date | null;
  sentAt: Date | null;
}

export interface SlackDeliveryStore {
  getDestinationById(integrationId: string): Promise<SlackDestinationRecord | null>;
  claimDelivery(input: {
    integrationId: string;
    userId: string;
    meetingId: string;
    eventType: SlackNotificationEventType;
    dedupKey: string;
    eventContext: Record<string, unknown>;
    payloadPreview: Record<string, unknown>;
  }): Promise<{ claimed: true; deliveryId: string } | { claimed: false }>;
  getDeliveryById(
    deliveryId: string,
    userId: string
  ): Promise<SlackDeliveryRecord | null>;
  getDeliveryByDedupKey(
    integrationId: string,
    dedupKey: string
  ): Promise<SlackDeliveryRecord | null>;
  markDeliverySent(input: {
    deliveryId: string;
    attemptCount: number;
    httpStatus: number;
    now: Date;
  }): Promise<void>;
  markDeliveryFailed(input: {
    deliveryId: string;
    attemptCount: number;
    httpStatus: number | null;
    errorMessage: string;
    now: Date;
  }): Promise<void>;
  markDeliverySkipped(input: {
    deliveryId: string;
    errorMessage: string;
    now: Date;
  }): Promise<void>;
}

export type FetchLike = (
  input: string,
  init?: RequestInit
) => Promise<Response>;

const SLACK_CHAT_POST_MESSAGE_URL = "https://slack.com/api/chat.postMessage";
const DEFAULT_SEND_TIMEOUT_MS = 10_000;
const NON_RETRYABLE_SLACK_ERRORS = new Set([
  "invalid_auth",
  "token_revoked",
  "account_inactive",
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "missing_scope",
  "invalid_arguments",
  "no_text",
]);

/**
 * Generates a deterministic deduplication key for a lifecycle event on a
 * specific Slack destination so duplicate triggers never spam channels.
 */
export function buildLifecycleDedupKey(
  integrationId: string,
  eventType: SlackNotificationEventType,
  meetingId: string,
  lifecycleKey?: string | null
): string {
  const normalizedSuffix = lifecycleKey?.trim() || "default";
  return createHash("sha256")
    .update(
      `${integrationId}:${eventType}:${meetingId.trim()}:${normalizedSuffix}`,
      "utf8"
    )
    .digest("hex");
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export interface SendSlackResult {
  ok: boolean;
  retryable: boolean;
  skipped?: boolean;
  httpStatus: number | null;
  errorMessage: string | null;
}

/**
 * Sends a pre-built, redacted payload to a Slack destination using either an
 * incoming webhook URL or an OAuth bot token.
 */
export async function sendSlackMessage(options: {
  destination: SlackDestinationRecord;
  credentials: SlackStoredCredentials;
  payload: ReturnType<typeof buildSlackNotificationPayload>;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}): Promise<SendSlackResult> {
  const { destination, credentials, payload } = options;
  if (destination.status !== "active") {
    return {
      ok: false,
      retryable: false,
      skipped: true,
      httpStatus: null,
      errorMessage: "Slack integration has been revoked.",
    };
  }

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (destination.authMode === "webhook") {
      if (credentials.authMode !== "webhook") {
        return {
          ok: false,
          retryable: false,
          httpStatus: null,
          errorMessage: "Mismatched Slack webhook credentials.",
        };
      }
      const urlCheck = validateSlackWebhookUrl(credentials.webhookUrl);
      if (!urlCheck.ok) {
        return {
          ok: false,
          retryable: false,
          httpStatus: null,
          errorMessage: urlCheck.error,
        };
      }

      const response = await fetchFn(urlCheck.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: payload.text,
          blocks: payload.blocks,
        }),
        signal: controller.signal,
      });

      if (response.ok) {
        return {
          ok: true,
          retryable: false,
          httpStatus: response.status,
          errorMessage: null,
        };
      }

      const bodyText = sanitizeErrorForLog(await response.text().catch(() => ""));
      return {
        ok: false,
        retryable: isRetryableHttpStatus(response.status),
        httpStatus: response.status,
        errorMessage:
          bodyText || `Slack webhook returned HTTP ${response.status}.`,
      };
    }

    // OAuth mode via chat.postMessage
    if (credentials.authMode !== "oauth") {
      return {
        ok: false,
        retryable: false,
        httpStatus: null,
        errorMessage: "Mismatched Slack OAuth credentials.",
      };
    }
    if (!destination.channelId || !validateSlackChannelId(destination.channelId)) {
      return {
        ok: false,
        retryable: false,
        httpStatus: null,
        errorMessage: "No valid Slack channel is selected for this integration.",
      };
    }

    const response = await fetchFn(SLACK_CHAT_POST_MESSAGE_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${credentials.botToken}`,
      },
      body: JSON.stringify({
        channel: destination.channelId,
        text: payload.text,
        blocks: payload.blocks,
      }),
      signal: controller.signal,
    });

    const data = (await response.json().catch(() => null)) as {
      ok?: boolean;
      error?: string;
    } | null;

    if (response.ok && data?.ok === true) {
      return {
        ok: true,
        retryable: false,
        httpStatus: response.status,
        errorMessage: null,
      };
    }

    const slackError = data?.error ? String(data.error) : "";
    const retryable =
      isRetryableHttpStatus(response.status) ||
      (slackError !== "" && !NON_RETRYABLE_SLACK_ERRORS.has(slackError));

    return {
      ok: false,
      retryable,
      httpStatus: response.status,
      errorMessage: sanitizeErrorForLog(
        slackError || `Slack API returned HTTP ${response.status}.`
      ),
    };
  } catch (error) {
    return {
      ok: false,
      retryable: true,
      httpStatus: null,
      errorMessage: sanitizeErrorForLog(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface DispatchOutcome {
  outcome:
    | "sent"
    | "failed"
    | "duplicate"
    | "revoked"
    | "not_subscribed"
    | "unauthorized";
  retryable: boolean;
  deliveryId?: string;
  httpStatus?: number | null;
  errorMessage?: string | null;
}

/**
 * Dispatches one lifecycle event to a single Slack destination while enforcing
 * workspace ownership, active status (revocation), opt-in event configuration,
 * deduplication, credential decryption, and audit logging.
 */
export async function dispatchSlackToDestination(options: {
  store: SlackDeliveryStore;
  destination: SlackDestinationRecord;
  event: SlackDispatchEventInput;
  encryptionSecret: string;
  fetchFn?: FetchLike;
  appUrl?: string | null;
  now?: Date;
  allowRetryOnExistingFailure?: boolean;
}): Promise<DispatchOutcome> {
  const { store, destination, event, encryptionSecret } = options;
  const now = options.now ?? new Date();

  if (destination.userId !== event.userId) {
    return { outcome: "unauthorized", retryable: false };
  }

  if (destination.status !== "active") {
    return { outcome: "revoked", retryable: false };
  }

  if (!destination.enabledEvents.includes(event.eventType)) {
    return { outcome: "not_subscribed", retryable: false };
  }

  const dedupKey = buildLifecycleDedupKey(
    destination.id,
    event.eventType,
    event.meetingId,
    event.lifecycleKey
  );

  const payload = buildSlackNotificationPayload(event, {
    appUrl: options.appUrl,
    channelId: destination.channelId,
  });

  const claimResult = await store.claimDelivery({
    integrationId: destination.id,
    userId: event.userId,
    meetingId: event.meetingId,
    eventType: event.eventType,
    dedupKey,
    eventContext: sanitizeEventContext(event),
    payloadPreview: payload.sanitizedPreview as unknown as Record<
      string,
      unknown
    >,
  });

  if (!claimResult.claimed) {
    if (options.allowRetryOnExistingFailure) {
      const existing = await store.getDeliveryByDedupKey(
        destination.id,
        dedupKey
      );
      if (existing && existing.status === "failed") {
        return retrySlackDeliveryById({
          store,
          deliveryId: existing.id,
          userId: event.userId,
          encryptionSecret,
          fetchFn: options.fetchFn,
          appUrl: options.appUrl,
          now,
        });
      }
    }
    return { outcome: "duplicate", retryable: false };
  }

  let credentials: SlackStoredCredentials;
  try {
    credentials = decryptSlackCredentials(
      destination.encryptedCredentials,
      encryptionSecret
    );
  } catch (error) {
    const errorMessage = sanitizeErrorForLog(error);
    await store.markDeliveryFailed({
      deliveryId: claimResult.deliveryId,
      attemptCount: 1,
      httpStatus: null,
      errorMessage,
      now,
    });
    return {
      outcome: "failed",
      retryable: false,
      deliveryId: claimResult.deliveryId,
      httpStatus: null,
      errorMessage,
    };
  }

  const result = await sendSlackMessage({
    destination,
    credentials,
    payload,
    fetchFn: options.fetchFn,
  });

  if (result.ok) {
    await store.markDeliverySent({
      deliveryId: claimResult.deliveryId,
      attemptCount: 1,
      httpStatus: result.httpStatus ?? 200,
      now,
    });
    return {
      outcome: "sent",
      retryable: false,
      deliveryId: claimResult.deliveryId,
      httpStatus: result.httpStatus,
    };
  }

  await store.markDeliveryFailed({
    deliveryId: claimResult.deliveryId,
    attemptCount: 1,
    httpStatus: result.httpStatus,
    errorMessage: result.errorMessage ?? "Slack delivery failed.",
    now,
  });

  return {
    outcome: "failed",
    retryable: result.retryable,
    deliveryId: claimResult.deliveryId,
    httpStatus: result.httpStatus,
    errorMessage: result.errorMessage,
  };
}

/**
 * Retries a previously failed delivery for the owning user, enforcing active
 * integration status so revoked destinations can never be retried.
 */
export async function retrySlackDeliveryById(options: {
  store: SlackDeliveryStore;
  deliveryId: string;
  userId: string;
  encryptionSecret: string;
  fetchFn?: FetchLike;
  appUrl?: string | null;
  now?: Date;
}): Promise<DispatchOutcome> {
  const { store, deliveryId, userId, encryptionSecret } = options;
  const now = options.now ?? new Date();

  const delivery = await store.getDeliveryById(deliveryId, userId);
  if (!delivery || delivery.userId !== userId) {
    return { outcome: "unauthorized", retryable: false };
  }

  if (delivery.status === "sent") {
    return {
      outcome: "duplicate",
      retryable: false,
      deliveryId: delivery.id,
    };
  }

  const destination = await store.getDestinationById(delivery.integrationId);
  if (!destination || destination.userId !== userId) {
    return { outcome: "unauthorized", retryable: false };
  }

  if (destination.status !== "active") {
    await store.markDeliverySkipped({
      deliveryId: delivery.id,
      errorMessage: "Slack integration was revoked; retry cancelled.",
      now,
    });
    return {
      outcome: "revoked",
      retryable: false,
      deliveryId: delivery.id,
    };
  }

  const nextAttempt = delivery.attemptCount + 1;
  const eventInput = rebuildEventFromDelivery(delivery);
  const payload = buildSlackNotificationPayload(eventInput, {
    appUrl: options.appUrl,
    channelId: destination.channelId,
  });

  let credentials: SlackStoredCredentials;
  try {
    credentials = decryptSlackCredentials(
      destination.encryptedCredentials,
      encryptionSecret
    );
  } catch (error) {
    const errorMessage = sanitizeErrorForLog(error);
    await store.markDeliveryFailed({
      deliveryId: delivery.id,
      attemptCount: nextAttempt,
      httpStatus: null,
      errorMessage,
      now,
    });
    return {
      outcome: "failed",
      retryable: false,
      deliveryId: delivery.id,
      httpStatus: null,
      errorMessage,
    };
  }

  const result = await sendSlackMessage({
    destination,
    credentials,
    payload,
    fetchFn: options.fetchFn,
  });

  if (result.ok) {
    await store.markDeliverySent({
      deliveryId: delivery.id,
      attemptCount: nextAttempt,
      httpStatus: result.httpStatus ?? 200,
      now,
    });
    return {
      outcome: "sent",
      retryable: false,
      deliveryId: delivery.id,
      httpStatus: result.httpStatus,
    };
  }

  await store.markDeliveryFailed({
    deliveryId: delivery.id,
    attemptCount: nextAttempt,
    httpStatus: result.httpStatus,
    errorMessage: result.errorMessage ?? "Slack delivery failed.",
    now,
  });

  return {
    outcome: "failed",
    retryable: result.retryable,
    deliveryId: delivery.id,
    httpStatus: result.httpStatus,
    errorMessage: result.errorMessage,
  };
}

function rebuildEventFromDelivery(
  delivery: SlackDeliveryRecord
): SlackDispatchEventInput {
  const ctx = delivery.eventContext ?? {};
  const preview = delivery.payloadPreview ?? {};
  const eventType = (delivery.eventType || "meeting.created") as SlackNotificationEventType;
  const meetingId =
    typeof ctx.meetingId === "string"
      ? ctx.meetingId
      : delivery.meetingId ?? "";
  const meetingName =
    typeof ctx.meetingName === "string"
      ? ctx.meetingName
      : typeof preview.meetingName === "string"
        ? preview.meetingName
        : "Untitled meeting";

  return {
    eventType,
    userId: delivery.userId,
    meetingId,
    meetingName,
    lifecycleKey:
      typeof ctx.lifecycleKey === "string" ? ctx.lifecycleKey : null,
    scheduledAt: typeof ctx.scheduledAt === "string" ? ctx.scheduledAt : null,
    durationSeconds:
      typeof ctx.durationSeconds === "number" ? ctx.durationSeconds : null,
    summaryPreview:
      typeof ctx.summaryPreview === "string" ? ctx.summaryPreview : null,
    followUpTasks: Array.isArray(ctx.followUpTasks)
      ? (ctx.followUpTasks as SlackDispatchEventInput["followUpTasks"])
      : undefined,
    followUpTaskCount:
      typeof ctx.followUpTaskCount === "number"
        ? ctx.followUpTaskCount
        : undefined,
  };
}

/**
 * Enqueues a Slack notification event while isolating any queue/network error
 * so meeting creation, cancellation, processing, and task extraction continue.
 */
export async function emitSlackLifecycleNotificationWith(
  sendEvent: (payload: {
    id: string;
    name: "notifications/slack.dispatch";
    data: SlackDispatchEventInput;
  }) => Promise<unknown>,
  event: SlackDispatchEventInput,
  onError: (meta: { eventType: string; meetingId: string; error: string }) => void = (
    meta
  ) => console.error("Failed to enqueue Slack notification", meta)
): Promise<{ enqueued: boolean }> {
  const lifecyclePart = event.lifecycleKey?.trim() || "default";
  const id = `slack:${event.eventType}:${event.meetingId}:${lifecyclePart}`;
  try {
    await sendEvent({
      id,
      name: "notifications/slack.dispatch",
      data: event,
    });
    return { enqueued: true };
  } catch (error) {
    onError({
      eventType: event.eventType,
      meetingId: event.meetingId,
      error: sanitizeErrorForLog(error),
    });
    return { enqueued: false };
  }
}
