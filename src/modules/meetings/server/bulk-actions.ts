import { TRPCError } from "@trpc/server";

import type {
  ManualDeletionDeps,
  ManualDeletionMeetingSnapshot,
  RequestManualDeletionInput,
} from "@/modules/retention/server/manual-deletion-service";
import type { DeletionRequestRecord } from "@/modules/retention/server/deletion-executor";

import { redactSignedUrlsInText } from "./media-access";
import { MAX_BULK_MEETING_IDS } from "../schemas";

export type BulkOutcomeStatus = "success" | "skipped" | "failed";

export type BulkOutcomeCode =
  | "cancelled"
  | "deleted"
  | "not_found"
  | "not_upcoming"
  | "legal_hold"
  | "export_required"
  | "conflict"
  | "confirmation_required"
  | "partial_failure"
  | "error";

export interface BulkItemOutcome {
  meetingId: string;
  meetingName: string | null;
  outcome: BulkOutcomeStatus;
  code: BulkOutcomeCode;
  reason: string | null;
}

export interface BulkActionResult {
  requestedCount: number;
  uniqueCount: number;
  duplicateCount: number;
  successCount: number;
  skippedCount: number;
  failedCount: number;
  items: BulkItemOutcome[];
}

export interface BulkCancelMeetingSnapshot {
  id: string;
  userId: string;
  name: string;
  status: string;
}

export interface BulkCancelDeps<
  TMeeting extends BulkCancelMeetingSnapshot = BulkCancelMeetingSnapshot,
> {
  getMeetingsByIds(
    ids: readonly string[],
    userId: string
  ): Promise<TMeeting[]>;
  cancelUpcomingMeeting(
    meetingId: string,
    userId: string
  ): Promise<TMeeting | null>;
  emitCancelledWebhook?: (meeting: TMeeting) => Promise<void>;
}

export interface BulkDeleteDeps<
  TMeeting extends ManualDeletionMeetingSnapshot = ManualDeletionMeetingSnapshot,
> {
  requestDeletion: (
    input: RequestManualDeletionInput
  ) => Promise<{ meeting: TMeeting; request: DeletionRequestRecord }>;
  manualDeletionDeps?: ManualDeletionDeps<TMeeting>;
  emitDeletedWebhook?: (meeting: TMeeting) => Promise<void>;
}

export function normalizeBatchMeetingIds(ids: readonly string[]): {
  uniqueIds: string[];
  duplicateCount: number;
} {
  const seen = new Set<string>();
  const uniqueIds: string[] = [];
  let duplicateCount = 0;

  for (const rawId of ids) {
    const trimmed = rawId.trim();
    if (!trimmed) {
      continue;
    }
    if (seen.has(trimmed)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(trimmed);
    uniqueIds.push(trimmed);
  }

  return { uniqueIds, duplicateCount };
}

function buildResult(
  requestedCount: number,
  uniqueCount: number,
  duplicateCount: number,
  items: BulkItemOutcome[]
): BulkActionResult {
  let successCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const item of items) {
    if (item.outcome === "success") successCount += 1;
    else if (item.outcome === "skipped") skippedCount += 1;
    else failedCount += 1;
  }

  return {
    requestedCount,
    uniqueCount,
    duplicateCount,
    successCount,
    skippedCount,
    failedCount,
    items,
  };
}

function sanitizeBatchError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const clean = redactSignedUrlsInText(raw).trim();
  return clean ? clean.slice(0, 240) : "Unexpected error during batch operation";
}

/**
 * Batch cancel selected meetings. Enforces strict user ownership and only
 * transitions meetings currently in `upcoming` status; all other statuses or
 * missing meetings are cleanly reported as `skipped`.
 */
export async function bulkCancelMeetings<
  TMeeting extends BulkCancelMeetingSnapshot,
