import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  encryptWebhookSecret,
  generateWebhookSecret,
  verifyWebhookSignature,
} from "../server/crypto";
import {
  executeWebhookDelivery,
  publishWebhookEvent,
  recoverStaleWebhookDeliveries,
  type DeliveryContext,
  type DeliveryUpdatePatch,
  type StoredSubscription,
  type StoredSubscriptionSecret,
  type StoredWebhookDelivery,
  type StoredWebhookEvent,
  type WebhookDeliveryStore,
} from "../server/delivery";
import {
  applyMediaPolicyToMeetingWebhookData,
  buildMeetingWebhookIdempotencyKey,
  buildTaskWebhookIdempotencyKey,
} from "../server/emit";
import {
  buildDeliveredPayload,
  computeRetryDelayMs,
  PUBLIC_MEETING_FAILURE_REASON,
  toPublicMeetingFailureReason,
} from "../server/payload";
import type { WebhookEventType } from "../schemas";
import type { HttpDispatchRequest } from "../server/ssrf";

const TEST_ENCRYPTION_KEY = "unit-test-webhook-encryption-key";

class InMemoryWebhookStore implements WebhookDeliveryStore {
  subscriptions = new Map<string, StoredSubscription>();
  secrets = new Map<string, StoredSubscriptionSecret>();
  events = new Map<string, StoredWebhookEvent>();
  deliveries = new Map<string, StoredWebhookDelivery>();

  addSubscription(params: {
    id: string;
    userId: string;
    url: string;
    events: WebhookEventType[];
    includeTranscript?: boolean;
    active?: boolean;
  }): { subscription: StoredSubscription; secret: string; secretId: string } {
    const subscription: StoredSubscription = {
      id: params.id,
      userId: params.userId,
      url: params.url,
      events: params.events,
      includeTranscript: params.includeTranscript ?? false,
      active: params.active ?? true,
      deletedAt: null,
    };
    this.subscriptions.set(subscription.id, subscription);

    const { secret } = generateWebhookSecret();
    const secretId = `sec_${params.id}_1`;
    this.secrets.set(secretId, {
      id: secretId,
      subscriptionId: subscription.id,
      secretEncrypted: encryptWebhookSecret(secret, TEST_ENCRYPTION_KEY),
      version: 1,
      isActive: true,
      revokedAt: null,
    });

    return { subscription, secret, secretId };
  }

  rotateSecret(subscriptionId: string): { newSecret: string; newSecretId: string } {
    const now = new Date();
    let maxVersion = 0;
    for (const sec of this.secrets.values()) {
      if (sec.subscriptionId === subscriptionId) {
        maxVersion = Math.max(maxVersion, sec.version);
        if (sec.isActive) {
          sec.isActive = false;
          sec.revokedAt = now;
        }
      }
    }
    for (const delivery of this.deliveries.values()) {
      if (
        delivery.subscriptionId === subscriptionId &&
        (delivery.status === "pending" || delivery.status === "retrying")
      ) {
        delivery.status = "cancelled";
        delivery.errorMessage = "Subscription secret rotated";
        delivery.nextRetryAt = null;
      }
    }
    const { secret } = generateWebhookSecret();
    const newSecretId = `sec_${subscriptionId}_${maxVersion + 1}`;
    this.secrets.set(newSecretId, {
      id: newSecretId,
      subscriptionId,
      secretEncrypted: encryptWebhookSecret(secret, TEST_ENCRYPTION_KEY),
      version: maxVersion + 1,
      isActive: true,
      revokedAt: null,
    });
    return { newSecret: secret, newSecretId };
  }

  deleteSubscription(subscriptionId: string): void {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return;
    const now = new Date();
    sub.deletedAt = now;
    sub.active = false;
    for (const sec of this.secrets.values()) {
      if (sec.subscriptionId === subscriptionId && sec.isActive) {
        sec.isActive = false;
        sec.revokedAt = now;
      }
    }
  }

  async insertEventIfNew(input: {
    id: string;
    userId: string;
    eventType: WebhookEventType;
    resourceType: "meeting" | "task";
    resourceId: string;
    idempotencyKey: string;
    payload: Record<string, unknown>;
  }): Promise<StoredWebhookEvent | null> {
    for (const existing of this.events.values()) {
      if (
        existing.userId === input.userId &&
        existing.idempotencyKey === input.idempotencyKey
      ) {
        return null;
      }
    }
    const row: StoredWebhookEvent = { ...input };
    this.events.set(row.id, row);
    return row;
  }

  async findMatchingSubscriptions(
    userId: string,
    eventType: WebhookEventType
  ) {
    const matches: Array<{ id: string; activeSecretId: string }> = [];
    for (const sub of this.subscriptions.values()) {
      if (
        sub.userId !== userId ||
        sub.deletedAt !== null ||
        !sub.active ||
        !sub.events.includes(eventType)
      ) {
        continue;
      }
      const activeSecret = [...this.secrets.values()].find(
        (sec) =>
          sec.subscriptionId === sub.id &&
          sec.isActive &&
          sec.revokedAt === null
      );
      if (activeSecret) {
        matches.push({ id: sub.id, activeSecretId: activeSecret.id });
      }
    }
    return matches;
  }

