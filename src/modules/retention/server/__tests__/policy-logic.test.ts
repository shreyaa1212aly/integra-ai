import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  requestDeletionSchema,
  retentionPolicyUpsertSchema,
  setLegalHoldSchema,
} from "../../schemas";
import {
  buildLegalHoldAuditDetails,
  buildRetentionIdempotencyKey,
  canCancelDeletionStatus,
  canRetryDeletionStatus,
  createInitialStepStates,
  deriveDeletionStatus,
  doDeletionScopesConflict,
  evaluateMeetingRetention,
  extractStreamSessionFromTranscriptionUrl,
  formatMeetingExportMarkdown,
  isStreamNotFoundError,
  shouldSkipWebhookForRetention,
} from "../policy-logic";
import {
  paginateAuditEntries,
  resolveRetentionDays,
} from "../../utils/retention-validation";

describe("retention schemas", () => {
  it("validates retention day bounds and auto-delete requirements", () => {
    assert.equal(
      retentionPolicyUpsertSchema.safeParse({
        transcriptRetentionDays: 30,
        recordingRetentionDays: 90,
        autoDeleteEnabled: true,
        deletionMode: "redact_assets",
        requireExportBeforeDelete: false,
      }).success,
      true
    );

    // Auto-delete requires at least one retention period.
    const noWindow = retentionPolicyUpsertSchema.safeParse({
      transcriptRetentionDays: null,
      recordingRetentionDays: null,
      autoDeleteEnabled: true,
      deletionMode: "redact_assets",
      requireExportBeforeDelete: false,
    });
    assert.equal(noWindow.success, false);

    // Out-of-bounds and non-integer days are rejected.
    assert.equal(
      retentionPolicyUpsertSchema.safeParse({
        transcriptRetentionDays: 0,
        recordingRetentionDays: null,
        autoDeleteEnabled: false,
        deletionMode: "redact_assets",
        requireExportBeforeDelete: false,
      }).success,
      false
    );
    assert.equal(
      retentionPolicyUpsertSchema.safeParse({
        transcriptRetentionDays: 3651,
        recordingRetentionDays: null,
        autoDeleteEnabled: false,
        deletionMode: "redact_assets",
        requireExportBeforeDelete: false,
      }).success,
      false
    );
    assert.equal(
      retentionPolicyUpsertSchema.safeParse({
        transcriptRetentionDays: 14.5,
        recordingRetentionDays: null,
        autoDeleteEnabled: false,
        deletionMode: "redact_assets",
        requireExportBeforeDelete: false,
      }).success,
      false
    );
  });

  it("requires explicit confirmation for permanent meeting deletion", () => {
    assert.equal(
      requestDeletionSchema.safeParse({
        meetingId: "mtg-1",
        scope: "meeting",
        confirmPermanentDelete: false,
      }).success,
      false
    );
    assert.equal(
      requestDeletionSchema.safeParse({
        meetingId: "mtg-1",
        scope: "meeting",
        confirmPermanentDelete: true,
      }).success,
      true
    );
    assert.equal(
      requestDeletionSchema.safeParse({
        meetingId: "mtg-1",
        scope: "transcript",
      }).success,
      true
    );
  });

  it("validates legal hold input", () => {
    assert.equal(
      setLegalHoldSchema.safeParse({
        meetingId: "mtg-1",
        legalHold: true,
        reason: "Audit hold",
      }).success,
      true
    );
    assert.equal(
      setLegalHoldSchema.safeParse({
        meetingId: "  ",
        legalHold: true,
      }).success,
      false
    );
  });
});