>(
  deps: BulkCancelDeps<TMeeting>,
  input: {
    userId: string;
    ids: readonly string[];
  }
): Promise<BulkActionResult> {
  const { uniqueIds, duplicateCount } = normalizeBatchMeetingIds(input.ids);
  if (uniqueIds.length === 0) {
    return buildResult(input.ids.length, 0, duplicateCount, []);
  }
  if (uniqueIds.length > MAX_BULK_MEETING_IDS) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Select at most ${MAX_BULK_MEETING_IDS} meetings per batch`,
    });
  }

  const foundMeetings = await deps.getMeetingsByIds(uniqueIds, input.userId);
  const byId = new Map<string, TMeeting>();
  for (const meeting of foundMeetings) {
    if (meeting.userId === input.userId) {
      byId.set(meeting.id, meeting);
    }
  }

  const items: BulkItemOutcome[] = [];

  for (const meetingId of uniqueIds) {
    const existing = byId.get(meetingId);
    if (!existing) {
      items.push({
        meetingId,
        meetingName: null,
        outcome: "skipped",
        code: "not_found",
        reason: "Meeting not found",
      });
      continue;
    }

    if (existing.status !== "upcoming") {
      items.push({
        meetingId,
        meetingName: existing.name,
        outcome: "skipped",
        code: "not_upcoming",
        reason:
          existing.status === "cancelled"
            ? "Already cancelled"
            : `Cannot cancel meeting in "${existing.status}" status`,
      });
      continue;
    }

    try {
      const cancelled = await deps.cancelUpcomingMeeting(
        meetingId,
        input.userId
      );
      if (!cancelled) {
        items.push({
          meetingId,
          meetingName: existing.name,
          outcome: "skipped",
          code: "not_upcoming",
          reason: "Meeting is no longer upcoming",
        });
        continue;
      }

      if (deps.emitCancelledWebhook) {
        try {
          await deps.emitCancelledWebhook(cancelled);
        } catch (webhookError) {
          console.error("Failed to emit bulk meeting.cancelled webhook", {
            meetingId,
            error: sanitizeBatchError(webhookError),
          });
        }
      }

      items.push({
        meetingId,
        meetingName: cancelled.name,
        outcome: "success",
        code: "cancelled",
        reason: null,
      });
    } catch (error) {
      items.push({
        meetingId,
        meetingName: existing.name,
        outcome: "failed",
        code: "error",
        reason: sanitizeBatchError(error),
      });
    }
  }

  return buildResult(input.ids.length, uniqueIds.length, duplicateCount, items);
}

/**
 * Batch delete selected meetings. Every deletion is routed strictly through
 * `requestManualMeetingDeletion` so legal holds, export-before-delete
 * safeguards, confirmation checks, and immutable audits cannot be bypassed.
 */
export async function bulkDeleteMeetings<
  TMeeting extends ManualDeletionMeetingSnapshot,
>(
  deps: BulkDeleteDeps<TMeeting>,
  input: {
    userId: string;
    ids: readonly string[];
    confirmPermanentDelete?: boolean;
    reason?: string;
  }
): Promise<BulkActionResult> {
  if (input.confirmPermanentDelete !== true) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Permanent meeting deletion requires explicit confirmation.",
    });
  }

  const { uniqueIds, duplicateCount } = normalizeBatchMeetingIds(input.ids);
  if (uniqueIds.length === 0) {
    return buildResult(input.ids.length, 0, duplicateCount, []);
  }
  if (uniqueIds.length > MAX_BULK_MEETING_IDS) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Select at most ${MAX_BULK_MEETING_IDS} meetings per batch`,
    });
  }

  const items: BulkItemOutcome[] = [];

  for (const meetingId of uniqueIds) {
    try {
      const { meeting, request } = await deps.requestDeletion({
        userId: input.userId,
        meetingId,
        scope: "meeting",
        reason: input.reason,
        executeImmediately: true,
        confirmPermanentDelete: input.confirmPermanentDelete,
        via: "meetings.remove",
      });

      if (request.status !== "completed") {
        items.push({
          meetingId,
          meetingName: meeting.name,
          outcome: "failed",
          code: "partial_failure",
          reason:
            request.lastError ||
            "Meeting deletion failed partway through. Retry from Settings > Retention & Deletion.",
        });
        continue;
      }

      if (deps.emitDeletedWebhook) {
        try {
          await deps.emitDeletedWebhook(meeting);
        } catch (webhookError) {
          console.error("Failed to emit bulk meeting.deleted webhook", {
            meetingId,
            error: sanitizeBatchError(webhookError),
          });
        }
      }

      items.push({
        meetingId,
        meetingName: meeting.name,
        outcome: "success",
        code: "deleted",
        reason: null,
      });
    } catch (error) {
      if (error instanceof TRPCError) {
        if (error.code === "NOT_FOUND") {
          items.push({
            meetingId,
            meetingName: null,
            outcome: "skipped",
            code: "not_found",
            reason: error.message,
          });
          continue;
        }
        if (error.code === "PRECONDITION_FAILED") {
          const isHold = error.message.toLowerCase().includes("legal hold");
          items.push({
            meetingId,
            meetingName: null,
            outcome: "skipped",
            code: isHold ? "legal_hold" : "export_required",
            reason: error.message,
          });
          continue;
        }
        if (error.code === "CONFLICT") {
          items.push({
            meetingId,
            meetingName: null,
            outcome: "skipped",
            code: "conflict",
            reason: error.message,
          });
          continue;
        }
        if (error.code === "BAD_REQUEST") {
          items.push({
            meetingId,
            meetingName: null,
            outcome: "failed",
            code: "confirmation_required",
            reason: error.message,
          });
          continue;
        }
      }

      items.push({
        meetingId,
        meetingName: null,
        outcome: "failed",
        code: "error",
        reason: sanitizeBatchError(error),
      });
    }
  }

  return buildResult(input.ids.length, uniqueIds.length, duplicateCount, items);
}