  async insertDeliveryIfNew(input: {
    id: string;
    userId: string;
    subscriptionId: string;
    secretId: string;
    eventId: string;
    idempotencyKey: string;
    maxAttempts: number;
  }): Promise<StoredWebhookDelivery | null> {
    for (const existing of this.deliveries.values()) {
      if (
        (existing.subscriptionId === input.subscriptionId &&
          existing.eventId === input.eventId) ||
        existing.idempotencyKey === input.idempotencyKey
      ) {
        return null;
      }
    }
    const row: StoredWebhookDelivery = {
      id: input.id,
      userId: input.userId,
      subscriptionId: input.subscriptionId,
      secretId: input.secretId,
      eventId: input.eventId,
      idempotencyKey: input.idempotencyKey,
      status: "pending",
      attemptCount: 0,
      maxAttempts: input.maxAttempts,
      nextRetryAt: null,
      lockedAt: null,
      lastAttemptAt: null,
      deliveredAt: null,
      responseStatus: null,
      responseBodyPreview: null,
      errorMessage: null,
      requestDurationMs: null,
      createdAt: new Date(),
    };
    this.deliveries.set(row.id, row);
    return row;
  }

  async loadDeliveryContext(deliveryId: string): Promise<DeliveryContext | null> {
    const delivery = this.deliveries.get(deliveryId);
    if (!delivery) return null;
    return {
      delivery: { ...delivery },
      event: this.events.get(delivery.eventId) ?? null,
      subscription: this.subscriptions.get(delivery.subscriptionId) ?? null,
      secret: delivery.secretId
        ? this.secrets.get(delivery.secretId) ?? null
        : null,
    };
  }

  async claimDeliveryAttempt(
    deliveryId: string,
    expectedAttemptCount: number,
    nextAttemptCount: number,
    attemptedAt: Date,
    staleBefore: Date
  ): Promise<boolean> {
    const row = this.deliveries.get(deliveryId);
    if (!row) return false;
    const isClaimableStatus =
      row.status === "pending" ||
      row.status === "retrying" ||
      (row.status === "delivering" &&
        (row.lockedAt == null || row.lockedAt <= staleBefore));
    if (row.attemptCount !== expectedAttemptCount || !isClaimableStatus) {
      return false;
    }
    row.status = "delivering";
    row.attemptCount = nextAttemptCount;
    row.lastAttemptAt = attemptedAt;
    row.lockedAt = attemptedAt;
    return true;
  }

  async markEnqueueFailed(
    deliveryIds: string[],
    errorMessage: string
  ): Promise<void> {
    for (const id of deliveryIds) {
      const row = this.deliveries.get(id);
      if (row && (row.status === "pending" || row.status === "retrying")) {
        row.status = "failed";
        row.errorMessage = errorMessage;
        row.nextRetryAt = null;
        row.lockedAt = null;
      }
    }
  }

  async findStaleRecoverableDeliveries(params: {
    deliveringStaleBefore: Date;
    pendingStaleBefore: Date;
    limit?: number;
  }): Promise<StoredWebhookDelivery[]> {
    const out: StoredWebhookDelivery[] = [];
    for (const row of this.deliveries.values()) {
      const isStaleDelivering =
        row.status === "delivering" &&
        (row.lockedAt == null || row.lockedAt <= params.deliveringStaleBefore);
      const isStalePending =
        row.status === "pending" &&
        row.attemptCount === 0 &&
        (row.createdAt ?? new Date(0)) <= params.pendingStaleBefore;
      if (isStaleDelivering || isStalePending) {
        out.push({ ...row });
      }
      if (out.length >= (params.limit ?? 50)) break;
    }
    return out;
  }

  async reclaimStaleDeliveringRow(
    deliveryId: string,
    expectedAttemptCount: number,
    staleBefore: Date,
    now: Date
  ): Promise<"reclaimed" | "exhausted" | "skipped"> {
    const row = this.deliveries.get(deliveryId);
    if (
      !row ||
      row.attemptCount !== expectedAttemptCount ||
      row.status !== "delivering" ||
      (row.lockedAt != null && row.lockedAt > staleBefore)
    ) {
      return "skipped";
    }
    if (row.attemptCount >= row.maxAttempts) {
      row.status = "failed";
      row.lockedAt = null;
      row.nextRetryAt = null;
      row.errorMessage = "Delivery exhausted retry budget after worker lease expired";
      return "exhausted";
    }
    row.status = "retrying";
    row.lockedAt = null;
    row.nextRetryAt = now;
    row.errorMessage = "Reclaimed after stale worker lock expired";
    return "reclaimed";
  }

