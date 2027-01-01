import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  requestManualMeetingDeletion,
  type ManualDeletionDeps,
  type ManualDeletionMeetingSnapshot,
} from "@/modules/retention/server/manual-deletion-service";
import type { DeletionRequestRecord } from "@/modules/retention/server/deletion-executor";
import { getDefaultRetentionPolicy } from "@/modules/retention/server/policy-logic";
import type { DeletionScope, RetentionPolicyConfig } from "@/modules/retention/types";

import {
  bulkCancelMeetings,
  bulkDeleteMeetings,
  normalizeBatchMeetingIds,
  type BulkCancelMeetingSnapshot,
} from "../bulk-actions";
import {
  bulkCancelMeetingsSchema,
  bulkDeleteMeetingsSchema,
  MAX_BULK_MEETING_IDS,
} from "../../schemas";
import {
  countUpcomingSelected,
  extractSelectedIds,
  formatBulkSummaryMessage,
  getSelectionResetKey,
  isBulkBarVisible,
  reconcileRowSelectionAfterBatch,
} from "../../utils/bulk-selection";

interface HarnessMeeting extends BulkCancelMeetingSnapshot, ManualDeletionMeetingSnapshot {}

function createBulkHarness(initial: {
  meetings: HarnessMeeting[];
  policies?: Map<string, RetentionPolicyConfig>;
  completedExports?: Set<string>;
  deletionStatusOverride?: Map<string, DeletionRequestRecord["status"]>;
}) {
  const meetings = new Map<string, HarnessMeeting>(
    initial.meetings.map((m) => [m.id, structuredClone(m)])
  );
  const policies = initial.policies ?? new Map<string, RetentionPolicyConfig>();
  const completedExports = initial.completedExports ?? new Set<string>();
  const deletionStatusOverride =
    initial.deletionStatusOverride ?? new Map<string, DeletionRequestRecord["status"]>();
  const deletionRequests: DeletionRequestRecord[] = [];
  const auditLogs: Array<{ action: string; targetMeetingId?: string | null }> = [];
  const emittedWebhooks: Array<{ eventType: string; meetingId: string }> = [];
  let seq = 1;
  const now = new Date("2026-12-29T18:00:00.000Z");

  const manualDeletionDeps: ManualDeletionDeps<HarnessMeeting> = {
    async getMeeting(meetingId, userId) {
      const m = meetings.get(meetingId);
      return m && m.userId === userId ? structuredClone(m) : null;
    },
    async getPolicy(userId) {
      return policies.get(userId) ?? getDefaultRetentionPolicy(userId);
    },
    async hasCompletedExport(meetingId, userId) {
      return completedExports.has(`${userId}:${meetingId}`);
    },
    async findActiveDeletionRequests(meetingId, userId) {
      return deletionRequests
        .filter(
          (r) =>
            r.targetMeetingId === meetingId &&
            r.userId === userId &&
            (r.status === "pending" || r.status === "in_progress")
        )
        .map((r) => ({ id: r.id, scope: r.scope, status: r.status }));
    },
    async createDeletionRequest(input) {
      const req: DeletionRequestRecord = {
        id: `del-${seq++}`,
        userId: input.userId,
        meetingId: input.meetingId,
        targetMeetingId: input.meetingId,
        targetMeetingName: input.meetingName,
        scope: input.scope as DeletionScope,
        trigger: "manual",
        status: "pending",
        idempotencyKey: `manual:${input.userId}:${input.meetingId}:${seq}`,
        stepStates: {
          stream_transcription: { status: "pending" },
          stream_recording: { status: "pending" },
          stream_chat: { status: "pending" },
          stream_call: { status: "pending" },
          database: { status: "pending" },
        },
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
      deletionRequests.push(req);
      return structuredClone(req);
    },
    async markEnqueueFailed(requestId, _userId, errorMessage) {
      const req = deletionRequests.find((r) => r.id === requestId)!;
      req.status = "failed";
      req.lastError = errorMessage;
      return structuredClone(req);
    },
    async appendAuditLog(entry) {
      auditLogs.push({
        action: entry.action,
        targetMeetingId: entry.targetMeetingId,
      });
    },
    async enqueueDeletion() {},
    async executeDeletion(requestId) {
      const req = deletionRequests.find((r) => r.id === requestId)!;
      const override = deletionStatusOverride.get(req.targetMeetingId);
      req.status = override ?? "completed";
      if (req.status !== "completed") {
        req.lastError = "Stream asset removal failed partway through";
      } else {
        req.completedAt = now;
        meetings.delete(req.targetMeetingId);
      }
      return { claimed: true, request: structuredClone(req) };
    },
  };

  return {
    meetings,
    deletionRequests,
    auditLogs,
    emittedWebhooks,
    manualDeletionDeps,
    cancelDeps: {
      async getMeetingsByIds(ids: readonly string[], userId: string) {
        return ids
          .map((id) => meetings.get(id))
          .filter((m): m is HarnessMeeting => Boolean(m && m.userId === userId))
          .map((m) => structuredClone(m));
      },
      async cancelUpcomingMeeting(meetingId: string, userId: string) {
        const m = meetings.get(meetingId);
        if (!m || m.userId !== userId || m.status !== "upcoming") {
          return null;
        }
        m.status = "cancelled";
        return structuredClone(m);
      },
      async emitCancelledWebhook(meeting: HarnessMeeting) {
        emittedWebhooks.push({
          eventType: "meeting.cancelled",
          meetingId: meeting.id,
        });
      },
    },
    deleteDeps: {
      requestDeletion: (input: Parameters<typeof requestManualMeetingDeletion<HarnessMeeting>>[1]) =>
        requestManualMeetingDeletion(manualDeletionDeps, input),
      async emitDeletedWebhook(meeting: HarnessMeeting) {
        emittedWebhooks.push({
          eventType: "meeting.deleted",
          meetingId: meeting.id,
        });
      },
    },
  };
}

function makeMeeting(
  overrides: Partial<HarnessMeeting> & { id: string }
): HarnessMeeting {
  return {
    userId: "user-1",
    name: `Meeting ${overrides.id}`,
    status: "upcoming",
    legalHold: false,
    transcriptUrl: null,
    recordingUrl: null,
    ...overrides,
  };
}

describe("bulk meeting cancel & delete (#329)", () => {
  it("batch cancel succeeds for upcoming meetings and skips non-upcoming meetings", async () => {
    const harness = createBulkHarness({
      meetings: [
        makeMeeting({ id: "m-up-1", status: "upcoming", name: "Upcoming 1" }),
        makeMeeting({ id: "m-comp", status: "completed", name: "Completed" }),
        makeMeeting({ id: "m-act", status: "active", name: "Active" }),
        makeMeeting({ id: "m-proc", status: "processing", name: "Processing" }),
        makeMeeting({ id: "m-canc", status: "cancelled", name: "Cancelled" }),
      ],
    });

    const result = await bulkCancelMeetings(harness.cancelDeps, {
      userId: "user-1",
      ids: ["m-up-1", "m-comp", "m-act", "m-proc", "m-canc"],
    });

    assert.equal(result.successCount, 1);
    assert.equal(result.skippedCount, 4);
    assert.equal(result.failedCount, 0);
    assert.equal(harness.meetings.get("m-up-1")?.status, "cancelled");
    assert.equal(harness.meetings.get("m-comp")?.status, "completed");
    assert.deepEqual(harness.emittedWebhooks, [
      { eventType: "meeting.cancelled", meetingId: "m-up-1" },
    ]);
  });

  it("batch cancel enforces strict user scoping and skips other users' meetings", async () => {
    const harness = createBulkHarness({
      meetings: [
        makeMeeting({ id: "m-own", userId: "user-1", status: "upcoming" }),
        makeMeeting({ id: "m-other", userId: "user-2", status: "upcoming" }),
      ],
    });

    const result = await bulkCancelMeetings(harness.cancelDeps, {
      userId: "user-1",
      ids: ["m-own", "m-other"],
    });

    assert.equal(result.successCount, 1);
    assert.equal(result.skippedCount, 1);
    assert.equal(result.items[1].code, "not_found");
    assert.equal(harness.meetings.get("m-own")?.status, "cancelled");
    assert.equal(harness.meetings.get("m-other")?.status, "upcoming");
  });

  it("routes batch delete through requestManualMeetingDeletion, blocking legal holds and unexported meetings when required", async () => {
    const policies = new Map<string, RetentionPolicyConfig>([
      [
        "user-1",
        {
          ...getDefaultRetentionPolicy("user-1"),
          requireExportBeforeDelete: true,
        },
      ],
    ]);

    const harness = createBulkHarness({
      meetings: [
        makeMeeting({ id: "m-allowed", status: "completed", legalHold: false }),
        makeMeeting({ id: "m-held", status: "completed", legalHold: true }),
        makeMeeting({ id: "m-no-export", status: "completed", legalHold: false }),
      ],
      policies,
      completedExports: new Set(["user-1:m-allowed", "user-1:m-held"]),
    });

    const result = await bulkDeleteMeetings(harness.deleteDeps, {
      userId: "user-1",
      ids: ["m-allowed", "m-held", "m-no-export"],
      confirmPermanentDelete: true,
    });

    assert.equal(result.successCount, 1);
    assert.equal(result.skippedCount, 2);
    assert.equal(result.failedCount, 0);
    assert.equal(result.items[0].outcome, "success");
    assert.equal(result.items[1].code, "legal_hold");
    assert.equal(result.items[2].code, "export_required");
    assert.equal(harness.meetings.has("m-allowed"), false);
    assert.equal(harness.meetings.has("m-held"), true);
    assert.equal(harness.meetings.has("m-no-export"), true);
    assert.equal(harness.deletionRequests.length, 1);
  });

  it("reports mixed partial success counts (success, skipped, failed) and failures accurately", async () => {
    const deletionStatusOverride = new Map<string, DeletionRequestRecord["status"]>([
      ["m-partial", "partial_failure"],
    ]);
    const harness = createBulkHarness({
      meetings: [
        makeMeeting({ id: "m-ok", status: "completed" }),
        makeMeeting({ id: "m-hold", status: "completed", legalHold: true }),
        makeMeeting({ id: "m-partial", status: "completed" }),
      ],
      deletionStatusOverride,
    });

    const result = await bulkDeleteMeetings(harness.deleteDeps, {
      userId: "user-1",
      ids: ["m-ok", "m-hold", "m-partial"],
      confirmPermanentDelete: true,
    });

    assert.equal(result.successCount, 1);
    assert.equal(result.skippedCount, 1);
    assert.equal(result.failedCount, 1);
    assert.equal(result.items[2].code, "partial_failure");
    assert.equal(
      formatBulkSummaryMessage("delete", result),
      "1 deleted, 1 skipped, 1 failed"
    );

    const requestsBefore = harness.deletionRequests.length;
    await assert.rejects(
      () =>
        bulkDeleteMeetings(harness.deleteDeps, {
          userId: "user-1",
          ids: ["m-hold"],
          confirmPermanentDelete: false,
        }),
      /explicit confirmation/i
    );
    assert.equal(harness.deletionRequests.length, requestsBefore);

    assert.throws(() =>
      bulkDeleteMeetingsSchema.parse({
        ids: ["m1"],
        confirmPermanentDelete: false,
      })
    );
    assert.throws(() =>
      bulkDeleteMeetingsSchema.parse({
        ids: Array.from({ length: MAX_BULK_MEETING_IDS + 1 }, (_, i) => `m-${i}`),
        confirmPermanentDelete: true,
      })
    );
    assert.throws(() =>
      bulkCancelMeetingsSchema.parse({
        ids: Array.from({ length: MAX_BULK_MEETING_IDS + 1 }, (_, i) => `m-${i}`),
      })
    );
    await assert.rejects(
      () =>
        bulkDeleteMeetings(harness.deleteDeps, {
          userId: "user-1",
          ids: Array.from({ length: MAX_BULK_MEETING_IDS + 1 }, (_, i) => `m-${i}`),
          confirmPermanentDelete: true,
        }),
      /at most 25 meetings per batch/i
    );
    assert.equal(MAX_BULK_MEETING_IDS, 25);
  });

  it("deduplicates repeated IDs and handles empty selections safely", async () => {
    assert.deepEqual(normalizeBatchMeetingIds(["m1", " m1 ", "", "m2", "m1"]), {
      uniqueIds: ["m1", "m2"],
      duplicateCount: 2,
    });

    const harness = createBulkHarness({
      meetings: [makeMeeting({ id: "m1", status: "upcoming" })],
    });

    const emptyCancel = await bulkCancelMeetings(harness.cancelDeps, {
      userId: "user-1",
      ids: [],
    });
    assert.equal(emptyCancel.uniqueCount, 0);
    assert.equal(emptyCancel.successCount, 0);

    const dupCancel = await bulkCancelMeetings(harness.cancelDeps, {
      userId: "user-1",
      ids: ["m1", "m1", "m1"],
    });
    assert.equal(dupCancel.requestedCount, 3);
    assert.equal(dupCancel.uniqueCount, 1);
    assert.equal(dupCancel.duplicateCount, 2);
    assert.equal(dupCancel.successCount, 1);
    assert.equal(harness.emittedWebhooks.length, 1);

    assert.throws(() => bulkCancelMeetingsSchema.parse({ ids: [] }));
    assert.throws(() => bulkDeleteMeetingsSchema.parse({ ids: [] }));
  });

  it("updates row selection state safely after batch completion and controls bulk bar visibility", () => {
    assert.equal(isBulkBarVisible([]), false);
    assert.equal(isBulkBarVisible(["m1"]), true);

    const initialSelection = { m1: true, m2: true, m3: true, "": true };
    const selectedIds = extractSelectedIds(initialSelection);
    assert.deepEqual(selectedIds, ["m1", "m2", "m3"]);
    assert.equal(
      countUpcomingSelected(selectedIds, [
        { id: "m1", status: "upcoming" },
        { id: "m2", status: "completed" },
        { id: "m3", status: "upcoming" },
      ]),
      2
    );

    const partialNext = reconcileRowSelectionAfterBatch(initialSelection, {
      successCount: 1,
      skippedCount: 1,
      failedCount: 1,
      items: [
        { meetingId: "m1", meetingName: "A", outcome: "success", code: "deleted", reason: null },
        { meetingId: "m2", meetingName: "B", outcome: "skipped", code: "legal_hold", reason: "Hold" },
        { meetingId: "m3", meetingName: "C", outcome: "failed", code: "error", reason: "Err" },
      ],
    });
    assert.deepEqual(partialNext, { m2: true, m3: true });

    const allSuccessNext = reconcileRowSelectionAfterBatch(
      { m1: true },
      {
        successCount: 1,
        skippedCount: 0,
        failedCount: 0,
        items: [
          { meetingId: "m1", meetingName: "A", outcome: "success", code: "cancelled", reason: null },
        ],
      }
    );
    assert.deepEqual(allSuccessNext, {});
  });

  it("preserves optional DataTable API and wires selection checkboxes + bulk bar into meetings UI", () => {
    const dataTableSrc = readFileSync(
      path.resolve(process.cwd(), "src/components/data-table.tsx"),
      "utf8"
    );
    const columnSrc = readFileSync(
      path.resolve(process.cwd(), "src/modules/meetings/ui/components/column.tsx"),
      "utf8"
    );
    const viewSrc = readFileSync(
      path.resolve(process.cwd(), "src/modules/meetings/ui/views/meetings-view.tsx"),
      "utf8"
    );
    const agentsViewSrc = readFileSync(
      path.resolve(process.cwd(), "src/modules/agents/ui/views/agents-view.tsx"),
      "utf8"
    );

    assert.ok(dataTableSrc.includes("rowSelection?: RowSelectionState;"));
    assert.ok(dataTableSrc.includes("onRowSelectionChange?: OnChangeFn<RowSelectionState>;"));
    assert.ok(columnSrc.includes('aria-label="Select all meetings on this page"'));
    assert.ok(columnSrc.includes("e.stopPropagation()"));
    assert.ok(viewSrc.includes('aria-label="Bulk meeting actions"'));
    assert.ok(viewSrc.includes("confirmPermanentDelete: true"));
    assert.ok(viewSrc.includes("getSelectionResetKey(filters)"));
    assert.ok(viewSrc.includes("setRowSelection({})"));
    assert.ok(viewSrc.includes("MAX_BULK_MEETING_IDS"));
    assert.ok(viewSrc.includes("trpc.meetings.bulkCancel.mutationOptions"));
    assert.ok(viewSrc.includes("trpc.meetings.bulkDelete.mutationOptions"));
    assert.ok(!agentsViewSrc.includes("rowSelection"));

    const keyBase = getSelectionResetKey({
      search: "",
      status: null,
      agentId: null,
      from: null,
      to: null,
      page: 1,
    });
    assert.notEqual(
      getSelectionResetKey({
        search: "q",
        status: null,
        agentId: null,
        from: null,
        to: null,
        page: 1,
      }),
      keyBase
    );
    assert.notEqual(
      getSelectionResetKey({
        search: "",
        status: "upcoming",
        agentId: null,
        from: null,
        to: null,
        page: 1,
      }),
      keyBase
    );
    assert.notEqual(
      getSelectionResetKey({
        search: "",
        status: null,
        agentId: null,
        from: null,
        to: null,
        page: 2,
      }),
      keyBase
    );
  });
});
