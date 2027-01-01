import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TRPCError } from "@trpc/server";

import type { DeletionScope, RetentionPolicyConfig } from "../../types";
import {
  executeDeletionRequest,
  type AuditLogInput,
  type DeletionRequestRecord,
  type RetentionDeletionStore,
} from "../deletion-executor";
import {
  requestManualMeetingDeletion,
  type ManualDeletionDeps,
  type ManualDeletionMeetingSnapshot,
} from "../manual-deletion-service";
import { createInitialStepStates } from "../policy-logic";
import {
  createStreamAssetDeleterWithClients,
  type StreamAssetClients,
} from "../stream-assets-logic";
import {
  applyRetentionGuardedMediaWebhookWithDeps,
  type WebhookGuardDeps,
  type WebhookRetentionSnapshot,
} from "../webhook-guard-logic";

type TestMeetingRow = ManualDeletionMeetingSnapshot & {
  status: string;
  endedAt: Date | null;
  createdAt: Date;
  transcriptPurgedAt: Date | null;
  recordingPurgedAt: Date | null;
  redactedAt: Date | null;
};

function makeMeetingRow(
  overrides: Partial<TestMeetingRow> = {}
): TestMeetingRow {
  const now = new Date("2026-12-28T00:00:00.000Z");
  return {
    id: "mtg-1",
    name: "Architecture Sync",
    userId: "user-1",
    status: "completed",
    endedAt: now,
    createdAt: now,
    legalHold: false,
    transcriptUrl: "https://stream.example.com/t.jsonl",
    recordingUrl: "https://stream.example.com/r.mp4",
    transcriptPurgedAt: null,
    recordingPurgedAt: null,
    redactedAt: null,
    ...overrides,
  };
}

