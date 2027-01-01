import { TRPCError } from "@trpc/server";
import { and, desc, eq, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import {
  outboundWebhookEvents,
  webhookDeliveries,
  webhookSubscriptions,
  webhookSubscriptionSecrets,
} from "@/db/schema";
import { inngest } from "@/inngest/client";
import { createTRPCRouter, protectedProcedure } from "@/trpc/init";

import {
  webhookDeliveryStatusSchema,
  webhookEventTypeSchema,
  webhookSubscriptionCreateSchema,
  webhookSubscriptionUpdateSchema,
} from "../schemas";
import { encryptWebhookSecret, generateWebhookSecret } from "./crypto";
import { DEFAULT_DELIVERY_LEASE_MS } from "./delivery";
import { SSRFError, validateWebhookEndpointUrl } from "./ssrf";

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const isoDateFilterSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: "Invalid date filter",
  });

const deliveryFilterInputSchema = z.object({
  subscriptionId: z.string().min(1).optional(),
  status: webhookDeliveryStatusSchema.optional(),
  eventType: webhookEventTypeSchema.optional(),
  fromDate: isoDateFilterSchema.optional(),
  toDate: isoDateFilterSchema.optional(),
});

function parseDateRangeFilter(fromDate?: string, toDate?: string): {
  from?: Date;
  to?: Date;
} {
  let from: Date | undefined;
  let to: Date | undefined;

  if (fromDate) {
    from = DATE_ONLY_REGEX.test(fromDate)
      ? new Date(`${fromDate}T00:00:00.000Z`)
      : new Date(fromDate);
    if (Number.isNaN(from.getTime())) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Invalid start date filter",
      });
    }
  }

  if (toDate) {
    to = DATE_ONLY_REGEX.test(toDate)
      ? new Date(`${toDate}T23:59:59.999Z`)
      : new Date(toDate);
    if (Number.isNaN(to.getTime())) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Invalid end date filter",
      });
    }
  }

  if (from && to && from.getTime() > to.getTime()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Start date must be before or equal to end date",
    });
  }

  return { from, to };
}

function encodeDeliveryCursor(createdAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ createdAt: createdAt.toISOString(), id }),
    "utf8"
  ).toString("base64url");
}

function decodeDeliveryCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8")
    ) as { createdAt?: unknown; id?: unknown };
    if (
      typeof parsed.createdAt !== "string" ||
      typeof parsed.id !== "string" ||
      parsed.id.length === 0
    ) {
      throw new Error("Invalid cursor shape");
    }
    const createdAt = new Date(parsed.createdAt);
    if (Number.isNaN(createdAt.getTime())) {
      throw new Error("Invalid cursor timestamp");
    }
    return { createdAt, id: parsed.id };
  } catch {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Invalid pagination cursor",
    });
  }
}

