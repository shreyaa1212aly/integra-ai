import { and, eq } from "drizzle-orm";

import { db } from "@/db";
import { slackIntegrations, slackNotificationDeliveries } from "@/db/schema";
import { inngest } from "@/inngest/client";
import type { SlackDispatchEventInput } from "../types";
import {
  emitSlackLifecycleNotificationWith,
  type SlackDeliveryRecord,
  type SlackDeliveryStore,
  type SlackDestinationRecord,
} from "./slack-dispatch-core";

export function createDrizzleSlackDeliveryStore(): SlackDeliveryStore {
  return {
    async getDestinationById(integrationId: string) {
      const [row] = await db
        .select()
        .from(slackIntegrations)
        .where(eq(slackIntegrations.id, integrationId));
      return (row as SlackDestinationRecord | undefined) ?? null;
    },

    async claimDelivery(input) {
      const rows = await db
        .insert(slackNotificationDeliveries)
        .values({
          integrationId: input.integrationId,
          userId: input.userId,
          meetingId: input.meetingId,
          eventType: input.eventType,
          dedupKey: input.dedupKey,
          status: "pending",
          attemptCount: 0,
          eventContext: input.eventContext,
          payloadPreview: input.payloadPreview,
          lastAttemptAt: new Date(),
        })
        .onConflictDoNothing({
          target: [
            slackNotificationDeliveries.integrationId,
            slackNotificationDeliveries.dedupKey,
          ],
        })
        .returning({ id: slackNotificationDeliveries.id });

      if (rows.length === 0) {
        return { claimed: false };
      }
      return { claimed: true, deliveryId: rows[0].id };
    },

    async getDeliveryById(deliveryId: string, userId: string) {
      const [row] = await db
        .select()
        .from(slackNotificationDeliveries)
        .where(
          and(
            eq(slackNotificationDeliveries.id, deliveryId),
            eq(slackNotificationDeliveries.userId, userId)
          )
        );
      return (row as SlackDeliveryRecord | undefined) ?? null;
    },

    async getDeliveryByDedupKey(integrationId: string, dedupKey: string) {
      const [row] = await db
        .select()
        .from(slackNotificationDeliveries)
        .where(
          and(
            eq(slackNotificationDeliveries.integrationId, integrationId),
            eq(slackNotificationDeliveries.dedupKey, dedupKey)
          )
        );
      return (row as SlackDeliveryRecord | undefined) ?? null;
    },

    async markDeliverySent({ deliveryId, attemptCount, httpStatus, now }) {
      await db
        .update(slackNotificationDeliveries)
        .set({
          status: "sent",
          attemptCount,
          httpStatus,
          errorMessage: null,
          lastAttemptAt: now,
          sentAt: now,
          updatedAt: now,
        })
        .where(eq(slackNotificationDeliveries.id, deliveryId));
    },

    async markDeliveryFailed({
      deliveryId,
      attemptCount,
      httpStatus,
      errorMessage,
      now,
    }) {
      await db
        .update(slackNotificationDeliveries)
        .set({
          status: "failed",
          attemptCount,
          httpStatus,
          errorMessage,
          lastAttemptAt: now,
          updatedAt: now,
        })
        .where(eq(slackNotificationDeliveries.id, deliveryId));
    },

    async markDeliverySkipped({ deliveryId, errorMessage, now }) {
      await db
        .update(slackNotificationDeliveries)
        .set({
          status: "skipped",
          errorMessage,
          updatedAt: now,
        })
        .where(eq(slackNotificationDeliveries.id, deliveryId));
    },
  };
}

/**
 * Enqueues a Slack lifecycle notification through Inngest. Any failure to
 * enqueue is logged with secret redaction and swallowed so meeting creation,
 * cancellation, summary processing, and task extraction remain isolated.
 */
export async function emitSlackLifecycleNotification(
  event: SlackDispatchEventInput,
  sendEvent: (payload: {
    id: string;
    name: "notifications/slack.dispatch";
    data: SlackDispatchEventInput;
  }) => Promise<unknown> = (payload) => inngest.send(payload)
): Promise<{ enqueued: boolean }> {
  return emitSlackLifecycleNotificationWith(sendEvent, event);
}
