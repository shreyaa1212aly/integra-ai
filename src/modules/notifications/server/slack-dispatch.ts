import { and, count, desc, eq } from "drizzle-orm";

import { db } from "@/db";
import {
  meetings,
  meetingTaskSuggestions,
  slackIntegrations,
  slackNotificationDeliveries,
} from "@/db/schema";
import { inngest } from "@/inngest/client";
import type {
  SlackDispatchEventInput,
  SlackInngestEventData,
} from "../types";
import {
  emitSlackLifecycleNotificationWith,
  hydrateSlackDispatchEventWith,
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

    async claimDeliveryForRetry({ deliveryId, userId, now }) {
      const [row] = await db
        .update(slackNotificationDeliveries)
        .set({
          status: "processing",
          lastAttemptAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(slackNotificationDeliveries.id, deliveryId),
            eq(slackNotificationDeliveries.userId, userId),
            eq(slackNotificationDeliveries.status, "failed")
          )
        )
        .returning();

      return (row as SlackDeliveryRecord | undefined) ?? null;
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
 * Loads meeting metadata and follow-up tasks from PostgreSQL at dispatch time
 * so unredacted meeting titles, summaries, and tasks are never stored in
 * Inngest event history.
 */
export async function hydrateSlackDispatchEventFromDb(
  event: SlackInngestEventData
): Promise<SlackDispatchEventInput | null> {
  return hydrateSlackDispatchEventWith(
    {
      async getMeeting(meetingId, userId) {
        const [row] = await db
          .select({
            id: meetings.id,
            name: meetings.name,
            scheduledAt: meetings.scheduledAt,
            startedAt: meetings.startedAt,
            endedAt: meetings.endedAt,
            summary: meetings.summary,
          })
          .from(meetings)
          .where(
            and(eq(meetings.id, meetingId), eq(meetings.userId, userId))
          );
        return row ?? null;
      },
      async getFollowUpTasks(meetingId, userId, lifecycleKey) {
        const condition = and(
          eq(meetingTaskSuggestions.meetingId, meetingId),
          eq(meetingTaskSuggestions.ownerId, userId),
          eq(meetingTaskSuggestions.status, "pending"),
          lifecycleKey
            ? eq(meetingTaskSuggestions.summaryHash, lifecycleKey)
            : undefined
        );
        const [tasks, [totalRow]] = await Promise.all([
          db
            .select({
              title: meetingTaskSuggestions.title,
              priority: meetingTaskSuggestions.priority,
            })
            .from(meetingTaskSuggestions)
            .where(condition)
            .orderBy(desc(meetingTaskSuggestions.createdAt))
            .limit(5),
          db
            .select({ value: count() })
            .from(meetingTaskSuggestions)
            .where(condition),
        ]);
        return {
          tasks,
          totalCount: Number(totalRow?.value ?? tasks.length),
        };
      },
    },
    event
  );
}

/**
 * Enqueues a minimal identifier-only Slack lifecycle notification through
 * Inngest. Any failure to enqueue is logged with secret redaction and swallowed
 * so meeting creation, cancellation, summary processing, and task extraction
 * remain isolated.
 */
export async function emitSlackLifecycleNotification(
  event: SlackInngestEventData,
  sendEvent: (payload: {
    id: string;
    name: "notifications/slack.dispatch";
    data: SlackInngestEventData;
  }) => Promise<unknown> = (payload) => inngest.send(payload)
): Promise<{ enqueued: boolean }> {
  return emitSlackLifecycleNotificationWith(sendEvent, event);
}
