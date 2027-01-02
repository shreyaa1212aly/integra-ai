import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  buildComplianceReport,
  createComplianceReportExport,
  escapeMarkdownInline,
  formatComplianceExportError,
  GENERIC_COMPLIANCE_EXPORT_ERROR,
  MAX_HOLD_SNAPSHOT_ROWS,
  redactComplianceData,
  redactComplianceText,
} from "../compliance-report";
import { exportComplianceReportSchema } from "../../schemas";
import { getDefaultRetentionPolicy } from "../policy-logic";

const NOW = new Date("2026-12-29T18:00:00.000Z");

describe("compliance report export (#334)", () => {
  it("scopes all report data strictly to userId and fails closed on missing or mismatched userId", () => {
    const policy = {
      ...getDefaultRetentionPolicy("user-1"),
      transcriptRetentionDays: 30,
      recordingRetentionDays: 90,
      autoDeleteEnabled: true,
      requireExportBeforeDelete: true,
      updatedAt: NOW,
    };

    const report = buildComplianceReport({
      userId: "user-1",
      policy,
      now: NOW,
      meetings: [
        {
          id: "mtg-u1-held",
          userId: "user-1",
          name: "User 1 Legal Hold Call",
          status: "completed",
          legalHold: true,
          legalHoldReason: "Pending contract review",
          createdAt: new Date("2026-12-01T10:00:00.000Z"),
        },
        {
          id: "mtg-u2-held",
          userId: "user-2",
          name: "CONFIDENTIAL OTHER USER CALL",
          status: "completed",
          legalHold: true,
          legalHoldReason: "Other user litigation",
          createdAt: new Date("2026-12-02T10:00:00.000Z"),
        },
        {
          id: "mtg-missing-owner",
          userId: undefined as unknown as string,
          name: "ORPHANED CALL",
          status: "completed",
          legalHold: true,
          legalHoldReason: "Must never leak",
          createdAt: new Date("2026-12-02T10:00:00.000Z"),
        },
      ],
      deletionStatusCounts: [
        { userId: "user-1", status: "pending", count: 1 },
        { userId: "user-2", status: "completed", count: 99 },
        { userId: undefined as unknown as string, status: "failed", count: 50 },
      ],
      exportStatusCounts: [
        { userId: "user-1", status: "completed", count: 2 },
        { userId: "user-2", status: "failed", count: 10 },
      ],
      auditEventsTotal: 1,
      auditLogs: [
        {
          id: "aud-u1",
          userId: "user-1",
          targetMeetingId: "mtg-u1-held",
          targetMeetingName: "User 1 Legal Hold Call",
          action: "legal_hold_enabled",
          status: "success",
          details: {
            legalHold: true,
            legalHoldReason: "Pending contract review",
          },
          createdAt: NOW,
        },
        {
          id: "aud-u2",
          userId: "user-2",
          targetMeetingId: "mtg-u2-held",
          targetMeetingName: "CONFIDENTIAL OTHER USER CALL",
          action: "legal_hold_enabled",
          status: "success",
          details: {
            legalHold: true,
            legalHoldReason: "Other user litigation",
          },
          createdAt: NOW,
        },
        {
          id: "aud-null-owner",
          userId: null as unknown as string,
          targetMeetingId: "mtg-orphan",
          targetMeetingName: "NULL OWNER AUDIT",
          action: "legal_hold_enabled",
          status: "success",
          details: {
            legalHold: true,
            legalHoldReason: "Secret null-owner snapshot",
          },
          createdAt: NOW,
        },
      ],
    });

    const serialized = JSON.stringify(report);
    assert.equal(report.scopeUserId, "user-1");
    assert.equal(report.counts.heldMeetings, 1);
    assert.equal(report.counts.deletions.total, 1);
    assert.equal(report.counts.exports.total, 2);
    assert.equal(report.counts.auditEventsTotal, 1);
    assert.equal(report.counts.holdReasonSnapshots, 1);
    assert.ok(!serialized.includes("user-2"));
    assert.ok(!serialized.includes("CONFIDENTIAL OTHER USER CALL"));
    assert.ok(!serialized.includes("ORPHANED CALL"));
    assert.ok(!serialized.includes("NULL OWNER AUDIT"));
    assert.ok(!serialized.includes("Other user litigation"));
  });

  it("handles an empty user report with zero holds, deletions, exports, and audits", () => {
    const exported = createComplianceReportExport(
      {
        userId: "user-empty",
        policy: getDefaultRetentionPolicy("user-empty"),
        meetings: [],
        deletionStatusCounts: [],
        exportStatusCounts: [],
        auditEventsTotal: 0,
        auditLogs: [],
        holdSnapshotAudits: [],
        now: NOW,
      },
      "json"
    );

    assert.equal(exported.report.counts.heldMeetings, 0);
    assert.equal(exported.report.counts.deletions.total, 0);
    assert.equal(exported.report.counts.exports.total, 0);
    assert.equal(exported.report.counts.auditEventsTotal, 0);
    assert.deepEqual(exported.report.heldMeetings, []);
    assert.deepEqual(exported.report.holdReasonSnapshots, []);
    assert.deepEqual(exported.report.recentAuditEvents, []);
    assert.match(exported.report.verification.reportHash, /^sha256:[a-f0-9]{64}$/);
    assert.equal(exported.filename, "compliance-report-2026-12-29.json");
  });

  it("includes held meetings, SQL-aggregated counts, true auditEventsTotal, and older hold snapshots beyond auditLimit", () => {
    const report = buildComplianceReport({
      userId: "user-1",
      policy: getDefaultRetentionPolicy("user-1"),
      now: NOW,
      auditLimit: 2,
      auditEventsTotal: 420,
      meetings: [
        {
          id: "mtg-held-1",
          userId: "user-1",
          name: "Board Compliance Sync",
          status: "completed",
          legalHold: true,
          legalHoldReason: "SEC inquiry 2026-Q4",
          createdAt: new Date("2026-11-15T00:00:00.000Z"),
        },
      ],
      deletionStatusCounts: [
        { userId: "user-1", status: "pending", count: 1 },
        { userId: "user-1", status: "in_progress", count: 2 },
        { userId: "user-1", status: "completed", count: 5 },
        { userId: "user-1", status: "partial_failure", count: 1 },
        { userId: "user-1", status: "failed", count: 1 },
        { userId: "user-1", status: "cancelled", count: 3 },
      ],
      exportStatusCounts: [
        { userId: "user-1", status: "pending", count: 1 },
        { userId: "user-1", status: "processing", count: 2 },
        { userId: "user-1", status: "completed", count: 4 },
        { userId: "user-1", status: "failed", count: 1 },
        { userId: "user-1", status: "cancelled", count: 1 },
      ],
      auditLogs: [
        {
          id: "aud-recent-1",
          userId: "user-1",
          targetMeetingId: "mtg-held-1",
          targetMeetingName: "Board Compliance Sync",
          action: "export_completed",
          status: "success",
          details: { format: "json" },
          createdAt: new Date("2026-12-29T17:00:00.000Z"),
        },
        {
          id: "aud-recent-2",
          userId: "user-1",
          targetMeetingId: "mtg-held-1",
          targetMeetingName: "Board Compliance Sync",
          action: "export_requested",
          status: "pending",
          details: {},
          createdAt: new Date("2026-12-29T16:00:00.000Z"),
        },
      ],
      holdSnapshotAudits: [
        {
          id: "aud-old-release",
          userId: "user-1",
          targetMeetingId: "mtg-released",
          targetMeetingName: "Released Historical Call",
          action: "legal_hold_released",
          status: "success",
          details: {
            legalHold: false,
            legalHoldReason: "Original tax audit snapshot",
            releaseReason: "Tax audit closed",
          },
          createdAt: new Date("2026-11-20T00:00:00.000Z"),
        },
        {
          id: "aud-old-enable",
          userId: "user-1",
          targetMeetingId: "mtg-held-1",
          targetMeetingName: "Board Compliance Sync",
          action: "legal_hold_enabled",
          status: "success",
          details: {
            legalHold: true,
            legalHoldReason: "Older SEC preservation order",
          },
          createdAt: new Date("2026-11-15T00:00:00.000Z"),
        },
      ],
    });

    assert.equal(report.counts.auditEventsIncluded, 2);
    assert.equal(report.counts.auditEventsTotal, 420);
    assert.equal(report.heldMeetings.length, 1);
    assert.deepEqual(report.heldMeetings[0].snapshottedReasons, [
      "SEC inquiry 2026-Q4",
      "Older SEC preservation order",
    ]);

    assert.equal(report.holdReasonSnapshots.length, 2);
    assert.equal(
      report.holdReasonSnapshots[0].snapshottedReason,
      "Original tax audit snapshot"
    );
    assert.equal(report.holdReasonSnapshots[0].releaseReason, "Tax audit closed");

    assert.deepEqual(report.counts.deletions, {
      total: 13,
      pending: 1,
      inProgress: 2,
      completed: 5,
      partialFailure: 1,
      failed: 1,
      cancelled: 3,
    });
    assert.deepEqual(report.counts.exports, {
      total: 9,
      pending: 1,
      processing: 2,
      completed: 4,
      failed: 1,
      cancelled: 1,
    });
  });

  it("caps snapshots newest first after filtering by owner and hold action", () => {
    const holds = Array.from({ length: MAX_HOLD_SNAPSHOT_ROWS + 1 }, (_, i) => ({
      id: `hold-${i}`,
      userId: "user-1",
      action: "legal_hold_enabled",
      status: "success",
      createdAt: new Date(NOW.getTime() + i),
    }));
    const newest = holds[MAX_HOLD_SNAPSHOT_ROWS];
    const report = buildComplianceReport({
      userId: "user-1",
      policy: getDefaultRetentionPolicy("user-1"),
      now: NOW,
      meetings: [],
      deletionStatusCounts: [],
      exportStatusCounts: [],
      auditLogs: [],
      holdSnapshotAudits: [
        { ...newest, id: "foreign", userId: "user-2" },
        { ...newest, id: "unrelated", action: "export_completed" },
        ...holds,
      ],
    });

    assert.equal(report.holdReasonSnapshots.length, MAX_HOLD_SNAPSHOT_ROWS);
    assert.equal(report.holdReasonSnapshots[0].auditEventId, newest.id);
    assert.equal(report.holdReasonSnapshots.at(-1)?.auditEventId, "hold-1");
    assert.equal(report.counts.holdReasonSnapshots, holds.length);
    assert.equal(report.counts.holdReasonSnapshotsTruncated, true);
  });

  it("uses the filtered SQL total to distinguish a full page from a truncated one", () => {
    const input = {
      userId: "user-1",
      policy: getDefaultRetentionPolicy("user-1"),
      now: NOW,
      meetings: [],
      deletionStatusCounts: [],
      exportStatusCounts: [],
      auditLogs: [],
      auditEventsTotal: MAX_HOLD_SNAPSHOT_ROWS + 100,
      holdSnapshotAudits: Array.from({ length: MAX_HOLD_SNAPSHOT_ROWS }, (_, i) => ({
        id: `hold-${i}`,
        userId: "user-1",
        action: "legal_hold_released",
        status: "success",
        createdAt: NOW,
      })),
    };
    const exact = createComplianceReportExport(
      { ...input, holdReasonSnapshotsTotal: MAX_HOLD_SNAPSHOT_ROWS },
      "markdown"
    );
    assert.equal(exact.report.counts.holdReasonSnapshotsTruncated, false);
    assert.doesNotMatch(exact.content, /Older snapshots were omitted/);

    const total = MAX_HOLD_SNAPSHOT_ROWS + 7;
    const truncated = createComplianceReportExport(
      { ...input, holdReasonSnapshotsTotal: total },
      "markdown"
    );
    const { counts } = truncated.report;
    assert.equal(counts.holdReasonSnapshots, total);
    assert.equal(counts.holdReasonSnapshotsIncluded, MAX_HOLD_SNAPSHOT_ROWS);
    assert.equal(counts.holdReasonSnapshotsTruncated, true);
    assert.equal(counts.auditEventsTotal, input.auditEventsTotal);
    assert.equal(counts.heldMeetings, 0);
    assert.ok(truncated.content.includes(`${MAX_HOLD_SNAPSHOT_ROWS} most recent of ${total}`));
  });

  it("includes verification hashes without mutating source audit rows", () => {
    const sourceAudit = {
      id: "aud-1",
      userId: "user-1",
      targetMeetingId: "mtg-1",
      targetMeetingName: "Audit Check",
      action: "deletion_completed",
      status: "success",
      details: {
        verificationHash: "sha256:abcdef0123456789abcdef0123456789",
        nested: { token: "raw-secret-token" },
      },
      createdAt: NOW,
    };
    const sourceAudit2 = {
      id: "aud-2",
      userId: "user-1",
      targetMeetingId: "mtg-1",
      targetMeetingName: "Audit Check",
      action: "export_completed",
      status: "success",
      details: { format: "json" },
      createdAt: new Date("2026-12-28T00:00:00.000Z"),
    };

    const snapshotBefore = JSON.stringify([sourceAudit, sourceAudit2]);
    const report = buildComplianceReport({
      userId: "user-1",
      policy: getDefaultRetentionPolicy("user-1"),
      meetings: [],
      deletionStatusCounts: [],
      exportStatusCounts: [],
      auditLogs: [sourceAudit, sourceAudit2],
      now: NOW,
    });
    const snapshotAfter = JSON.stringify([sourceAudit, sourceAudit2]);

    assert.equal(snapshotAfter, snapshotBefore);
    assert.equal(report.recentAuditEvents.length, 2);
    assert.equal(report.recentAuditEvents[0].hashSource, "recorded");
    assert.equal(
      report.recentAuditEvents[0].verificationHash,
      "sha256:abcdef0123456789abcdef0123456789"
    );
    assert.equal(report.recentAuditEvents[1].hashSource, "computed");
    assert.match(
      report.recentAuditEvents[1].verificationHash,
      /^sha256:[a-f0-9]{64}$/
    );
    assert.equal(report.verification.auditEventHashes.length, 2);
  });

  it("redacts sensitive URLs, tokens, and escapes newlines/control characters in Markdown", () => {
    const rawAuditDetails = {
      transcriptUrl: "https://stream.example.com/t/123.jsonl?token=secret-jwt-123",
      errorMessage:
        "Fetch failed for https://cdn.stream.io/video.mp4?sig=topsecret&token=abc with Authorization: Bearer super-secret-bearer-xyz",
      nested: {
        recordingSignedUrl: "https://signed.example.com/rec.mp4?token=leak1",
        authToken: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.signaturepart",
        deep: [
          {
            webhookSecret: "whsec_verysecretvalue12345",
            note: "Retried callback wss://socket.example.com/live?api_key=key999",
          },
          "sk_live_verysecretstripekey99",
        ],
      },
      safeCount: 3,
    };

    const markdownExport = createComplianceReportExport(
      {
        userId: "user-1",
        policy: getDefaultRetentionPolicy("user-1"),
        now: NOW,
        meetings: [
          {
            id: "mtg-secret",
            userId: "user-1",
            name: "Call\n## Injected Heading\u0007 https://internal.example.com/room?token=badtok",
            status: "completed",
            legalHold: true,
            legalHoldReason:
              "Preserve evidence\r\n- injected bullet\u001b[31m from https://vault.example.com/doc?secret=shhh Bearer mysecrettok123",
            createdAt: NOW,
          },
        ],
        deletionStatusCounts: [],
        exportStatusCounts: [],
        auditLogs: [
          {
            id: "aud-leak",
            userId: "user-1",
            targetMeetingId: "mtg-secret",
            targetMeetingName: "Call\n## Injected Heading",
            action: "legal_hold_enabled",
            status: "success",
            details: {
              legalHold: true,
              legalHoldReason:
                "Preserve https://vault.example.com/doc?token=snapsecret",
              ...rawAuditDetails,
            },
            createdAt: NOW,
          },
        ],
      },
      "markdown"
    );

    const jsonOutput = JSON.stringify(markdownExport.report);
    const mdOutput = markdownExport.content;

    for (const output of [jsonOutput, mdOutput]) {
      assert.ok(!output.includes("https://"));
      assert.ok(!output.includes("wss://"));
      assert.ok(!output.includes("secret-jwt-123"));
      assert.ok(!output.includes("topsecret"));
      assert.ok(!output.includes("super-secret-bearer-xyz"));
      assert.ok(!output.includes("leak1"));
      assert.ok(!output.includes("eyJhbGciOi"));
      assert.ok(!output.includes("whsec_verysecretvalue12345"));
      assert.ok(!output.includes("sk_live_verysecretstripekey99"));
      assert.ok(!output.includes("badtok"));
      assert.ok(!output.includes("snapsecret"));
      assert.ok(!output.includes("mysecrettok123"));
    }

    assert.ok(!mdOutput.includes("\n## Injected Heading"));
    assert.ok(!mdOutput.includes("\n- injected bullet"));
    assert.ok(!mdOutput.includes("\u0007"));
    assert.ok(!mdOutput.includes("\u001b"));
    assert.equal(
      escapeMarkdownInline("Line1\r\n## Title\u0000|col"),
      "Line1 \\#\\# Title \\|col"
    );

    const redactedObj = redactComplianceData(rawAuditDetails) as Record<
      string,
      unknown
    >;
    assert.equal(redactedObj.transcriptUrl, "[REDACTED]");
    assert.equal(redactedObj.safeCount, 3);
    assert.equal(
      redactComplianceText("Bearer tok123 and sk-abcdefghijklm"),
      "Bearer [REDACTED_TOKEN] and [REDACTED_TOKEN]"
    );
  });

  it("rejects invalid compliance export formats and out-of-range audit limits", () => {
    assert.throws(() =>
      exportComplianceReportSchema.parse({ format: "pdf" })
    );
    assert.throws(() =>
      exportComplianceReportSchema.parse({ format: "json", auditLimit: 0 })
    );
    assert.throws(() =>
      exportComplianceReportSchema.parse({ format: "json", auditLimit: 251 })
    );
    assert.deepEqual(exportComplianceReportSchema.parse({}), {
      format: "json",
      auditLimit: 100,
    });
  });

  it("returns generic error messages for unexpected internal errors and redacts recognized client errors", () => {
    const internalDbError = new Error(
      'relation "secret_table" fails on https://db.internal/cluster?token=supersecret'
    );
    assert.equal(
      formatComplianceExportError(internalDbError),
      GENERIC_COMPLIANCE_EXPORT_ERROR
    );

    const internalTrpcError = Object.assign(new Error("Internal trace token=abc"), {
      name: "TRPCClientError",
      data: { code: "INTERNAL_SERVER_ERROR" },
    });
    assert.equal(
      formatComplianceExportError(internalTrpcError),
      GENERIC_COMPLIANCE_EXPORT_ERROR
    );

    const safeValidationError = Object.assign(
      new Error("Invalid audit limit near https://example.com?token=secret"),
      {
        name: "TRPCClientError",
        data: { code: "BAD_REQUEST" },
      }
    );
    const formattedClient = formatComplianceExportError(safeValidationError);
    assert.ok(!formattedClient.includes("secret"));
    assert.ok(formattedClient.includes("Invalid audit limit"));
    assert.equal(
      formatComplianceExportError("non-error"),
      GENERIC_COMPLIANCE_EXPORT_ERROR
    );
  });
});