export const webhooksRouter = createTRPCRouter({
  listSubscriptions: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.auth.user.id;

    const subscriptions = await db
      .select({
        id: webhookSubscriptions.id,
        name: webhookSubscriptions.name,
        url: webhookSubscriptions.url,
        events: webhookSubscriptions.events,
        includeTranscript: webhookSubscriptions.includeTranscript,
        active: webhookSubscriptions.active,
        createdAt: webhookSubscriptions.createdAt,
        updatedAt: webhookSubscriptions.updatedAt,
      })
      .from(webhookSubscriptions)
      .where(
        and(
          eq(webhookSubscriptions.userId, userId),
          isNull(webhookSubscriptions.deletedAt)
        )
      )
      .orderBy(desc(webhookSubscriptions.createdAt));

    if (subscriptions.length === 0) {
      return [];
    }

    const subscriptionIds = subscriptions.map((s) => s.id);

    const [activeSecrets, deliveryCounts] = await Promise.all([
      db
        .select({
          subscriptionId: webhookSubscriptionSecrets.subscriptionId,
          secretPrefix: webhookSubscriptionSecrets.secretPrefix,
          version: webhookSubscriptionSecrets.version,
          createdAt: webhookSubscriptionSecrets.createdAt,
        })
        .from(webhookSubscriptionSecrets)
        .where(
          and(
            inArray(
              webhookSubscriptionSecrets.subscriptionId,
              subscriptionIds
            ),
            eq(webhookSubscriptionSecrets.isActive, true),
            isNull(webhookSubscriptionSecrets.revokedAt)
          )
        )
        .orderBy(desc(webhookSubscriptionSecrets.createdAt)),
      db
        .select({
          subscriptionId: webhookDeliveries.subscriptionId,
          succeeded: sql<number>`count(*) filter (where ${webhookDeliveries.status} = 'succeeded')::int`,
          failed: sql<number>`count(*) filter (where ${webhookDeliveries.status} = 'failed')::int`,
          pending: sql<number>`count(*) filter (where ${webhookDeliveries.status} in ('pending', 'retrying', 'delivering'))::int`,
        })
        .from(webhookDeliveries)
        .where(
          and(
            eq(webhookDeliveries.userId, userId),
            inArray(webhookDeliveries.subscriptionId, subscriptionIds)
          )
        )
        .groupBy(webhookDeliveries.subscriptionId),
    ]);

    const secretMap = new Map<
      string,
      { secretPrefix: string; version: number; createdAt: Date }
    >();
    for (const row of activeSecrets) {
      if (!secretMap.has(row.subscriptionId)) {
        secretMap.set(row.subscriptionId, {
          secretPrefix: row.secretPrefix,
          version: row.version,
          createdAt: row.createdAt,
        });
      }
    }

    const countsMap = new Map(
      deliveryCounts.map((row) => [
        row.subscriptionId,
        {
          succeeded: row.succeeded,
          failed: row.failed,
          pending: row.pending,
        },
      ])
    );

    return subscriptions.map((sub) => {
      const secretMeta = secretMap.get(sub.id) ?? null;
      const stats = countsMap.get(sub.id) ?? {
        succeeded: 0,
        failed: 0,
        pending: 0,
      };
      return {
        ...sub,
        secretPrefix: secretMeta?.secretPrefix ?? null,
        secretVersion: secretMeta?.version ?? null,
        secretCreatedAt: secretMeta?.createdAt ?? null,
        deliveryStats: stats,
      };
    });
  }),

  createSubscription: protectedProcedure
    .input(webhookSubscriptionCreateSchema)
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.auth.user.id;

      try {
        await validateWebhookEndpointUrl(input.url);
      } catch (error) {
        if (error instanceof SSRFError) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: error.message,
          });
        }
        throw error;
      }

      const { secret, secretPrefix } = generateWebhookSecret();
      const secretEncrypted = encryptWebhookSecret(secret);

      const created = await db.transaction(async (tx) => {
        const [subscription] = await tx
          .insert(webhookSubscriptions)
          .values({
            userId,
            name: input.name,
            url: input.url,
            events: input.events,
            includeTranscript: input.includeTranscript,
            active: true,
          })
          .returning({
            id: webhookSubscriptions.id,
            name: webhookSubscriptions.name,
            url: webhookSubscriptions.url,
            events: webhookSubscriptions.events,
            includeTranscript: webhookSubscriptions.includeTranscript,
            active: webhookSubscriptions.active,
            createdAt: webhookSubscriptions.createdAt,
            updatedAt: webhookSubscriptions.updatedAt,
          });

        const [secretRow] = await tx
          .insert(webhookSubscriptionSecrets)
          .values({
            subscriptionId: subscription.id,
            secretPrefix,
            secretEncrypted,
            version: 1,
            isActive: true,
          })
          .returning({
            version: webhookSubscriptionSecrets.version,
            createdAt: webhookSubscriptionSecrets.createdAt,
          });

        return { subscription, secretRow };
      });

      return {
        subscription: {
          ...created.subscription,
          secretPrefix,
          secretVersion: created.secretRow.version,
          secretCreatedAt: created.secretRow.createdAt,
          deliveryStats: { succeeded: 0, failed: 0, pending: 0 },
        },
        secret,
      };
    }),

  updateSubscription: protectedProcedure
    .input(webhookSubscriptionUpdateSchema)
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.auth.user.id;

      const [existing] = await db
        .select({ id: webhookSubscriptions.id })
        .from(webhookSubscriptions)
        .where(
          and(
            eq(webhookSubscriptions.id, input.id),
            eq(webhookSubscriptions.userId, userId),
            isNull(webhookSubscriptions.deletedAt)
          )
        );

      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Webhook subscription not found",
        });
      }

      if (input.url !== undefined) {
        try {
          await validateWebhookEndpointUrl(input.url);
        } catch (error) {
          if (error instanceof SSRFError) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: error.message,
            });
          }
          throw error;
        }
      }

      const now = new Date();
      return db.transaction(async (tx) => {
        const [updated] = await tx
          .update(webhookSubscriptions)
          .set({
            name: input.name,
            url: input.url,
            events: input.events,
            includeTranscript: input.includeTranscript,
            active: input.active,
            updatedAt: now,
          })
          .where(
            and(
              eq(webhookSubscriptions.id, input.id),
              eq(webhookSubscriptions.userId, userId),
              isNull(webhookSubscriptions.deletedAt)
            )
          )
          .returning({
            id: webhookSubscriptions.id,
            name: webhookSubscriptions.name,
            url: webhookSubscriptions.url,
            events: webhookSubscriptions.events,
            includeTranscript: webhookSubscriptions.includeTranscript,
            active: webhookSubscriptions.active,
            createdAt: webhookSubscriptions.createdAt,
            updatedAt: webhookSubscriptions.updatedAt,
          });

        if (!updated) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Webhook subscription not found",
          });
        }

        if (input.active === false) {
          await tx
            .update(webhookDeliveries)
            .set({
              status: "cancelled",
              errorMessage: "Subscription disabled",
              nextRetryAt: null,
              lockedAt: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(webhookDeliveries.subscriptionId, updated.id),
                eq(webhookDeliveries.userId, userId),
                inArray(webhookDeliveries.status, ["pending", "retrying"])
              )
            );
        }

        return updated;
      });
    }),

  rotateSecret: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.auth.user.id;
      const now = new Date();
      const { secret, secretPrefix } = generateWebhookSecret();
      const secretEncrypted = encryptWebhookSecret(secret);

      const nextVersion = await db.transaction(async (tx) => {
        // Lock the parent subscription row to serialize concurrent rotations.
        const [existing] = await tx
          .select({ id: webhookSubscriptions.id })
          .from(webhookSubscriptions)
          .where(
            and(
              eq(webhookSubscriptions.id, input.id),
              eq(webhookSubscriptions.userId, userId),
              isNull(webhookSubscriptions.deletedAt)
            )
          )
          .for("update");

        if (!existing) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Webhook subscription not found",
          });
        }

        const [latestSecret] = await tx
          .select({ version: webhookSubscriptionSecrets.version })
          .from(webhookSubscriptionSecrets)
          .where(eq(webhookSubscriptionSecrets.subscriptionId, input.id))
          .orderBy(desc(webhookSubscriptionSecrets.version))
          .limit(1);

        const computedNextVersion = (latestSecret?.version ?? 0) + 1;

        await tx
          .update(webhookSubscriptionSecrets)
          .set({
            isActive: false,
            revokedAt: now,
          })
          .where(
            and(
              eq(webhookSubscriptionSecrets.subscriptionId, input.id),
              eq(webhookSubscriptionSecrets.isActive, true)
            )
          );

        await tx
          .update(webhookDeliveries)
          .set({
            status: "cancelled",
            errorMessage: "Subscription secret rotated; queued delivery cancelled",
            nextRetryAt: null,
            lockedAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(webhookDeliveries.subscriptionId, input.id),
              eq(webhookDeliveries.userId, userId),
              inArray(webhookDeliveries.status, ["pending", "retrying"])
            )
          );

        await tx.insert(webhookSubscriptionSecrets).values({
          subscriptionId: input.id,
          secretPrefix,
          secretEncrypted,
          version: computedNextVersion,
          isActive: true,
        });

        await tx
          .update(webhookSubscriptions)
          .set({ updatedAt: now })
          .where(eq(webhookSubscriptions.id, input.id));

        return computedNextVersion;
      });

      return {
        subscriptionId: input.id,
        secret,
        secretPrefix,
        version: nextVersion,
      };
    }),

  deleteSubscription: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.auth.user.id;
      const now = new Date();

      const deletedId = await db.transaction(async (tx) => {
        const [deleted] = await tx
          .update(webhookSubscriptions)
          .set({
            active: false,
            deletedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(webhookSubscriptions.id, input.id),
              eq(webhookSubscriptions.userId, userId),
              isNull(webhookSubscriptions.deletedAt)
            )
          )
          .returning({ id: webhookSubscriptions.id });

        if (!deleted) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Webhook subscription not found",
          });
        }

        await tx
          .update(webhookSubscriptionSecrets)
          .set({
            isActive: false,
            revokedAt: now,
          })
          .where(
            and(
              eq(webhookSubscriptionSecrets.subscriptionId, deleted.id),
              eq(webhookSubscriptionSecrets.isActive, true)
            )
          );

        await tx
          .update(webhookDeliveries)
          .set({
            status: "cancelled",
            errorMessage: "Subscription deleted",
            nextRetryAt: null,
            lockedAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(webhookDeliveries.subscriptionId, deleted.id),
              eq(webhookDeliveries.userId, userId),
              inArray(webhookDeliveries.status, [
                "pending",
                "retrying",
                "delivering",
              ])
            )
          );

        return deleted.id;
      });

      return { id: deletedId, deleted: true };
    }),

  listDeliveries: protectedProcedure
    .input(
      deliveryFilterInputSchema
        .extend({
          cursor: z.string().min(1).optional(),
          limit: z.number().int().min(1).max(100).default(50),
        })
        .default({ limit: 50 })
    )
    .query(async ({ ctx, input }) => {
      const userId = ctx.auth.user.id;
      const { from, to } = parseDateRangeFilter(input.fromDate, input.toDate);
      const decodedCursor = input.cursor
        ? decodeDeliveryCursor(input.cursor)
        : null;

      const rows = await db
        .select({
          id: webhookDeliveries.id,
          subscriptionId: webhookDeliveries.subscriptionId,
          subscriptionName: webhookSubscriptions.name,
          subscriptionUrl: webhookSubscriptions.url,
          subscriptionActive: webhookSubscriptions.active,
          subscriptionDeletedAt: webhookSubscriptions.deletedAt,
          eventId: webhookDeliveries.eventId,
          eventType: outboundWebhookEvents.eventType,
          resourceType: outboundWebhookEvents.resourceType,
          resourceId: outboundWebhookEvents.resourceId,
          idempotencyKey: webhookDeliveries.idempotencyKey,
          status: webhookDeliveries.status,
          attemptCount: webhookDeliveries.attemptCount,
          maxAttempts: webhookDeliveries.maxAttempts,
          nextRetryAt: webhookDeliveries.nextRetryAt,
          lastAttemptAt: webhookDeliveries.lastAttemptAt,
          deliveredAt: webhookDeliveries.deliveredAt,
          responseStatus: webhookDeliveries.responseStatus,
          responseBodyPreview: webhookDeliveries.responseBodyPreview,
          errorMessage: webhookDeliveries.errorMessage,
          requestDurationMs: webhookDeliveries.requestDurationMs,
          createdAt: webhookDeliveries.createdAt,
        })
        .from(webhookDeliveries)
        .innerJoin(
          outboundWebhookEvents,
          eq(outboundWebhookEvents.id, webhookDeliveries.eventId)
        )
        .innerJoin(
          webhookSubscriptions,
          eq(webhookSubscriptions.id, webhookDeliveries.subscriptionId)
        )
        .where(
          and(
            eq(webhookDeliveries.userId, userId),
            input.subscriptionId
              ? eq(webhookDeliveries.subscriptionId, input.subscriptionId)
              : undefined,
            input.status
              ? eq(webhookDeliveries.status, input.status)
              : undefined,
            input.eventType
              ? eq(outboundWebhookEvents.eventType, input.eventType)
              : undefined,
            from ? gte(webhookDeliveries.createdAt, from) : undefined,
            to ? lte(webhookDeliveries.createdAt, to) : undefined,
            decodedCursor
              ? or(
                  lt(webhookDeliveries.createdAt, decodedCursor.createdAt),
                  and(
                    eq(webhookDeliveries.createdAt, decodedCursor.createdAt),
                    lt(webhookDeliveries.id, decodedCursor.id)
                  )
                )
              : undefined
          )
        )
        .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
        .limit(input.limit + 1);

      const hasMore = rows.length > input.limit;
      const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
      const lastRow = pageRows[pageRows.length - 1];

      return {
        items: pageRows.map(({ subscriptionDeletedAt, ...row }) => ({
          ...row,
          subscriptionDeleted: subscriptionDeletedAt !== null,
        })),
        nextCursor:
          hasMore && lastRow
            ? encodeDeliveryCursor(lastRow.createdAt, lastRow.id)
            : null,
      };
    }),

  exportDeliveries: protectedProcedure
    .input(
      deliveryFilterInputSchema
        .extend({
          limit: z.number().int().min(1).max(500).default(500),
        })
        .default({ limit: 500 })
    )
    .query(async ({ ctx, input }) => {
      const userId = ctx.auth.user.id;
      const { from, to } = parseDateRangeFilter(input.fromDate, input.toDate);

      const rows = await db
        .select({
          id: webhookDeliveries.id,
          subscriptionId: webhookDeliveries.subscriptionId,
          subscriptionName: webhookSubscriptions.name,
          subscriptionUrl: webhookSubscriptions.url,
          subscriptionActive: webhookSubscriptions.active,
          subscriptionDeletedAt: webhookSubscriptions.deletedAt,
          eventId: webhookDeliveries.eventId,
          eventType: outboundWebhookEvents.eventType,
          resourceType: outboundWebhookEvents.resourceType,
          resourceId: outboundWebhookEvents.resourceId,
          idempotencyKey: webhookDeliveries.idempotencyKey,
          status: webhookDeliveries.status,
          attemptCount: webhookDeliveries.attemptCount,
          maxAttempts: webhookDeliveries.maxAttempts,
          nextRetryAt: webhookDeliveries.nextRetryAt,
          lastAttemptAt: webhookDeliveries.lastAttemptAt,
          deliveredAt: webhookDeliveries.deliveredAt,
          responseStatus: webhookDeliveries.responseStatus,
          errorMessage: webhookDeliveries.errorMessage,
          requestDurationMs: webhookDeliveries.requestDurationMs,
          createdAt: webhookDeliveries.createdAt,
        })
        .from(webhookDeliveries)
        .innerJoin(
          outboundWebhookEvents,
          eq(outboundWebhookEvents.id, webhookDeliveries.eventId)
        )
        .innerJoin(
          webhookSubscriptions,
          eq(webhookSubscriptions.id, webhookDeliveries.subscriptionId)
        )
        .where(
          and(
            eq(webhookDeliveries.userId, userId),
            input.subscriptionId
              ? eq(webhookDeliveries.subscriptionId, input.subscriptionId)
              : undefined,
            input.status
              ? eq(webhookDeliveries.status, input.status)
              : undefined,
            input.eventType
              ? eq(outboundWebhookEvents.eventType, input.eventType)
              : undefined,
            from ? gte(webhookDeliveries.createdAt, from) : undefined,
            to ? lte(webhookDeliveries.createdAt, to) : undefined
          )
        )
        .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
        .limit(input.limit);

      // Export strictly delivery metadata — never secrets, signatures, or raw bodies.
      return rows.map(({ subscriptionDeletedAt, ...row }) => ({
        ...row,
        subscriptionDeleted: subscriptionDeletedAt !== null,
      }));
    }),

  bulkRetryDeliveries: protectedProcedure
    .input(
      z.object({
        ids: z.array(z.string().min(1)).min(1).max(50),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.auth.user.id;
      const uniqueIds = [...new Set(input.ids)];
      const now = new Date();

      const deliveries = await db
        .select()
        .from(webhookDeliveries)
        .where(
          and(
            eq(webhookDeliveries.userId, userId),
            inArray(webhookDeliveries.id, uniqueIds)
          )
        );

      const deliveryById = new Map(deliveries.map((row) => [row.id, row]));
      const subscriptionIds = [
        ...new Set(deliveries.map((row) => row.subscriptionId)),
      ];

      const subscriptionById = new Map<
        string,
        typeof webhookSubscriptions.$inferSelect
      >();
      const activeSecretBySubscription = new Map<string, string>();
      const urlValidationCache = new Map<
        string,
        { valid: boolean; reason?: string }
      >();

      if (subscriptionIds.length > 0) {
        const [subscriptions, activeSecrets] = await Promise.all([
          db
            .select()
            .from(webhookSubscriptions)
            .where(
              and(
                eq(webhookSubscriptions.userId, userId),
                inArray(webhookSubscriptions.id, subscriptionIds),
                isNull(webhookSubscriptions.deletedAt)
              )
            ),
          db
            .select({
              id: webhookSubscriptionSecrets.id,
              subscriptionId: webhookSubscriptionSecrets.subscriptionId,
            })
            .from(webhookSubscriptionSecrets)
            .where(
              and(
                inArray(
                  webhookSubscriptionSecrets.subscriptionId,
                  subscriptionIds
                ),
                eq(webhookSubscriptionSecrets.isActive, true),
                isNull(webhookSubscriptionSecrets.revokedAt)
              )
            )
            .orderBy(desc(webhookSubscriptionSecrets.createdAt)),
        ]);

        for (const sub of subscriptions) {
          subscriptionById.set(sub.id, sub);
        }
        for (const secret of activeSecrets) {
          if (!activeSecretBySubscription.has(secret.subscriptionId)) {
            activeSecretBySubscription.set(secret.subscriptionId, secret.id);
          }
        }
      }

      const retriedIds: string[] = [];
      const skipped: Array<{ id: string; reason: string }> = [];

      for (const id of uniqueIds) {
        const delivery = deliveryById.get(id);
        if (!delivery) {
          skipped.push({ id, reason: "Delivery not found" });
          continue;
        }

        if (delivery.status !== "failed") {
          skipped.push({
            id,
            reason: `Only failed deliveries can be bulk retried (status: ${delivery.status})`,
          });
          continue;
        }

        const subscription = subscriptionById.get(delivery.subscriptionId);
        if (!subscription) {
          skipped.push({
            id,
            reason: "Webhook subscription has been deleted",
          });
          continue;
        }

        if (!subscription.active) {
          skipped.push({
            id,
            reason: "Webhook subscription is paused",
          });
          continue;
        }

        let urlCheck = urlValidationCache.get(subscription.url);
        if (!urlCheck) {
          try {
            await validateWebhookEndpointUrl(subscription.url);
            urlCheck = { valid: true };
          } catch (error) {
            if (error instanceof SSRFError) {
              urlCheck = { valid: false, reason: error.message };
            } else {
              throw error;
            }
          }
          urlValidationCache.set(subscription.url, urlCheck);
        }
        if (!urlCheck.valid) {
          skipped.push({
            id,
            reason: urlCheck.reason ?? "Webhook endpoint failed URL validation",
          });
          continue;
        }

        const activeSecretId = activeSecretBySubscription.get(subscription.id);
        if (!activeSecretId) {
          skipped.push({
            id,
            reason: "Subscription does not have an active signing secret",
          });
          continue;
        }

        const [updated] = await db
          .update(webhookDeliveries)
          .set({
            status: "pending",
            secretId: activeSecretId,
            nextRetryAt: null,
            lockedAt: null,
            errorMessage: null,
            maxAttempts: Math.max(
              delivery.maxAttempts,
              delivery.attemptCount + 3
            ),
            updatedAt: now,
          })
          .where(
            and(
              eq(webhookDeliveries.id, delivery.id),
              eq(webhookDeliveries.userId, userId),
              eq(webhookDeliveries.status, "failed")
            )
          )
          .returning({ id: webhookDeliveries.id });

        if (!updated) {
          skipped.push({
            id,
            reason: "Delivery status changed; refresh and try again",
          });
          continue;
        }

        try {
          await inngest.send({
            id: `webhook-deliver-bulk-retry:${updated.id}:${now.getTime()}`,
            name: "webhooks/deliver",
            data: { deliveryId: updated.id },
          });
          retriedIds.push(updated.id);
        } catch (error) {
          await db
            .update(webhookDeliveries)
            .set({
              status: "failed",
              errorMessage: "Unable to enqueue delivery retry",
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(webhookDeliveries.id, updated.id),
                eq(webhookDeliveries.userId, userId)
              )
            );
          console.error("Failed to enqueue bulk webhook retry", {
            deliveryId: updated.id,
            error: error instanceof Error ? error.message : String(error),
          });
          skipped.push({
            id: updated.id,
            reason: "Unable to enqueue delivery retry",
          });
        }
      }

      return {
        retriedIds,
        skipped,
        retriedCount: retriedIds.length,
        skippedCount: skipped.length,
      };
    }),

  retryDelivery: protectedProcedure
    .input(z.object({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.auth.user.id;

      const [delivery] = await db
        .select()
        .from(webhookDeliveries)
        .where(
          and(
            eq(webhookDeliveries.id, input.id),
            eq(webhookDeliveries.userId, userId)
          )
        );

      if (!delivery) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Webhook delivery not found",
        });
      }

      if (delivery.status === "succeeded") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This delivery has already succeeded",
        });
      }

      const now = new Date();
      const staleBefore = new Date(now.getTime() - DEFAULT_DELIVERY_LEASE_MS);
      const lockedAt = delivery.lockedAt ?? delivery.lastAttemptAt ?? null;
      if (
        delivery.status === "delivering" &&
        lockedAt !== null &&
        lockedAt > staleBefore
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This delivery is currently in progress",
        });
      }

      const [subscription] = await db
        .select()
        .from(webhookSubscriptions)
        .where(
          and(
            eq(webhookSubscriptions.id, delivery.subscriptionId),
            eq(webhookSubscriptions.userId, userId),
            isNull(webhookSubscriptions.deletedAt)
          )
        );

      if (!subscription) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Webhook subscription has been deleted",
        });
      }

      if (!subscription.active) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Enable the webhook subscription before retrying deliveries",
        });
      }

      try {
        await validateWebhookEndpointUrl(subscription.url);
      } catch (error) {
        if (error instanceof SSRFError) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: error.message,
          });
        }
        throw error;
      }

      const [activeSecret] = await db
        .select({ id: webhookSubscriptionSecrets.id })
        .from(webhookSubscriptionSecrets)
        .where(
          and(
            eq(webhookSubscriptionSecrets.subscriptionId, subscription.id),
            eq(webhookSubscriptionSecrets.isActive, true),
            isNull(webhookSubscriptionSecrets.revokedAt)
          )
        )
        .orderBy(desc(webhookSubscriptionSecrets.createdAt))
        .limit(1);

      if (!activeSecret) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Subscription does not have an active signing secret",
        });
      }

      const [updated] = await db
        .update(webhookDeliveries)
        .set({
          status: "pending",
          secretId: activeSecret.id,
          nextRetryAt: null,
          lockedAt: null,
          errorMessage: null,
          maxAttempts: Math.max(delivery.maxAttempts, delivery.attemptCount + 3),
          updatedAt: now,
        })
        .where(
          and(
            eq(webhookDeliveries.id, delivery.id),
            eq(webhookDeliveries.userId, userId),
            or(
              inArray(webhookDeliveries.status, [
                "failed",
                "cancelled",
                "retrying",
                "pending",
              ]),
              and(
                eq(webhookDeliveries.status, "delivering"),
                or(
                  isNull(webhookDeliveries.lockedAt),
                  lte(webhookDeliveries.lockedAt, staleBefore)
                )
              )
            )
          )
        )
        .returning({
          id: webhookDeliveries.id,
          status: webhookDeliveries.status,
          idempotencyKey: webhookDeliveries.idempotencyKey,
        });

      if (!updated) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Delivery status changed; refresh and try again",
        });
      }

      try {
        await inngest.send({
          id: `webhook-deliver-retry:${updated.id}:${now.getTime()}`,
          name: "webhooks/deliver",
          data: { deliveryId: updated.id },
        });
      } catch (error) {
        await db
          .update(webhookDeliveries)
          .set({
            status: "failed",
            errorMessage: "Unable to enqueue delivery retry",
            updatedAt: new Date(),
          })
          .where(eq(webhookDeliveries.id, updated.id));

        console.error("Failed to enqueue manual webhook retry", {
          deliveryId: updated.id,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Unable to enqueue delivery retry",
        });
      }

      return updated;
    }),
});