describe("evaluateMeetingRetention", () => {
  const now = new Date("2026-12-28T00:00:00.000Z");
  const baseMeeting = {
    id: "mtg-1",
    name: "Weekly Sync",
    status: "completed",
    legalHold: false,
    endedAt: new Date("2026-11-01T00:00:00.000Z"), // 57 days old
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
    transcriptUrl: "https://stream.example.com/t.jsonl",
    recordingUrl: "https://stream.example.com/r.mp4",
    transcriptPurgedAt: null,
    recordingPurgedAt: null,
    redactedAt: null,
  };

  it("skips meetings under legal hold", () => {
    const res = evaluateMeetingRetention(
      { ...baseMeeting, legalHold: true },
      {
        transcriptRetentionDays: 30,
        recordingRetentionDays: 30,
        deletionMode: "delete_meeting",
      },
      now
    );
    assert.equal(res.action, "skip_legal_hold");
  });

  it("skips active or upcoming meetings", () => {
    const res = evaluateMeetingRetention(
      { ...baseMeeting, status: "active" },
      {
        transcriptRetentionDays: 30,
        recordingRetentionDays: 30,
        deletionMode: "redact_assets",
      },
      now
    );
    assert.equal(res.action, "skip_not_eligible");
  });

  it("purges only expired asset scopes in redact_assets mode", () => {
    const transcriptOnly = evaluateMeetingRetention(
      baseMeeting,
      {
        transcriptRetentionDays: 30,
        recordingRetentionDays: 90,
        deletionMode: "redact_assets",
      },
      now
    );
    assert.deepEqual(transcriptOnly, {
      action: "purge",
      scope: "transcript",
      expiredAssets: ["transcript"],
    });

    const bothAssets = evaluateMeetingRetention(
      baseMeeting,
      {
        transcriptRetentionDays: 30,
        recordingRetentionDays: 45,
        deletionMode: "redact_assets",
      },
      now
    );
    assert.deepEqual(bothAssets, {
      action: "purge",
      scope: "assets",
      expiredAssets: ["transcript", "recording"],
    });
  });

  it("stages transcript redaction before full meeting deletion when windows differ", () => {
    const earlyStage = evaluateMeetingRetention(
      baseMeeting,
      {
        transcriptRetentionDays: 30,
        recordingRetentionDays: 90,
        deletionMode: "delete_meeting",
      },
      now
    );
    assert.equal(earlyStage.action, "purge");
    assert.equal(earlyStage.scope, "transcript");

    const finalStage = evaluateMeetingRetention(
      baseMeeting,
      {
        transcriptRetentionDays: 30,
        recordingRetentionDays: 45,
        deletionMode: "delete_meeting",
      },
      now
    );
    assert.equal(finalStage.action, "purge");
    assert.equal(finalStage.scope, "meeting");
  });

  it("skips already-purged assets in redact_assets mode", () => {
    const res = evaluateMeetingRetention(
      {
        ...baseMeeting,
        transcriptUrl: null,
        transcriptPurgedAt: new Date("2026-12-01T00:00:00.000Z"),
      },
      {
        transcriptRetentionDays: 30,
        recordingRetentionDays: 90,
        deletionMode: "redact_assets",
      },
      now
    );
    assert.equal(res.action, "skip_no_expired_assets");
  });
});