  async finishDeliveryAttempt(
    deliveryId: string,
    patch: DeliveryUpdatePatch
  ): Promise<void> {
    const row = this.deliveries.get(deliveryId);
    if (!row) return;
    if (row.status === "cancelled" && patch.status !== "cancelled") return;
    row.status = patch.status;
    row.lockedAt = null;
    if (patch.nextRetryAt !== undefined) row.nextRetryAt = patch.nextRetryAt;
    if (patch.deliveredAt !== undefined) row.deliveredAt = patch.deliveredAt;
    if (patch.responseStatus !== undefined)
      row.responseStatus = patch.responseStatus;
    if (patch.responseBodyPreview !== undefined)
      row.responseBodyPreview = patch.responseBodyPreview;
    if (patch.errorMessage !== undefined) row.errorMessage = patch.errorMessage;
    if (patch.requestDurationMs !== undefined)
      row.requestDurationMs = patch.requestDurationMs;
  }
}

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 as const }];

describe("webhook publishing, signing, redaction, retries, rotation, and deletion", () => {
  it("scopes deliveries to workspace userId and signs per subscription", async () => {
    const store = new InMemoryWebhookStore();
    const subA1 = store.addSubscription({
      id: "sub_a1",
      userId: "user_a",
      url: "https://a1.example.com/hook",
      events: ["meeting.completed"],
    });
    const subA2 = store.addSubscription({
      id: "sub_a2",
      userId: "user_a",
      url: "https://a2.example.com/hook",
      events: ["meeting.completed"],
      includeTranscript: true,
    });
    store.addSubscription({
      id: "sub_b1",
      userId: "user_b",
      url: "https://b1.example.com/hook",
      events: ["meeting.completed"],
    });

    const queued: string[] = [];
    const published = await publishWebhookEvent(
      {
        store,
        enqueueDeliveries: async (items) => {
          queued.push(...items.map((i) => i.deliveryId));
        },
      },
      {
        userId: "user_a",
        eventType: "meeting.completed",
        resourceType: "meeting",
        resourceId: "mtg_1",
        idempotencyKey: "meeting.completed:mtg_1:1",
        data: {
          meetingId: "mtg_1",
          name: "Weekly Sync",
          status: "completed",
          hasTranscript: true,
          transcriptUrl: "https://cdn.example.com/transcript.jsonl",
          transcriptText: "Alice: Let's ship Friday.",
        },
      }
    );

    assert.equal(published.created, true);
    assert.equal(published.deliveriesCreated, 2);
    assert.equal(queued.length, 2);

    const captured = new Map<string, HttpDispatchRequest>();
    const fixedNow = new Date("2026-12-28T12:00:00.000Z");

    for (const deliveryId of queued) {
      const outcome = await executeWebhookDelivery(
        {
          store,
          lookup: publicLookup,
          encryptionKey: TEST_ENCRYPTION_KEY,
          now: () => fixedNow,
          transport: async (req) => {
            captured.set(req.url.hostname, req);
            return { statusCode: 200, bodyPreview: "ok", durationMs: 25 };
          },
        },
        deliveryId
      );
      assert.deepEqual(outcome, { action: "succeeded", statusCode: 200 });
    }

    // user_b was never targeted
    assert.equal(captured.has("b1.example.com"), false);

    // Distinct signatures per subscription + transcript redaction default
    const reqA1 = captured.get("a1.example.com")!;
    const reqA2 = captured.get("a2.example.com")!;
    assert.notEqual(
      reqA1.headers["X-Integra-Signature"],
      reqA2.headers["X-Integra-Signature"]
    );

    const nowSec = Math.floor(fixedNow.getTime() / 1000);
    assert.equal(
      verifyWebhookSignature(
        reqA1.body,
        reqA1.headers["X-Integra-Signature"],
        subA1.secret,
        { nowSeconds: nowSec }
      ).valid,
      true
    );
    assert.equal(
      verifyWebhookSignature(
        reqA1.body,
        reqA1.headers["X-Integra-Signature"],
        subA2.secret,
        { nowSeconds: nowSec }
      ).valid,
      false
    );
    assert.equal(
      verifyWebhookSignature(
        reqA2.body,
        reqA2.headers["X-Integra-Signature"],
        subA2.secret,
        { nowSeconds: nowSec }
      ).valid,
      true
    );

    const parsedA1 = JSON.parse(reqA1.body);
    const parsedA2 = JSON.parse(reqA2.body);
    assert.equal(parsedA1.data.hasTranscript, true);
    assert.equal(parsedA1.data.transcriptUrl, null);
    assert.equal(parsedA1.data.transcriptText, null);
    assert.equal(parsedA1.data.transcriptRedacted, true);

    assert.equal(
      parsedA2.data.transcriptUrl,
      "https://cdn.example.com/transcript.jsonl"
    );
    assert.equal(parsedA2.data.transcriptText, "Alice: Let's ship Friday.");
    assert.equal(parsedA2.data.transcriptRedacted, false);
  });

  it("redacts nested transcript fields unless explicitly subscribed", () => {
    const redacted = buildDeliveredPayload(
      {
        id: "evt_1",
        type: "meeting.transcription_ready",
        data: {
          hasTranscript: true,
          transcriptUrl: "https://secret.example.com/t.jsonl",
          nested: { sourceEvidence: "Quoted private speech" },
        },
      },
      { includeTranscript: false }
    ) as { data: Record<string, unknown> };

    assert.equal(redacted.data.transcriptUrl, null);
    assert.equal(
      (redacted.data.nested as Record<string, unknown>).sourceEvidence,
      null
    );
    assert.equal(redacted.data.transcriptRedacted, true);
  });

  it("deduplicates repeated events and concurrent delivery claims", async () => {
    const store = new InMemoryWebhookStore();
    store.addSubscription({
      id: "sub_dedupe",
      userId: "user_1",
      url: "https://dedupe.example.com/hook",
      events: ["task.created"],
    });

    const queued: string[] = [];
    const first = await publishWebhookEvent(
      {
        store,
        enqueueDeliveries: async (items) => {
          queued.push(...items.map((i) => i.deliveryId));
        },
      },
      {
        userId: "user_1",
        eventType: "task.created",
        resourceType: "task",
        resourceId: "task_1",
        idempotencyKey: "task.created:task_1:unique",
        data: { taskId: "task_1", title: "Follow up" },
      }
    );

    const duplicate = await publishWebhookEvent(
      {
        store,
        enqueueDeliveries: async (items) => {
          queued.push(...items.map((i) => i.deliveryId));
        },
      },
      {
        userId: "user_1",
        eventType: "task.created",
        resourceType: "task",
        resourceId: "task_1",
        idempotencyKey: "task.created:task_1:unique",
        data: { taskId: "task_1", title: "Follow up" },
      }
    );

    assert.equal(first.created, true);
    assert.equal(first.deliveriesCreated, 1);
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.deliveriesCreated, 0);
    assert.equal(queued.length, 1);

    let sendCount = 0;
    const [r1, r2] = await Promise.all([
      executeWebhookDelivery(
        {
          store,
          lookup: publicLookup,
          encryptionKey: TEST_ENCRYPTION_KEY,
          transport: async () => {
            sendCount++;
            return { statusCode: 200, bodyPreview: "ok", durationMs: 5 };
          },
        },
        queued[0]
      ),
      executeWebhookDelivery(
        {
          store,
          lookup: publicLookup,
          encryptionKey: TEST_ENCRYPTION_KEY,
          transport: async () => {
            sendCount++;
            return { statusCode: 200, bodyPreview: "ok", durationMs: 5 };
          },
        },
        queued[0]
      ),
    ]);

    assert.equal(sendCount, 1);
    const actions = [r1.action, r2.action].sort();
    assert.deepEqual(actions, ["skipped", "succeeded"]);
  });

  it("retries with exponential backoff preserving idempotency keys and stops after maxAttempts or 4xx", async () => {
    assert.equal(
      computeRetryDelayMs(1, { baseDelayMs: 1000, maxDelayMs: 10000, jitterRatio: 0 }),
      1000
    );
    assert.equal(
      computeRetryDelayMs(2, { baseDelayMs: 1000, maxDelayMs: 10000, jitterRatio: 0 }),
      2000
    );
    assert.equal(
      computeRetryDelayMs(3, { baseDelayMs: 1000, maxDelayMs: 10000, jitterRatio: 0 }),
      4000
    );
    assert.equal(
      computeRetryDelayMs(5, { baseDelayMs: 1000, maxDelayMs: 10000, jitterRatio: 0 }),
      10000
    );

    const store = new InMemoryWebhookStore();
    store.addSubscription({
      id: "sub_retry",
      userId: "user_1",
      url: "https://retry.example.com/hook",
      events: ["meeting.started", "meeting.ended"],
    });

    const queued: string[] = [];
    await publishWebhookEvent(
      {
        store,
        maxAttempts: 3,
        enqueueDeliveries: async (items) => {
          queued.push(...items.map((i) => i.deliveryId));
        },
      },
      {
        userId: "user_1",
        eventType: "meeting.started",
        resourceType: "meeting",
        resourceId: "mtg_retry",
        idempotencyKey: "meeting.started:mtg_retry:1",
        data: { meetingId: "mtg_retry" },
      }
    );

    const deliveryId = queued[0];
    const seenDeliveryHeaders: string[] = [];
    let attempt = 0;

    const retryDeps = {
      store,
      lookup: publicLookup,
      encryptionKey: TEST_ENCRYPTION_KEY,
      retryOptions: { baseDelayMs: 1_000, maxDelayMs: 30_000, jitterRatio: 0 },
      transport: async (req: HttpDispatchRequest) => {
        attempt++;
        seenDeliveryHeaders.push(req.headers["X-Integra-Delivery"]);
        if (attempt < 3) {
          return { statusCode: 503, bodyPreview: "unavailable", durationMs: 10 };
        }
        return { statusCode: 200, bodyPreview: "recovered", durationMs: 15 };
      },
    };

    const res1 = await executeWebhookDelivery(retryDeps, deliveryId);
    assert.equal(res1.action, "retry");
    if (res1.action === "retry") assert.equal(res1.delayMs, 1_000);

    const res2 = await executeWebhookDelivery(retryDeps, deliveryId);
    assert.equal(res2.action, "retry");
    if (res2.action === "retry") assert.equal(res2.delayMs, 2_000);

    const res3 = await executeWebhookDelivery(retryDeps, deliveryId);
    assert.deepEqual(res3, { action: "succeeded", statusCode: 200 });

    assert.equal(seenDeliveryHeaders.length, 3);
    assert.equal(new Set(seenDeliveryHeaders).size, 1);

    // Non-retryable 400 and 302 redirect must fail immediately
    const queuedPermanent: string[] = [];
    await publishWebhookEvent(
      {
        store,
        maxAttempts: 5,
        enqueueDeliveries: async (items) => {
          queuedPermanent.push(...items.map((i) => i.deliveryId));
        },
      },
      {
        userId: "user_1",
        eventType: "meeting.ended",
        resourceType: "meeting",
        resourceId: "mtg_400",
        idempotencyKey: "meeting.ended:mtg_400:1",
        data: { meetingId: "mtg_400" },
      }
    );

    const permOutcome = await executeWebhookDelivery(
      {
        store,
        lookup: publicLookup,
        encryptionKey: TEST_ENCRYPTION_KEY,
        transport: async () => ({
          statusCode: 302,
          bodyPreview: "redirect",
          durationMs: 4,
        }),
      },
      queuedPermanent[0]
    );
    assert.equal(permOutcome.action, "failed");
    assert.equal(store.deliveries.get(queuedPermanent[0])?.attemptCount, 1);
  });

  it("stops pending sends on secret rotation and signs future events with new secret", async () => {
    const store = new InMemoryWebhookStore();
    const { secret: oldSecret } = store.addSubscription({
      id: "sub_rot",
      userId: "user_1",
      url: "https://rotate.example.com/hook",
      events: ["meeting.created"],
    });

    const queuedBefore: string[] = [];
    await publishWebhookEvent(
      {
        store,
        enqueueDeliveries: async (items) => {
          queuedBefore.push(...items.map((i) => i.deliveryId));
        },
      },
      {
        userId: "user_1",
        eventType: "meeting.created",
        resourceType: "meeting",
        resourceId: "mtg_before",
        idempotencyKey: "meeting.created:mtg_before:1",
        data: { meetingId: "mtg_before" },
      }
    );

    const { newSecret } = store.rotateSecret("sub_rot");

    let sent = 0;
    const oldResult = await executeWebhookDelivery(
      {
        store,
        lookup: publicLookup,
        encryptionKey: TEST_ENCRYPTION_KEY,
        transport: async () => {
          sent++;
          return { statusCode: 200, bodyPreview: "ok", durationMs: 5 };
        },
      },
      queuedBefore[0]
    );

    assert.equal(sent, 0);
    assert.equal(oldResult.action, "skipped");
    assert.equal(store.deliveries.get(queuedBefore[0])?.status, "cancelled");

    // New event after rotation delivers and signs with newSecret only
    const queuedAfter: string[] = [];
    await publishWebhookEvent(
      {
        store,
        enqueueDeliveries: async (items) => {
          queuedAfter.push(...items.map((i) => i.deliveryId));
        },
      },
      {
        userId: "user_1",
        eventType: "meeting.created",
        resourceType: "meeting",
        resourceId: "mtg_after",
        idempotencyKey: "meeting.created:mtg_after:1",
        data: { meetingId: "mtg_after" },
      }
    );

    let capturedReq: HttpDispatchRequest | null = null;
    const now = new Date("2026-12-28T13:00:00.000Z");
    const afterResult = await executeWebhookDelivery(
      {
        store,
        lookup: publicLookup,
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => now,
        transport: async (req) => {
          capturedReq = req;
          return { statusCode: 200, bodyPreview: "ok", durationMs: 8 };
        },
      },
      queuedAfter[0]
    );

    assert.deepEqual(afterResult, { action: "succeeded", statusCode: 200 });
    assert.ok(capturedReq);
    const req = capturedReq as HttpDispatchRequest;
    const nowSec = Math.floor(now.getTime() / 1000);
    assert.equal(
      verifyWebhookSignature(
        req.body,
        req.headers["X-Integra-Signature"],
        newSecret,
        { nowSeconds: nowSec }
      ).valid,
      true
    );
    assert.equal(
      verifyWebhookSignature(
        req.body,
        req.headers["X-Integra-Signature"],
        oldSecret,
        { nowSeconds: nowSec }
      ).valid,
      false
    );
  });

  it("stops queued and future sends when an endpoint is deleted", async () => {
    const store = new InMemoryWebhookStore();
    store.addSubscription({
      id: "sub_del",
      userId: "user_1",
      url: "https://delete.example.com/hook",
      events: ["meeting.cancelled"],
    });

    const queued: string[] = [];
    await publishWebhookEvent(
      {
        store,
        enqueueDeliveries: async (items) => {
          queued.push(...items.map((i) => i.deliveryId));
        },
      },
      {
        userId: "user_1",
        eventType: "meeting.cancelled",
        resourceType: "meeting",
        resourceId: "mtg_del",
        idempotencyKey: "meeting.cancelled:mtg_del:1",
        data: { meetingId: "mtg_del" },
      }
    );

    store.deleteSubscription("sub_del");

    let sent = 0;
    const result = await executeWebhookDelivery(
      {
        store,
        lookup: publicLookup,
        encryptionKey: TEST_ENCRYPTION_KEY,
        transport: async () => {
          sent++;
          return { statusCode: 200, bodyPreview: "ok", durationMs: 5 };
        },
      },
      queued[0]
    );

    assert.equal(sent, 0);
    assert.equal(result.action, "cancelled");
    assert.equal(store.deliveries.get(queued[0])?.status, "cancelled");

    const afterDelete = await publishWebhookEvent(
      {
        store,
        enqueueDeliveries: async () => {
          throw new Error("Should not enqueue after deletion");
        },
      },
      {
        userId: "user_1",
        eventType: "meeting.cancelled",
        resourceType: "meeting",
        resourceId: "mtg_del_2",
        idempotencyKey: "meeting.cancelled:mtg_del_2:1",
        data: { meetingId: "mtg_del_2" },
      }
    );

    assert.equal(afterDelete.deliveriesCreated, 0);
  });

  it("does not store outbound_webhook_events when no active subscriptions match", async () => {
    const store = new InMemoryWebhookStore();
    store.addSubscription({
      id: "sub_inactive",
      userId: "user_1",
      url: "https://inactive.example.com/hook",
      events: ["meeting.completed"],
      active: false,
    });
    store.addSubscription({
      id: "sub_other_event",
      userId: "user_1",
      url: "https://other.example.com/hook",
      events: ["task.created"],
      active: true,
    });

    const result = await publishWebhookEvent(
      {
        store,
        enqueueDeliveries: async () => {
          throw new Error("Should not enqueue when nothing matches");
        },
      },
      {
        userId: "user_1",
        eventType: "meeting.completed",
        resourceType: "meeting",
        resourceId: "mtg_unsub",
        idempotencyKey: "meeting.completed:mtg_unsub:1",
        data: { meetingId: "mtg_unsub", summary: "Sensitive summary text" },
      }
    );

    assert.deepEqual(result, {
      created: false,
      eventId: null,
      deliveriesCreated: 0,
    });
    assert.equal(store.events.size, 0);
    assert.equal(store.deliveries.size, 0);
  });

  it("marks deliveries as failed when enqueueDeliveries rejects instead of leaving them pending", async () => {
    const store = new InMemoryWebhookStore();
    store.addSubscription({
      id: "sub_enq_fail",
      userId: "user_1",
      url: "https://enq-fail.example.com/hook",
      events: ["meeting.created"],
    });

    const errors: unknown[] = [];
    const published = await publishWebhookEvent(
      {
        store,
        enqueueDeliveries: async () => {
          throw new Error("Inngest unavailable");
        },
        onEnqueueError: (err) => errors.push(err),
      },
      {
        userId: "user_1",
        eventType: "meeting.created",
        resourceType: "meeting",
        resourceId: "mtg_enq_fail",
        idempotencyKey: "meeting.created:mtg_enq_fail",
        data: { meetingId: "mtg_enq_fail" },
      }
    );

    assert.equal(published.created, true);
    assert.equal(published.deliveriesCreated, 1);
    assert.equal(errors.length, 1);

    const [delivery] = [...store.deliveries.values()];
    assert.equal(delivery.status, "failed");
    assert.equal(delivery.errorMessage, "Unable to enqueue webhook delivery");
  });

  it("reclaims stale locked delivering rows after worker crash and exhausts 503 / fails 4xx", async () => {
    const store = new InMemoryWebhookStore();
    store.addSubscription({
      id: "sub_stale",
      userId: "user_1",
      url: "https://stale.example.com/hook",
      events: ["meeting.started", "meeting.ended"],
    });

    const queued: string[] = [];
    await publishWebhookEvent(
      {
        store,
        maxAttempts: 3,
        enqueueDeliveries: async (items) => {
          queued.push(...items.map((i) => i.deliveryId));
        },
      },
      {
        userId: "user_1",
        eventType: "meeting.started",
        resourceType: "meeting",
        resourceId: "mtg_crash",
        idempotencyKey: "meeting.started:mtg_crash:1",
        data: { meetingId: "mtg_crash" },
      }
    );

    const deliveryId = queued[0];
    const crashTime = new Date("2026-12-28T10:00:00.000Z");
    const claimed = await store.claimDeliveryAttempt(
      deliveryId,
      0,
      1,
      crashTime,
      new Date(crashTime.getTime() - 60_000)
    );
    assert.equal(claimed, true);
    assert.equal(store.deliveries.get(deliveryId)?.status, "delivering");

    // Within active lease window, a second worker must skip.
    const activeLeaseRes = await executeWebhookDelivery(
      {
        store,
        lookup: publicLookup,
        encryptionKey: TEST_ENCRYPTION_KEY,
        now: () => new Date(crashTime.getTime() + 10_000),
        leaseMs: 60_000,
        transport: async () => ({ statusCode: 200, bodyPreview: "ok", durationMs: 5 }),
      },
      deliveryId
    );
    assert.equal(activeLeaseRes.action, "skipped");

    // After lease expires, sweeper reclaims and re-enqueues, and execution succeeds.
    const recoveredQueue: string[] = [];
    const recovery = await recoverStaleWebhookDeliveries({
      store,
      enqueueDeliveries: async (items) => {
        recoveredQueue.push(...items.map((i) => i.deliveryId));
      },
      now: () => new Date(crashTime.getTime() + 65_000),
      leaseMs: 60_000,
    });
    assert.equal(recovery.reclaimedDelivering, 1);
    assert.deepEqual(recoveredQueue, [deliveryId]);
    assert.equal(store.deliveries.get(deliveryId)?.status, "retrying");
    assert.equal(store.deliveries.get(deliveryId)?.lockedAt, null);

    // Exhaust remaining attempts with 503 responses.
    const deps503 = {
      store,
      lookup: publicLookup,
      encryptionKey: TEST_ENCRYPTION_KEY,
      now: () => new Date(crashTime.getTime() + 70_000),
      retryOptions: { baseDelayMs: 1000, maxDelayMs: 10_000, jitterRatio: 0 },
      transport: async () => ({
        statusCode: 503,
        bodyPreview: "overloaded",
        durationMs: 10,
      }),
    };
    const attempt2 = await executeWebhookDelivery(deps503, deliveryId);
    assert.equal(attempt2.action, "retry");
    const attempt3 = await executeWebhookDelivery(deps503, deliveryId);
    assert.equal(attempt3.action, "failed");
    assert.equal(store.deliveries.get(deliveryId)?.status, "failed");
    assert.equal(store.deliveries.get(deliveryId)?.attemptCount, 3);
    assert.equal(store.deliveries.get(deliveryId)?.lockedAt, null);

    // Permanent 4xx failure stops after 1 attempt.
    const queued4xx: string[] = [];
    await publishWebhookEvent(
      {
        store,
        maxAttempts: 5,
        enqueueDeliveries: async (items) => {
          queued4xx.push(...items.map((i) => i.deliveryId));
        },
      },
      {
        userId: "user_1",
        eventType: "meeting.ended",
        resourceType: "meeting",
        resourceId: "mtg_404",
        idempotencyKey: "meeting.ended:mtg_404:1",
        data: { meetingId: "mtg_404" },
      }
    );
    const res404 = await executeWebhookDelivery(
      {
        store,
        lookup: publicLookup,
        encryptionKey: TEST_ENCRYPTION_KEY,
        transport: async () => ({
          statusCode: 404,
          bodyPreview: "not found",
          durationMs: 5,
        }),
      },
      queued4xx[0]
    );
    assert.equal(res404.action, "failed");
    assert.equal(store.deliveries.get(queued4xx[0])?.status, "failed");
    assert.equal(store.deliveries.get(queued4xx[0])?.attemptCount, 1);
  });

  it("sanitizes internal error messages in meeting.failed payloads and enforces media access policies", () => {
    const leakyError = new Error(
      "OpenAI key sk-live-secret-123 failed against postgresql://admin:supersecret@db.internal:5432/prod\n at processTicks"
    );
    const sanitized = toPublicMeetingFailureReason(leakyError);
    assert.equal(sanitized, PUBLIC_MEETING_FAILURE_REASON);
    assert.equal(sanitized.includes("sk-live"), false);
    assert.equal(sanitized.includes("supersecret"), false);
    assert.equal(sanitized.includes("postgresql://"), false);

    const failedPayload = applyMediaPolicyToMeetingWebhookData({
      eventType: "meeting.failed",
      meeting: {
        id: "mtg_fail",
        userId: "user_1",
        name: "Incident Review",
        status: "cancelled",
        agentId: "agent_1",
        recordingUrl: "https://stream.example.com/rec.mp4?token=secret",
        transcriptUrl: "https://stream.example.com/tr.jsonl?token=secret",
      },
      policy: {
        allowRecording: false,
        allowTranscript: false,
        ttlSeconds: 300,
        policyVersion: 2,
        revokedAt: new Date("2026-12-28T00:00:00.000Z"),
      },
      failureReason: leakyError.message,
    });

    assert.equal(failedPayload.failureReason, PUBLIC_MEETING_FAILURE_REASON);
    assert.equal(failedPayload.recordingUrl, null);
    assert.equal(failedPayload.recordingRedacted, true);
    assert.equal(failedPayload.transcriptUrl, null);
  });

  it("derives deterministic idempotency keys for meeting and task mutations and deduplicates retries", async () => {
    const updatedAt = new Date("2026-12-28T15:00:00.000Z");
    const completedAt = new Date("2026-12-28T15:05:00.000Z");

    const k1 = buildMeetingWebhookIdempotencyKey({
      eventType: "meeting.updated",
      meeting: { id: "mtg_1", status: "upcoming", updatedAt },
    });
    const k2 = buildMeetingWebhookIdempotencyKey({
      eventType: "meeting.updated",
      meeting: { id: "mtg_1", status: "upcoming", updatedAt },
    });
    assert.equal(k1, k2);
    assert.equal(k1, "meeting.updated:mtg_1:upcoming:2026-12-28T15:00:00.000Z");

    const t1 = buildTaskWebhookIdempotencyKey({
      eventType: "task.completed",
      task: { id: "task_9", status: "completed", completedAt, updatedAt },
    });
    const t2 = buildTaskWebhookIdempotencyKey({
      eventType: "task.completed",
      task: { id: "task_9", status: "completed", completedAt, updatedAt },
    });
    assert.equal(t1, t2);
    assert.equal(t1, "task.completed:task_9:2026-12-28T15:05:00.000Z");

    const store = new InMemoryWebhookStore();
    store.addSubscription({
      id: "sub_idem",
      userId: "user_1",
      url: "https://idem.example.com/hook",
      events: ["meeting.updated"],
    });

    const first = await publishWebhookEvent(
      { store, enqueueDeliveries: async () => {} },
      {
        userId: "user_1",
        eventType: "meeting.updated",
        resourceType: "meeting",
        resourceId: "mtg_1",
        idempotencyKey: k1,
        data: { meetingId: "mtg_1" },
      }
    );
    const retry = await publishWebhookEvent(
      { store, enqueueDeliveries: async () => {} },
      {
        userId: "user_1",
        eventType: "meeting.updated",
        resourceType: "meeting",
        resourceId: "mtg_1",
        idempotencyKey: k2,
        data: { meetingId: "mtg_1" },
      }
    );

    assert.equal(first.created, true);
    assert.equal(retry.created, false);
    assert.equal(store.events.size, 1);
    assert.equal(store.deliveries.size, 1);
  });

  it("marks reclaimed retrying deliveries as failed if recovery enqueue throws", async () => {
    const store = new InMemoryWebhookStore();
    store.addSubscription({
      id: "sub_recover_fail",
      userId: "user_1",
      url: "https://recover.example.com/hook",
      events: ["meeting.completed"],
    });
    const created = new Date("2026-12-28T10:00:00.000Z");
    const now = new Date("2026-12-28T10:30:00.000Z");
    store.events.set("evt_recover_1", {
      id: "evt_recover_1",
      userId: "user_1",
      eventType: "meeting.completed",
      resourceType: "meeting",
      resourceId: "mtg_r1",
      idempotencyKey: "meeting.completed:mtg_r1:1",
      payload: { id: "evt_recover_1", type: "meeting.completed", data: {} },
    });
    store.deliveries.set("del_recover_1", {
      id: "del_recover_1",
      eventId: "evt_recover_1",
      subscriptionId: "sub_recover_1",
      secretId: null,
      userId: "user_1",
      status: "delivering",
      attemptCount: 1,
      maxAttempts: 5,
      idempotencyKey: "evt_recover_1:sub_recover_1",
      nextRetryAt: null,
      lastAttemptAt: created,
      lockedAt: created,
      deliveredAt: null,
      responseStatus: null,
      responseBodyPreview: null,
      errorMessage: null,
      requestDurationMs: null,
      createdAt: created,
    });

    const summary = await recoverStaleWebhookDeliveries({
      store,
      now: () => now,
      enqueueDeliveries: async () => {
        throw new Error("Inngest unavailable");
      },
    });

    assert.equal(summary.reclaimedDelivering, 1);
    const row = store.deliveries.get("del_recover_1")!;
    assert.equal(row.status, "failed");
    assert.equal(row.lockedAt, null);
    assert.equal(row.nextRetryAt, null);
  });

  it("preserves transcriptRedacted=true when media policy disallows transcripts even if subscription sets includeTranscript", () => {
    const data = applyMediaPolicyToMeetingWebhookData({
      eventType: "meeting.completed",
      meeting: {
        id: "mtg_pol_1",
        userId: "user_1",
        name: "Policy Sync",
        status: "completed",
        agentId: "agent_1",
        scheduledAt: null,
        startedAt: null,
        endedAt: null,
        summary: "Done",
        recordingUrl: "https://cdn.example.com/rec.mp4",
        transcriptUrl: "https://cdn.example.com/tr.jsonl",
        updatedAt: new Date("2026-12-28T15:00:00.000Z"),
      },
      policy: {
        allowRecording: true,
        allowTranscript: false,
        ttlSeconds: 300,
        policyVersion: 2,
        revokedAt: null,
      },
    });

    assert.equal(data.hasTranscript, true);
    assert.equal(data.transcriptUrl, null);
    assert.equal(data.transcriptRedacted, true);

    const delivered = buildDeliveredPayload(
      { id: "evt_pol_1", type: "meeting.completed", data },
      { includeTranscript: true }
    );
    const deliveredData = delivered.data as Record<string, unknown>;
    assert.equal(deliveredData.transcriptUrl, null);
    assert.equal(deliveredData.transcriptRedacted, true);
  });
});
