import { nanoid } from "nanoid";

import type { WebhookDeliveryStatus, WebhookEventType } from "../schemas";
import { decryptWebhookSecret, signWebhookPayload } from "./crypto";
import {
  buildDeliveredPayload,
  buildWebhookEnvelope,
  classifyHttpStatus,
  computeRetryDelayMs,
  sanitizeResponsePreview,
} from "./payload";
import {
  dispatchSsrfSafeWebhookRequest,
  SSRFError,
  type DnsLookupFn,
  type HttpsTransportFn,
} from "./ssrf";

export interface StoredSubscription {
  id: string;
  userId: string;
  url: string;
  events: string[];
  includeTranscript: boolean;
  active: boolean;
  deletedAt: Date | null;
}

export interface StoredSubscriptionSecret {
  id: string;
  subscriptionId: string;
  secretEncrypted: string;
  version: number;
  isActive: boolean;
  revokedAt: Date | null;
}

export interface StoredWebhookEvent {
  id: string;
  userId: string;
  eventType: string;
  resourceType: string;
  resourceId: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

export const DEFAULT_DELIVERY_LEASE_MS = 60_000;
export const DEFAULT_PENDING_RECOVERY_AGE_MS = 60_000;

export interface StoredWebhookDelivery {
  id: string;
  userId: string;
  subscriptionId: string;
  secretId: string | null;
  eventId: string;
  idempotencyKey: string;
  status: WebhookDeliveryStatus;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt: Date | null;
  lockedAt?: Date | null;
  lastAttemptAt: Date | null;
  deliveredAt: Date | null;
  responseStatus: number | null;
  responseBodyPreview: string | null;
  errorMessage: string | null;
  requestDurationMs: number | null;
  createdAt?: Date;
}

export interface MatchingSubscriptionRecord {
  id: string;
  activeSecretId: string;
}

export interface DeliveryContext {
  delivery: StoredWebhookDelivery;
  event: StoredWebhookEvent | null;
  subscription: StoredSubscription | null;
  secret: StoredSubscriptionSecret | null;
}

export interface DeliveryUpdatePatch {
  status: WebhookDeliveryStatus;
  nextRetryAt?: Date | null;
  deliveredAt?: Date | null;
  responseStatus?: number | null;
  responseBodyPreview?: string | null;
  errorMessage?: string | null;
  requestDurationMs?: number | null;
}

export interface WebhookDeliveryStore {
  insertEventIfNew(input: {
    id: string;
    userId: string;
    eventType: WebhookEventType;
    resourceType: "meeting" | "task";
    resourceId: string;
    idempotencyKey: string;
    payload: Record<string, unknown>;
  }): Promise<StoredWebhookEvent | null>;
  findMatchingSubscriptions(
    userId: string,
    eventType: WebhookEventType
  ): Promise<MatchingSubscriptionRecord[]>;
  insertDeliveryIfNew(input: {
    id: string;
    userId: string;
    subscriptionId: string;
    secretId: string;
    eventId: string;
    idempotencyKey: string;
    maxAttempts: number;
  }): Promise<StoredWebhookDelivery | null>;
  loadDeliveryContext(deliveryId: string): Promise<DeliveryContext | null>;
  claimDeliveryAttempt(
    deliveryId: string,
    expectedAttemptCount: number,
    nextAttemptCount: number,
    attemptedAt: Date,
    staleBefore: Date
  ): Promise<boolean>;
  markEnqueueFailed(
    deliveryIds: string[],
    errorMessage: string,
    failedAt: Date
  ): Promise<void>;
  findStaleRecoverableDeliveries?(params: {
    deliveringStaleBefore: Date;
    pendingStaleBefore: Date;
    limit?: number;
  }): Promise<StoredWebhookDelivery[]>;
  reclaimStaleDeliveringRow?(
    deliveryId: string,
    expectedAttemptCount: number,
    staleBefore: Date,
    now: Date
  ): Promise<"reclaimed" | "exhausted" | "skipped">;
  finishDeliveryAttempt(
    deliveryId: string,
    patch: DeliveryUpdatePatch
  ): Promise<void>;
}

export interface PublishWebhookEventInput {
  userId: string;
  eventType: WebhookEventType;
  resourceType: "meeting" | "task";
  resourceId: string;
  idempotencyKey: string;
  data: Record<string, unknown>;
  occurredAt?: Date;
}

export interface PublishWebhookEventDeps {
  store: WebhookDeliveryStore;
  enqueueDeliveries: (
    deliveries: Array<{ deliveryId: string; idempotencyKey: string }>
  ) => Promise<void>;
  maxAttempts?: number;
  onEnqueueError?: (error: unknown) => void;
}

export async function publishWebhookEvent(
  deps: PublishWebhookEventDeps,
  input: PublishWebhookEventInput
): Promise<{
  created: boolean;
  eventId: string | null;
  deliveriesCreated: number;
}> {
  const subscriptions = await deps.store.findMatchingSubscriptions(
    input.userId,
    input.eventType
  );
  if (subscriptions.length === 0) {
    return { created: false, eventId: null, deliveriesCreated: 0 };
  }

  const eventId = nanoid();
  const envelope = buildWebhookEnvelope({
    id: eventId,
    eventType: input.eventType,
    userId: input.userId,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    data: input.data,
    occurredAt: input.occurredAt,
  });

  const storedEvent = await deps.store.insertEventIfNew({
    id: eventId,
    userId: input.userId,
    eventType: input.eventType,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    idempotencyKey: input.idempotencyKey,
    payload: envelope as unknown as Record<string, unknown>,
  });

  if (!storedEvent) {
    return { created: false, eventId: null, deliveriesCreated: 0 };
  }

  const maxAttempts = deps.maxAttempts ?? 5;
  const createdDeliveries: Array<{
    deliveryId: string;
    idempotencyKey: string;
  }> = [];

  for (const sub of subscriptions) {
    const deliveryIdempotencyKey = `${storedEvent.id}:${sub.id}`;
    const inserted = await deps.store.insertDeliveryIfNew({
      id: nanoid(),
      userId: input.userId,
      subscriptionId: sub.id,
      secretId: sub.activeSecretId,
      eventId: storedEvent.id,
      idempotencyKey: deliveryIdempotencyKey,
      maxAttempts,
    });
    if (inserted) {
      createdDeliveries.push({
        deliveryId: inserted.id,
        idempotencyKey: inserted.idempotencyKey,
      });
    }
  }

  if (createdDeliveries.length > 0) {
    try {
      await deps.enqueueDeliveries(createdDeliveries);
    } catch (error) {
      deps.onEnqueueError?.(error);
      try {
        await deps.store.markEnqueueFailed(
          createdDeliveries.map((d) => d.deliveryId),
          "Unable to enqueue webhook delivery",
          new Date()
        );
      } catch (markError) {
        deps.onEnqueueError?.(markError);
      }
    }
  }

  return {
    created: true,
    eventId: storedEvent.id,
    deliveriesCreated: createdDeliveries.length,
  };
}

export type ExecuteDeliveryResult =
  | { action: "succeeded"; statusCode: number }
  | { action: "retry"; delayMs: number; errorMessage: string }
  | { action: "failed"; errorMessage: string }
  | { action: "cancelled"; reason: string }
  | { action: "skipped"; reason: string };

export interface ExecuteWebhookDeliveryDeps {
  store: WebhookDeliveryStore;
  lookup?: DnsLookupFn;
  transport?: HttpsTransportFn;
  encryptionKey?: string;
  now?: () => Date;
  timeoutMs?: number;
  leaseMs?: number;
  retryOptions?: {
    baseDelayMs?: number;
    maxDelayMs?: number;
    jitterRatio?: number;
    random?: () => number;
  };
}

export async function executeWebhookDelivery(
  deps: ExecuteWebhookDeliveryDeps,
  deliveryId: string
): Promise<ExecuteDeliveryResult> {
  const context = await deps.store.loadDeliveryContext(deliveryId);
  if (!context || !context.event) {
    return { action: "skipped", reason: "Delivery record not found" };
  }

  const { delivery, event, subscription, secret } = context;

  if (delivery.status === "succeeded" || delivery.status === "cancelled") {
    return {
      action: "skipped",
      reason: `Delivery already ${delivery.status}`,
    };
  }

  if (!subscription || subscription.deletedAt !== null || !subscription.active) {
    const reason = "Subscription deleted or disabled";
    await deps.store.finishDeliveryAttempt(delivery.id, {
      status: "cancelled",
      errorMessage: reason,
      nextRetryAt: null,
    });
    return { action: "cancelled", reason };
  }

  if (!secret || !secret.isActive || secret.revokedAt !== null) {
    const reason = "Subscription secret was rotated or revoked";
    await deps.store.finishDeliveryAttempt(delivery.id, {
      status: "cancelled",
      errorMessage: reason,
      nextRetryAt: null,
    });
    return { action: "cancelled", reason };
  }

  const nowFn = deps.now ?? (() => new Date());
  const attemptStart = nowFn();
  const leaseMs = deps.leaseMs ?? DEFAULT_DELIVERY_LEASE_MS;
  const staleBefore = new Date(attemptStart.getTime() - leaseMs);

  if (delivery.status === "delivering") {
    const lockedAt = delivery.lockedAt ?? delivery.lastAttemptAt ?? null;
    if (lockedAt !== null && lockedAt > staleBefore) {
      return {
        action: "skipped",
        reason: "Concurrent delivery attempt is already in progress",
      };
    }

    if (delivery.attemptCount >= delivery.maxAttempts) {
      const reason = "Delivery exhausted retry budget after worker lease expired";
      await deps.store.finishDeliveryAttempt(delivery.id, {
        status: "failed",
        errorMessage: reason,
        nextRetryAt: null,
      });
      return { action: "failed", errorMessage: reason };
    }
  }

  const nextAttempt = delivery.attemptCount + 1;

  const claimed = await deps.store.claimDeliveryAttempt(
    delivery.id,
    delivery.attemptCount,
    nextAttempt,
    attemptStart,
    staleBefore
  );
  if (!claimed) {
    return {
      action: "skipped",
      reason: "Concurrent delivery attempt is already in progress",
    };
  }

  let plaintextSecret: string;
  try {
    plaintextSecret = decryptWebhookSecret(
      secret.secretEncrypted,
      deps.encryptionKey
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to decrypt secret";
    await deps.store.finishDeliveryAttempt(delivery.id, {
      status: "failed",
      errorMessage: message,
      nextRetryAt: null,
    });
    return { action: "failed", errorMessage: message };
  }

  const payload = buildDeliveredPayload(event.payload, {
    includeTranscript: subscription.includeTranscript,
  });
  const rawBody = JSON.stringify(payload);
  const timestampSeconds = Math.floor(attemptStart.getTime() / 1000);
  const signed = signWebhookPayload(rawBody, plaintextSecret, timestampSeconds);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "IntegraAI-Webhooks/1.0",
    "X-Integra-Event": event.eventType,
    "X-Integra-Event-Id": event.id,
    "X-Integra-Delivery": delivery.idempotencyKey,
    "X-Integra-Timestamp": String(signed.timestamp),
    "X-Integra-Signature": signed.signatureHeader,
  };

  try {
    const response = await dispatchSsrfSafeWebhookRequest(
      {
        url: subscription.url,
        headers,
        body: rawBody,
        timeoutMs: deps.timeoutMs ?? 10_000,
      },
      {
        lookup: deps.lookup,
        transport: deps.transport,
      }
    );

    const finishTime = nowFn();
    const preview = sanitizeResponsePreview(response.bodyPreview);
    const classification = classifyHttpStatus(response.statusCode);

    if (classification.kind === "succeeded") {
      await deps.store.finishDeliveryAttempt(delivery.id, {
        status: "succeeded",
        deliveredAt: finishTime,
        nextRetryAt: null,
        responseStatus: response.statusCode,
        responseBodyPreview: preview,
        errorMessage: null,
        requestDurationMs: response.durationMs,
      });
      return { action: "succeeded", statusCode: response.statusCode };
    }

    if (
      classification.kind === "retryable" &&
      nextAttempt < delivery.maxAttempts
    ) {
      const delayMs = computeRetryDelayMs(nextAttempt, deps.retryOptions);
      const nextRetryAt = new Date(finishTime.getTime() + delayMs);
      await deps.store.finishDeliveryAttempt(delivery.id, {
        status: "retrying",
        nextRetryAt,
        responseStatus: response.statusCode,
        responseBodyPreview: preview,
        errorMessage: classification.reason,
        requestDurationMs: response.durationMs,
      });
      return {
        action: "retry",
        delayMs,
        errorMessage: classification.reason,
      };
    }

    await deps.store.finishDeliveryAttempt(delivery.id, {
      status: "failed",
      nextRetryAt: null,
      responseStatus: response.statusCode,
      responseBodyPreview: preview,
      errorMessage: classification.reason,
      requestDurationMs: response.durationMs,
    });
    return { action: "failed", errorMessage: classification.reason };
  } catch (error) {
    const finishTime = nowFn();
    const durationMs = Math.max(0, finishTime.getTime() - attemptStart.getTime());
    const message =
      error instanceof Error ? error.message : "Webhook request failed";

    if (error instanceof SSRFError || nextAttempt >= delivery.maxAttempts) {
      await deps.store.finishDeliveryAttempt(delivery.id, {
        status: "failed",
        nextRetryAt: null,
        responseStatus: null,
        responseBodyPreview: null,
        errorMessage: message,
        requestDurationMs: durationMs,
      });
      return { action: "failed", errorMessage: message };
    }

    const delayMs = computeRetryDelayMs(nextAttempt, deps.retryOptions);
    const nextRetryAt = new Date(finishTime.getTime() + delayMs);
    await deps.store.finishDeliveryAttempt(delivery.id, {
      status: "retrying",
      nextRetryAt,
      responseStatus: null,
      responseBodyPreview: null,
      errorMessage: message,
      requestDurationMs: durationMs,
    });
    return { action: "retry", delayMs, errorMessage: message };
  }
}

export async function recoverStaleWebhookDeliveries(deps: {
  store: WebhookDeliveryStore;
  enqueueDeliveries: (
    deliveries: Array<{ deliveryId: string; idempotencyKey: string }>
  ) => Promise<void>;
  now?: () => Date;
  leaseMs?: number;
  pendingStaleMs?: number;
  limit?: number;
  onError?: (error: unknown) => void;
}): Promise<{
  reclaimedDelivering: number;
  exhaustedDelivering: number;
  reenqueuedPending: number;
}> {
  if (!deps.store.findStaleRecoverableDeliveries) {
    return {
      reclaimedDelivering: 0,
      exhaustedDelivering: 0,
      reenqueuedPending: 0,
    };
  }

  const now = (deps.now ?? (() => new Date()))();
  const deliveringStaleBefore = new Date(
    now.getTime() - (deps.leaseMs ?? DEFAULT_DELIVERY_LEASE_MS)
  );
  const pendingStaleBefore = new Date(
    now.getTime() - (deps.pendingStaleMs ?? DEFAULT_PENDING_RECOVERY_AGE_MS)
  );

  const candidates = await deps.store.findStaleRecoverableDeliveries({
    deliveringStaleBefore,
    pendingStaleBefore,
    limit: deps.limit ?? 50,
  });

  const toEnqueue: Array<{ deliveryId: string; idempotencyKey: string }> = [];
  let reclaimedDelivering = 0;
  let exhaustedDelivering = 0;
  let reenqueuedPending = 0;

  for (const row of candidates) {
    if (row.status === "delivering" && deps.store.reclaimStaleDeliveringRow) {
      const outcome = await deps.store.reclaimStaleDeliveringRow(
        row.id,
        row.attemptCount,
        deliveringStaleBefore,
        now
      );
      if (outcome === "reclaimed") {
        reclaimedDelivering += 1;
        toEnqueue.push({
          deliveryId: row.id,
          idempotencyKey: `${row.idempotencyKey}:recover:${now.getTime()}`,
        });
      } else if (outcome === "exhausted") {
        exhaustedDelivering += 1;
      }
    } else if (row.status === "pending") {
      reenqueuedPending += 1;
      toEnqueue.push({
        deliveryId: row.id,
        idempotencyKey: `${row.idempotencyKey}:pending:${now.getTime()}`,
      });
    }
  }

  if (toEnqueue.length > 0) {
    try {
      await deps.enqueueDeliveries(toEnqueue);
    } catch (error) {
      deps.onError?.(error);
      try {
        await deps.store.markEnqueueFailed(
          toEnqueue.map((d) => d.deliveryId),
          "Unable to enqueue recovered webhook delivery",
          new Date()
        );
      } catch (markError) {
        deps.onError?.(markError);
      }
    }
  }

  return {
    reclaimedDelivering,
    exhaustedDelivering,
    reenqueuedPending,
  };
}
