import { randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import { slackIntegrations, slackNotificationDeliveries } from "@/db/schema";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";
import {
  SLACK_NOTIFICATION_EVENTS,
  type SlackNotificationEventType,
} from "../types";
import {
  decryptSlackCredentials,
  encryptSlackCredentials,
  getSlackEncryptionSecret,
  getSlackOAuthStateSecret,
  signSlackOAuthState,
} from "./slack-crypto";
import { createDrizzleSlackDeliveryStore } from "./slack-dispatch";
import { retrySlackDeliveryById } from "./slack-dispatch-core";
import {
  buildSlackNotificationPreview,
  sanitizeErrorForLog,
} from "./slack-payload";
import {
  maskSlackWebhookUrl,
  normalizeEnabledEvents,
  validateSlackChannelId,
  validateSlackWebhookUrl,
} from "./slack-validation";

const eventTypeEnum = z.enum(SLACK_NOTIFICATION_EVENTS);
const SLACK_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function sanitizeDestinationRow(
  row: typeof slackIntegrations.$inferSelect
) {
  return {
    id: row.id,
    authMode: row.authMode,
    status: row.status,
    teamId: row.teamId,
    teamName: row.teamName,
    channelId: row.channelId,
    channelName: row.channelName,
    maskedDestination: row.maskedDestination,
    enabledEvents: (row.enabledEvents ?? []) as SlackNotificationEventType[],
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function sanitizeDeliveryRow(
  row: typeof slackNotificationDeliveries.$inferSelect
) {
  return {
    id: row.id,
    integrationId: row.integrationId,
    meetingId: row.meetingId,
    eventType: row.eventType as SlackNotificationEventType,
    status: row.status,
    attemptCount: row.attemptCount,
    httpStatus: row.httpStatus,
    errorMessage: row.errorMessage,
    payloadPreview: row.payloadPreview,
    lastAttemptAt: row.lastAttemptAt,
    sentAt: row.sentAt,
    createdAt: row.createdAt,
  };
}

function getOAuthRedirectUri(): string | null {
  const base = (
    process.env.NEXT_PUBLIC_APP_URL ??
    process.env.BETTER_AUTH_URL ??
    ""
  )
    .trim()
    .replace(/\/+$/, "");
  if (!base) return null;
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return `${parsed.origin}/api/integrations/slack/callback`;
  } catch {
    return null;
  }
}

export const notificationsRouter = createTRPCRouter({
  getOAuthStatus: protectedProcedure.query(() => {
    const clientId = process.env.SLACK_CLIENT_ID?.trim();
    const clientSecret = process.env.SLACK_CLIENT_SECRET?.trim();
    const redirectUri = getOAuthRedirectUri();
    return {
      oauthConfigured: Boolean(clientId && clientSecret && redirectUri),
    };
  }),

  startOAuth: protectedProcedure.mutation(({ ctx }) => {
    const clientId = process.env.SLACK_CLIENT_ID?.trim();
    const clientSecret = process.env.SLACK_CLIENT_SECRET?.trim();
    const redirectUri = getOAuthRedirectUri();

    if (!clientId || !clientSecret || !redirectUri) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Slack OAuth is not configured on this server. Use an Incoming Webhook URL or configure SLACK_CLIENT_ID and SLACK_CLIENT_SECRET.",
      });
    }

    let stateSecret: string;
    try {
      stateSecret = getSlackOAuthStateSecret();
    } catch (error) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: sanitizeErrorForLog(error),
      });
    }

    const now = Date.now();
    const state = signSlackOAuthState(
      {
        userId: ctx.auth.user.id,
        nonce: randomBytes(16).toString("hex"),
        issuedAt: now,
        expiresAt: now + SLACK_OAUTH_STATE_TTL_MS,
      },
      stateSecret
    );

    const authorizeUrl = new URL("https://slack.com/oauth/v2/authorize");
    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set(
      "scope",
      "chat:write,channels:read,groups:read"
    );
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("state", state);

    return { url: authorizeUrl.toString() };
  }),

  listDestinations: protectedProcedure.query(async ({ ctx }) => {
    const rows = await db
      .select()
      .from(slackIntegrations)
      .where(eq(slackIntegrations.userId, ctx.auth.user.id))
      .orderBy(desc(slackIntegrations.createdAt));

    return rows.map(sanitizeDestinationRow);
  }),

  connectWebhook: protectedProcedure
    .input(
      z.object({
        webhookUrl: z.string().trim().min(1).max(500),
        channelName: z.string().trim().min(1).max(80),
        teamName: z.string().trim().max(120).optional(),
        enabledEvents: z.array(eventTypeEnum).default([]),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const urlCheck = validateSlackWebhookUrl(input.webhookUrl);
      if (!urlCheck.ok) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: urlCheck.error,
        });
      }

      let secret: string;
      try {
        secret = getSlackEncryptionSecret();
      } catch (error) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: sanitizeErrorForLog(error),
        });
      }

      const encryptedCredentials = encryptSlackCredentials(
        { authMode: "webhook", webhookUrl: urlCheck.url },
        secret
      );

      const normalizedChannel = input.channelName.startsWith("#")
        ? input.channelName
        : `#${input.channelName}`;

      const [created] = await db
        .insert(slackIntegrations)
        .values({
          userId: ctx.auth.user.id,
          authMode: "webhook",
          status: "active",
          teamName: input.teamName?.trim() || "Slack Workspace",
          channelName: normalizedChannel,
          maskedDestination: maskSlackWebhookUrl(urlCheck.url),
          encryptedCredentials,
          enabledEvents: normalizeEnabledEvents(input.enabledEvents),
        })
        .returning();

      return sanitizeDestinationRow(created);
    }),

  updateDestination: protectedProcedure
    .input(
      z.object({
        id: z.string().min(1),
        enabledEvents: z.array(eventTypeEnum),
        channelId: z.string().trim().max(40).nullable().optional(),
        channelName: z.string().trim().max(80).nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const [existing] = await db
        .select()
        .from(slackIntegrations)
        .where(
          and(
            eq(slackIntegrations.id, input.id),
            eq(slackIntegrations.userId, ctx.auth.user.id)
          )
        );

      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Slack destination not found.",
        });
      }

      if (existing.status !== "active") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Revoked Slack integrations cannot be modified.",
        });
      }

      if (input.channelId && !validateSlackChannelId(input.channelId)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Invalid Slack channel ID.",
        });
      }

      const nextChannelId =
        input.channelId !== undefined ? input.channelId : existing.channelId;
      const nextChannelName =
        input.channelName !== undefined
          ? input.channelName?.trim() || null
          : existing.channelName;

      const nextMaskedDestination =
        existing.authMode === "oauth" && nextChannelName
          ? `${nextChannelName.startsWith("#") ? nextChannelName : `#${nextChannelName}`} (${existing.teamName || "Slack"})`
          : existing.maskedDestination;

      const [updated] = await db
        .update(slackIntegrations)
        .set({
          enabledEvents: normalizeEnabledEvents(input.enabledEvents),
          channelId: nextChannelId,
          channelName: nextChannelName,
          maskedDestination: nextMaskedDestination,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(slackIntegrations.id, input.id),
            eq(slackIntegrations.userId, ctx.auth.user.id),
            eq(slackIntegrations.status, "active")
          )
        )
        .returning();

      if (!updated) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Slack destination is no longer active.",
        });
      }

      return sanitizeDestinationRow(updated);
    }),

  listOAuthChannels: protectedProcedure
    .input(z.object({ integrationId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const [existing] = await db
        .select()
        .from(slackIntegrations)
        .where(
          and(
            eq(slackIntegrations.id, input.integrationId),
            eq(slackIntegrations.userId, ctx.auth.user.id),
            eq(slackIntegrations.status, "active")
          )
        );

      if (!existing || existing.authMode !== "oauth") {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Active Slack OAuth integration not found.",
        });
      }

      const credentials = decryptSlackCredentials(
        existing.encryptedCredentials,
        getSlackEncryptionSecret()
      );
      if (credentials.authMode !== "oauth") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Integration does not use OAuth credentials.",
        });
      }

      const response = await fetch(
        "https://slack.com/api/conversations.list?types=public_channel,private_channel&exclude_archived=true&limit=200",
        {
          headers: {
            Authorization: `Bearer ${credentials.botToken}`,
          },
        }
      );

      const data = (await response.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        channels?: Array<{ id?: string; name?: string; is_private?: boolean }>;
      } | null;

      if (!response.ok || !data?.ok || !Array.isArray(data.channels)) {
        throw new TRPCError({
          code: "BAD_GATEWAY",
          message: sanitizeErrorForLog(
            data?.error ?? "Unable to fetch Slack channels."
          ),
        });
      }

      return data.channels
        .filter(
          (ch): ch is { id: string; name: string; is_private?: boolean } =>
            typeof ch.id === "string" &&
            validateSlackChannelId(ch.id) &&
            typeof ch.name === "string"
        )
        .map((ch) => ({
          id: ch.id,
          name: `#${ch.name}`,
          isPrivate: Boolean(ch.is_private),
        }));
    }),

  revokeDestination: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const now = new Date();
      const [revoked] = await db
        .update(slackIntegrations)
        .set({
          status: "revoked",
          revokedAt: now,
          enabledEvents: [],
          encryptedCredentials: "",
          updatedAt: now,
        })
        .where(
          and(
            eq(slackIntegrations.id, input.id),
            eq(slackIntegrations.userId, ctx.auth.user.id),
            eq(slackIntegrations.status, "active")
          )
        )
        .returning();

      if (!revoked) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Active Slack destination not found.",
        });
      }

      await db
        .update(slackNotificationDeliveries)
        .set({
          status: "skipped",
          errorMessage: "Slack integration revoked before delivery.",
          updatedAt: now,
        })
        .where(
          and(
            eq(slackNotificationDeliveries.integrationId, revoked.id),
            eq(slackNotificationDeliveries.userId, ctx.auth.user.id),
            eq(slackNotificationDeliveries.status, "pending")
          )
        );

      return sanitizeDestinationRow(revoked);
    }),

  listDeliveries: protectedProcedure
    .input(
      z
        .object({
          integrationId: z.string().min(1).optional(),
        })
        .default({})
    )
    .query(async ({ ctx, input }) => {
      const rows = await db
        .select()
        .from(slackNotificationDeliveries)
        .where(
          and(
            eq(slackNotificationDeliveries.userId, ctx.auth.user.id),
            input.integrationId
              ? eq(
                  slackNotificationDeliveries.integrationId,
                  input.integrationId
                )
              : undefined
          )
        )
        .orderBy(desc(slackNotificationDeliveries.createdAt))
        .limit(50);

      return rows.map(sanitizeDeliveryRow);
    }),

  retryDelivery: protectedProcedure
    .input(z.object({ deliveryId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      let secret: string;
      try {
        secret = getSlackEncryptionSecret();
      } catch (error) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: sanitizeErrorForLog(error),
        });
      }

      const store = createDrizzleSlackDeliveryStore();
      const result = await retrySlackDeliveryById({
        store,
        deliveryId: input.deliveryId,
        userId: ctx.auth.user.id,
        encryptionSecret: secret,
      });

      if (result.outcome === "unauthorized") {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Delivery record not found.",
        });
      }

      if (result.outcome === "revoked") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "This Slack integration has been revoked and cannot retry deliveries.",
        });
      }

      if (result.outcome === "failed") {
        throw new TRPCError({
          code: "BAD_GATEWAY",
          message: result.errorMessage || "Slack delivery retry failed.",
        });
      }

      return { status: result.outcome };
    }),

  getPayloadPreviews: protectedProcedure.query(() => {
    return SLACK_NOTIFICATION_EVENTS.map((eventType) =>
      buildSlackNotificationPreview(eventType)
    );
  }),
});
