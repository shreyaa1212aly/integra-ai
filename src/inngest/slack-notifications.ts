import { and, eq } from "drizzle-orm";

import { db } from "@/db";
import { slackIntegrations } from "@/db/schema";
import { inngest } from "@/inngest/client";
import { getSlackEncryptionSecret } from "@/modules/notifications/server/slack-crypto";
import { createDrizzleSlackDeliveryStore } from "@/modules/notifications/server/slack-dispatch";
import {
  dispatchSlackToDestination,
  type SlackDestinationRecord,
} from "@/modules/notifications/server/slack-dispatch-core";
import type { SlackDispatchEventInput } from "@/modules/notifications/types";

export const slackNotificationDispatch = inngest.createFunction(
  {
    id: "notifications/slack-dispatch",
    retries: 3,
  },
  { event: "notifications/slack.dispatch" },
  async ({ event, step, attempt }) => {
    const payload = event.data as SlackDispatchEventInput;
    const store = createDrizzleSlackDeliveryStore();
    const encryptionSecret = getSlackEncryptionSecret();

    const destinations = await step.run(
      "load-slack-destinations",
      async () => {
        const rows = await db
          .select()
          .from(slackIntegrations)
          .where(
            and(
              eq(slackIntegrations.userId, payload.userId),
              eq(slackIntegrations.status, "active")
            )
          );

        return rows
          .filter(
            (row) =>
              Array.isArray(row.enabledEvents) &&
              row.enabledEvents.includes(payload.eventType)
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

          const result = await dispatchSlackToDestination({
            store,
            destination,
            event: payload,
            encryptionSecret,
            allowRetryOnExistingFailure: attempt > 0,
          });

          if (result.outcome === "failed" && result.retryable) {
            throw new Error(
              result.errorMessage ?? "Transient Slack delivery failure"
            );
          }

          return result;
        }
      );

      results.push({ integrationId, outcome: outcome.outcome });
    }

    return {
      eventType: payload.eventType,
      meetingId: payload.meetingId,
      dispatchedCount: results.length,
      results,
    };
  }
);