function createManualHarness(options?: {
  meeting?: TestMeetingRow | null;
  policy?: Partial<RetentionPolicyConfig>;
  completedExport?: boolean;
  activeRequests?: Array<{ id: string; scope: DeletionScope; status: string }>;
  enqueueError?: Error;
  createError?: Error;
}) {
  const meeting =
    options?.meeting === undefined ? makeMeetingRow() : options.meeting;
  const requests = new Map<string, DeletionRequestRecord>();
  const audits: AuditLogInput[] = [];
  let seq = 1;
  const now = new Date("2026-12-28T00:00:00.000Z");

  const store: RetentionDeletionStore = {
    async getDeletionRequest(id, userId) {
      const req = requests.get(id);
      return req && req.userId === userId ? structuredClone(req) : null;
    },
    async claimDeletionRequest(id, userId) {
      const req = requests.get(id);
      if (
        !req ||
        req.userId !== userId ||
        (req.status !== "pending" &&
          req.status !== "partial_failure" &&
          req.status !== "failed")
      ) {
        return null;
      }
      req.status = "in_progress";
      req.attemptCount += 1;
      return structuredClone(req);
    },
    async updateDeletionRequest(id, userId, patch) {
      const req = requests.get(id);
      if (!req || req.userId !== userId) throw new Error("Not found");
      Object.assign(req, patch, { updatedAt: now });
      return structuredClone(req);
    },
    async cancelDeletionRequestRecord() {
      return null;
    },
    async createOrFindRetentionRequest() {
      throw new Error("Unused");
    },
    async getMeetingForDeletion(meetingId, userId) {
      return meeting && meeting.id === meetingId && meeting.userId === userId
        ? meeting
        : null;
    },
    async listCandidateMeetingsForUser() {
      return [];
    },
    async redactMeetingAssets() {
      return true;
    },
    async deleteMeetingRow() {
      return true;
    },
    async appendAuditLog(entry) {
      audits.push(entry);
    },
  };

  const deps: ManualDeletionDeps = {
    async getMeeting(meetingId, userId) {
      return meeting && meeting.id === meetingId && meeting.userId === userId
        ? meeting
        : null;
    },
    async getPolicy(userId) {
      return {
        userId,
        transcriptRetentionDays: null,
        recordingRetentionDays: null,
        autoDeleteEnabled: false,
        deletionMode: "redact_assets",
        requireExportBeforeDelete: false,
        ...options?.policy,
      };
    },
    async hasCompletedExport() {
      return Boolean(options?.completedExport);
    },
    async findActiveDeletionRequests() {
      return options?.activeRequests ?? [];
    },
    async createDeletionRequest(input) {
      if (options?.createError) {
        throw options.createError;
      }
      const id = `req-${seq++}`;
      const record: DeletionRequestRecord = {
        id,
        userId: input.userId,
        meetingId: input.meetingId,
        targetMeetingId: input.meetingId,
        targetMeetingName: input.meetingName,
        scope: input.scope,
        trigger: "manual",
        status: "pending",
        idempotencyKey: `manual:${id}`,
        stepStates: createInitialStepStates(input.scope),
        attemptCount: 0,
        lastError: null,
        reason: input.reason,
        scheduledFor: input.scheduledFor,
        cancelledAt: null,
        cancelledBy: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      requests.set(id, record);
      return structuredClone(record);
    },
    async markEnqueueFailed(requestId, userId, errorMessage) {
      return store.updateDeletionRequest(requestId, userId, {
        status: "failed",
        lastError: errorMessage,
      });
    },
    async appendAuditLog(entry) {
      audits.push(entry);
    },
    async enqueueDeletion() {
      if (options?.enqueueError) {
        throw options.enqueueError;
      }
    },
    async executeDeletion(requestId, userId, actorId) {
      return executeDeletionRequest(
        {
          store,
          provider: {
            async deleteTranscriptions() {
              return { deletedCount: 1 };
            },
            async deleteRecordings() {
              return { deletedCount: 1 };
            },
            async deleteChatChannel() {
              return { deleted: true };
            },
            async deleteCall() {
              return { deleted: true };
            },
          },
          now: () => now,
        },
        { requestId, userId, actorId }
      );
    },
  };

  return { deps, store, requests, audits };
}

describe("centralized manual deletion validation & concurrency", () => {
  it("enforces permanent-delete confirmation, legalHold, and requireExportBeforeDelete consistently across entry points", async () => {
    for (const via of ["meetings.remove", "retention.requestDeletion"] as const) {
      const noConfirm = createManualHarness();
      await assert.rejects(
        () =>
          requestManualMeetingDeletion(noConfirm.deps, {
            userId: "user-1",
            meetingId: "mtg-1",
            scope: "meeting",
            executeImmediately: true,
            confirmPermanentDelete: false,
            via,
          }),
        (err: unknown) =>
          err instanceof TRPCError &&
          err.code === "BAD_REQUEST" &&
          /confirmation/i.test(err.message)
      );

      const held = createManualHarness({
        meeting: makeMeetingRow({ legalHold: true }),
      });
      await assert.rejects(
        () =>
          requestManualMeetingDeletion(held.deps, {
            userId: "user-1",
            meetingId: "mtg-1",
            scope: "meeting",
            executeImmediately: true,
            confirmPermanentDelete: true,
            via,
          }),
        (err: unknown) =>
          err instanceof TRPCError && err.code === "PRECONDITION_FAILED"
      );

      const exportRequired = createManualHarness({
        policy: { requireExportBeforeDelete: true },
        completedExport: false,
      });
      await assert.rejects(
        () =>
          requestManualMeetingDeletion(exportRequired.deps, {
            userId: "user-1",
            meetingId: "mtg-1",
            scope: "meeting",
            executeImmediately: true,
            confirmPermanentDelete: true,
            via,
          }),
        (err: unknown) =>
          err instanceof TRPCError &&
          err.code === "PRECONDITION_FAILED" &&
          /export/i.test(err.message)
      );

      const exportReady = createManualHarness({
        policy: { requireExportBeforeDelete: true },
        completedExport: true,
      });
      const res = await requestManualMeetingDeletion(exportReady.deps, {
        userId: "user-1",
        meetingId: "mtg-1",
        scope: "meeting",
        executeImmediately: true,
        confirmPermanentDelete: true,
        via,
      });
      assert.equal(res.request.status, "completed");
    }
  });

  it("blocks simultaneous manual deletions on overlapping scopes and handles unique index 23505", async () => {
    const conflict = createManualHarness({
      activeRequests: [{ id: "existing-1", scope: "assets", status: "in_progress" }],
    });

    await assert.rejects(
      () =>
        requestManualMeetingDeletion(conflict.deps, {
          userId: "user-1",
          meetingId: "mtg-1",
          scope: "transcript",
          executeImmediately: true,
        }),
      (err: unknown) => err instanceof TRPCError && err.code === "CONFLICT"
    );

    const uniqueRace = createManualHarness({
      createError: Object.assign(new Error("duplicate key"), { code: "23505" }),
    });

    await assert.rejects(
      () =>
        requestManualMeetingDeletion(uniqueRace.deps, {
          userId: "user-1",
          meetingId: "mtg-1",
          scope: "transcript",
          executeImmediately: true,
        }),
      (err: unknown) => err instanceof TRPCError && err.code === "CONFLICT"
    );
  });

  it("marks request failed with sanitized error on Inngest enqueue failure and supports safe single retry", async () => {
    const harness = createManualHarness({
      enqueueError: new Error(
        "Inngest unreachable at https://api.inngest.com/send?token=secret123"
      ),
    });

    await assert.rejects(
      () =>
        requestManualMeetingDeletion(harness.deps, {
          userId: "user-1",
          meetingId: "mtg-1",
          scope: "transcript",
          executeImmediately: false,
        }),
      (err: unknown) =>
        err instanceof TRPCError && err.code === "INTERNAL_SERVER_ERROR"
    );

    const failedReq = harness.requests.get("req-1")!;
    assert.equal(failedReq.status, "failed");
    assert.match(failedReq.lastError ?? "", /\[REDACTED_URL\]/);
    assert.equal(failedReq.lastError?.includes("secret123"), false);
    assert.ok(
      harness.audits.some(
        (a) => a.action === "deletion_enqueue_failed" && a.status === "failed"
      )
    );

    // Retry execution succeeds once, and a second concurrent execution cannot duplicate it.
    const provider = {
      async deleteTranscriptions() {
        return { deletedCount: 1 };
      },
      async deleteRecordings() {
        return { deletedCount: 0 };
      },
      async deleteChatChannel() {
        return { deleted: false };
      },
      async deleteCall() {
        return { deleted: false };
      },
    };
    const firstRetry = await executeDeletionRequest(
      { store: harness.store, provider },
      { requestId: "req-1", userId: "user-1", actorId: "user-1" }
    );
    assert.equal(firstRetry.claimed, true);
    assert.equal(firstRetry.request?.status, "completed");

    const duplicateAttempt = await executeDeletionRequest(
      { store: harness.store, provider },
      { requestId: "req-1", userId: "user-1", actorId: "user-1" }
    );
    assert.equal(duplicateAttempt.claimed, false);
    assert.equal(duplicateAttempt.request?.attemptCount, 1);
  });
});

describe("webhook retention guard", () => {
  function makeWebhookDeps(
    snapshot: WebhookRetentionSnapshot | null,
    deletionScopes: DeletionScope[] = [],
    atomicUpdateResult = true
  ): WebhookGuardDeps {
    return {
      async getMeeting() {
        return snapshot;
      },
      async listDeletionScopes() {
        return deletionScopes;
      },
      async updateMeetingAssetUrlIfEligible() {
        return atomicUpdateResult;
      },
    };
  }

  it("blocks late webhooks when purged, redacted, deletion active, or atomic update sees concurrent change", async () => {
    const purgedTranscript = await applyRetentionGuardedMediaWebhookWithDeps(
      makeWebhookDeps({
        id: "mtg-1",
        transcriptPurgedAt: new Date(),
        recordingPurgedAt: null,
        redactedAt: null,
        legalHold: false,
        transcriptUrl: null,
        recordingUrl: null,
      }),
      {
        meetingId: "mtg-1",
        asset: "transcript",
        url: "https://cdn.stream.example/t.jsonl",
      }
    );
    assert.equal(purgedTranscript.status, "skipped");

    const purgedRecording = await applyRetentionGuardedMediaWebhookWithDeps(
      makeWebhookDeps({
        id: "mtg-1",
        transcriptPurgedAt: null,
        recordingPurgedAt: new Date(),
        redactedAt: null,
        legalHold: false,
        transcriptUrl: null,
        recordingUrl: null,
      }),
      {
        meetingId: "mtg-1",
        asset: "recording",
        url: "https://cdn.stream.example/r.mp4",
      }
    );
    assert.equal(purgedRecording.status, "skipped");

    const heldExisting = await applyRetentionGuardedMediaWebhookWithDeps(
      makeWebhookDeps({
        id: "mtg-1",
        transcriptPurgedAt: null,
        recordingPurgedAt: null,
        redactedAt: null,
        legalHold: true,
        transcriptUrl: "https://cdn.stream.example/original.jsonl",
        recordingUrl: null,
      }),
      {
        meetingId: "mtg-1",
        asset: "transcript",
        url: "https://cdn.stream.example/overwrite.jsonl",
      }
    );
    assert.equal(heldExisting.status, "skipped");
    assert.equal(
      heldExisting.status === "skipped" ? heldExisting.reason : "",
      "legal_hold_preserved"
    );

    const atomicRace = await applyRetentionGuardedMediaWebhookWithDeps(
      makeWebhookDeps(
        {
          id: "mtg-1",
          transcriptPurgedAt: null,
          recordingPurgedAt: null,
          redactedAt: null,
          legalHold: false,
          transcriptUrl: null,
          recordingUrl: null,
        },
        [],
        false
      ),
      {
        meetingId: "mtg-1",
        asset: "recording",
        url: "https://cdn.stream.example/r.mp4",
      }
    );
    assert.equal(atomicRace.status, "skipped");

    const missing = await applyRetentionGuardedMediaWebhookWithDeps(
      makeWebhookDeps(null, []),
      {
        meetingId: "missing",
        asset: "transcript",
        url: "https://cdn.stream.example/t.jsonl",
      }
    );
    assert.equal(missing.status, "not_found");
  });
});

describe("Stream asset deleter validation & 404 handling", () => {
  it("validates recording session_id and filename and handles Stream 404s safely", async () => {
    const deletedRecordings: Array<{ session: string; filename: string }> = [];

    const badClients: StreamAssetClients = {
      getCall() {
        return {
          async listTranscriptions() {
            return { transcriptions: [] };
          },
          async listRecordings() {
            return {
              recordings: [{ session_id: "   ", filename: "rec-1.mp4" }],
            };
          },
          async get() {
            return { call: { session: null } };
          },
          async deleteTranscription() {},
          async deleteRecording() {},
          async delete() {},
        };
      },
      async deleteChatChannel() {},
    };

    await assert.rejects(
      () => createStreamAssetDeleterWithClients(badClients).deleteRecordings("mtg-1"),
      /session or filename/i
    );

    const goodClients: StreamAssetClients = {
      getCall() {
        return {
          async listTranscriptions() {
            return { transcriptions: [] };
          },
          async listRecordings() {
            return {
              recordings: [
                { session_id: " sess-1 ", filename: " rec-1.mp4 " },
                { session_id: "sess-2", filename: "rec-2.mp4" },
              ],
            };
          },
          async get() {
            return { call: { session: null } };
          },
          async deleteTranscription() {},
          async deleteRecording(params) {
            if (params.session === "sess-2") {
              throw Object.assign(new Error("Not found"), { status: 404 });
            }
            deletedRecordings.push(params);
          },
          async delete() {
            throw { code: 16 };
          },
        };
      },
      async deleteChatChannel() {
        throw { status: 404 };
      },
    };

    const deleter = createStreamAssetDeleterWithClients(goodClients);
    const recResult = await deleter.deleteRecordings("mtg-1");
    assert.equal(recResult.deletedCount, 1);
    assert.deepEqual(deletedRecordings, [
      { session: "sess-1", filename: "rec-1.mp4" },
    ]);
    assert.deepEqual(await deleter.deleteChatChannel("mtg-1"), {
      deleted: false,
    });
    assert.deepEqual(await deleter.deleteCall("mtg-1"), { deleted: false });
  });
});
