import { and, eq } from "drizzle-orm";

import { db } from "@/db";
import { slackIntegrations } from "@/db/schema";
import { inngest } from "@/inngest/client";
import { getSlackEncryptionSecrets } from "@/modules/notifications/server/slack-crypto";
import {
  createDrizzleSlackDeliveryStore,
  hydrateSlackDispatchEventFromDb,
} from "@/modules/notifications/server/slack-dispatch";
import {
  dispatchSlackToDestination,
  type SlackDestinationRecord,
} from "@/modules/notifications/server/slack-dispatch-core";
import type { SlackInngestEventData } from "@/modules/notifications/types";

export const slackNotificationDispatch = inngest.createFunction(
  {
    id: "notifications/slack-dispatch",
    retries: 3,
  },
  { event: "notifications/slack.dispatch" },
  async ({ event, step, attempt }) => {
    const eventRef = event.data as SlackInngestEventData;
    const store = createDrizzleSlackDeliveryStore();
    const encryptionSecrets = getSlackEncryptionSecrets();

    const destinations = await step.run(
      "load-slack-destinations",
      async () => {
        const rows = await db
          .select({
            id: slackIntegrations.id,
            enabledEvents: slackIntegrations.enabledEvents,
          })
          .from(slackIntegrations)
          .where(
            and(
              eq(slackIntegrations.userId, eventRef.userId),
              eq(slackIntegrations.status, "active")
            )
          );

        return rows
          .filter(
            (row) =>
              Array.isArray(row.enabledEvents) &&
              row.enabledEvents.includes(eventRef.eventType)
          )
          .map((row) => row.id);
      }
    );

    const results: Array<{ integrationId: string; outcome: string }> = [];

    for (const integrationId of destinations) {
      const outcome = await step.run(
        `deliver-slack-${integrationId}`,
        async () => {
          const destination = (await store.getDestinationById(
            integrationId
          )) as SlackDestinationRecord | null;
          if (!destination) {
            return { outcome: "revoked", retryable: false };
          }

          // Hydrate meeting and task context server-side inside the delivery
          // step so unredacted meeting titles, summaries, and tasks are never
          // recorded in Inngest event history or step outputs.
          const hydratedEvent = await hydrateSlackDispatchEventFromDb(eventRef);
          if (!hydratedEvent) {
            return { outcome: "skipped_missing_meeting", retryable: false };
          }

          const result = await dispatchSlackToDestination({
            store,
            destination,
            event: hydratedEvent,
            encryptionSecret: encryptionSecrets,
            allowRetryOnExistingFailure: attempt > 0,
          });

          if (result.outcome === "failed" && result.retryable) {
            throw new Error(
              result.errorMessage ?? "Transient Slack delivery failure"
            );
          }

          return {
            outcome: result.outcome,
            retryable: result.retryable,
          };
        }
      );

      results.push({ integrationId, outcome: outcome.outcome });
    }

    return {
      eventType: eventRef.eventType,
      meetingId: eventRef.meetingId,
      dispatchedCount: results.length,
      results,
    };
  }
);