describe("deletion state helpers & webhook safeguards", () => {
  it("derives status across partial failure, full failure, and completion", () => {
    const states = createInitialStepStates("meeting");
    states.stream_transcription.status = "completed";
    states.stream_recording.status = "failed";
    assert.equal(deriveDeletionStatus(states, "meeting"), "partial_failure");

    const allFailed = createInitialStepStates("transcript");
    allFailed.stream_transcription.status = "failed";
    assert.equal(deriveDeletionStatus(allFailed, "transcript"), "failed");

    states.stream_recording.status = "completed";
    states.stream_chat.status = "completed";
    states.stream_call.status = "completed";
    states.database.status = "completed";
    assert.equal(deriveDeletionStatus(states, "meeting"), "completed");
  });

  it("checks retry and cancel eligibility", () => {
    assert.equal(canCancelDeletionStatus("pending"), true);
    assert.equal(canCancelDeletionStatus("partial_failure"), true);
    assert.equal(canCancelDeletionStatus("failed"), true);
    assert.equal(canCancelDeletionStatus("in_progress"), false);
    assert.equal(canCancelDeletionStatus("completed"), false);
    assert.equal(canCancelDeletionStatus("cancelled"), false);

    assert.equal(canRetryDeletionStatus("partial_failure"), true);
    assert.equal(canRetryDeletionStatus("failed"), true);
    assert.equal(canRetryDeletionStatus("pending"), false);
    assert.equal(canRetryDeletionStatus("completed"), false);
  });

  it("blocks late webhooks after purge, redaction, or active deletion", () => {
    assert.deepEqual(shouldSkipWebhookForRetention(null, []), {
      skipTranscript: true,
      skipRecording: true,
      reason: "meeting_not_found",
    });

    const onlyTranscriptPurged = shouldSkipWebhookForRetention(
      { transcriptPurgedAt: new Date(), recordingPurgedAt: null, redactedAt: null },
      []
    );
    assert.equal(onlyTranscriptPurged.skipTranscript, true);
    assert.equal(onlyTranscriptPurged.skipRecording, false);

    const activeAssetDeletion = shouldSkipWebhookForRetention(
      { transcriptPurgedAt: null, recordingPurgedAt: null, redactedAt: null },
      ["assets"]
    );
    assert.equal(activeAssetDeletion.skipTranscript, true);
    assert.equal(activeAssetDeletion.skipRecording, true);
  });

  it("extracts session id from transcription urls and recognizes Stream 404s", () => {
    assert.equal(
      extractStreamSessionFromTranscriptionUrl(
        "https://ohio.stream-io-cdn.com/123/video/call/default/mtg-1/sess-abc/transcriptions/t.jsonl"
      ),
      "sess-abc"
    );
    assert.equal(isStreamNotFoundError({ status: 404 }), true);
    assert.equal(isStreamNotFoundError({ code: 16 }), true);
    assert.equal(
      isStreamNotFoundError(new Error("Call does not exist")),
      true
    );
    assert.equal(isStreamNotFoundError(new Error("Rate limited")), false);
  });

  it("builds deterministic retention idempotency keys and markdown exports", () => {
    assert.equal(
      buildRetentionIdempotencyKey("user-1", "mtg-1", "assets"),
      "retention:user-1:mtg-1:assets"
    );

    const md = formatMeetingExportMarkdown({
      exportedAt: "2026-12-28T00:00:00.000Z",
      format: "markdown",
      meeting: {
        id: "mtg-1",
        name: "Q4 Planning",
        status: "completed",
        agenda: "Budget review",
        scheduledAt: null,
        startedAt: null,
        endedAt: null,
        legalHold: false,
        legalHoldReason: null,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
      summary: "### Overview\nReviewed Q4 budget.",
      recordingUrl: null,
      transcript: [
        { speaker: "Ada", text: "Hello team", start_ts: 65000, stop_ts: 68000 },
      ],
      decisions: [
        {
          id: "d-1",
          type: "decision",
          text: "Approve Q4 budget",
          status: "resolved",
          ownerName: "Ada",
          sourceEvidence: null,
        },
      ],
      tasks: [],
    });

    assert.match(md, /# Meeting Export: Q4 Planning/);
    assert.match(md, /\*\*\[1:05\] Ada:\*\* Hello team/);
    assert.match(md, /Approve Q4 budget/);
  });

  it("preserves legalHoldReason snapshot in audit metadata for enable and release", () => {
    const enabled = buildLegalHoldAuditDetails({
      nextLegalHold: true,
      previousLegalHoldReason: null,
      nextLegalHoldReason: "Pending compliance audit",
    });
    assert.deepEqual(enabled, {
      legalHold: true,
      hasReason: true,
      legalHoldReason: "Pending compliance audit",
    });

    const released = buildLegalHoldAuditDetails({
      nextLegalHold: false,
      previousLegalHoldReason: "Pending compliance audit",
      nextLegalHoldReason: null,
      releaseReason: "Audit closed",
    });
    assert.deepEqual(released, {
      legalHold: false,
      hasReason: true,
      legalHoldReason: "Pending compliance audit",
      releaseReason: "Audit closed",
    });
  });

  it("detects conflicting active deletion scopes", () => {
    assert.equal(doDeletionScopesConflict("meeting", "transcript"), true);
    assert.equal(doDeletionScopesConflict("transcript", "meeting"), true);
    assert.equal(doDeletionScopesConflict("assets", "recording"), true);
    assert.equal(doDeletionScopesConflict("recording", "assets"), true);
    assert.equal(doDeletionScopesConflict("transcript", "transcript"), true);
    assert.equal(doDeletionScopesConflict("transcript", "recording"), false);
  });

  it("rejects fractional or blank custom retention days and paginates audit entries", () => {
    assert.equal(resolveRetentionDays("never", ""), null);
    assert.equal(resolveRetentionDays("30", ""), 30);
    assert.equal(resolveRetentionDays("custom", "45"), 45);
    assert.equal(Number.isNaN(resolveRetentionDays("custom", "14.5")), true);
    assert.equal(Number.isNaN(resolveRetentionDays("custom", "")), true);
    assert.equal(Number.isNaN(resolveRetentionDays("custom", "   ")), true);

    const rows = Array.from({ length: 100 }, (_, idx) => ({ id: idx + 1 }));
    const page1 = paginateAuditEntries(rows, 1, 25);
    assert.equal(page1.items.length, 25);
    assert.equal(page1.startIndex, 1);
    assert.equal(page1.endIndex, 25);
    assert.equal(page1.totalPages, 4);
    assert.equal(page1.mayBeTruncated, true);

    const page4 = paginateAuditEntries(rows, 4, 25);
    assert.equal(page4.items[0].id, 76);
    assert.equal(page4.endIndex, 100);
  });
});
