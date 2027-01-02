import { createHash } from "node:crypto";

import type {
  RetentionPolicyConfig,
} from "../types";
import {
  type ComplianceReportFormat,
  formatComplianceExportError,
  GENERIC_COMPLIANCE_EXPORT_ERROR,
  redactComplianceText,
} from "../utils/compliance-redaction";

export type { ComplianceReportFormat };
export const MAX_HOLD_SNAPSHOT_ROWS = 500;
export {
  formatComplianceExportError,
  GENERIC_COMPLIANCE_EXPORT_ERROR,
  redactComplianceText,
};

const SENSITIVE_KEY_PATTERN =
  /^(?:.*_)?(?:url|uri|token|secret|password|passwd|authorization|auth_header|credential|credentials|api_key|apikey|cookie|cookies|private_key|signature|sig)$|(?:Url|Uri|Token|Secret|Password|Passwd|Authorization|Credential|Credentials|ApiKey|Cookie|Cookies|PrivateKey|Signature)$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively redact URLs, tokens, and sensitive key values across nested
 * audit details and report metadata without mutating the source objects.
 */
export function redactComplianceData(
  value: unknown,
  keyHint?: string,
  seen: WeakSet<object> = new WeakSet()
): unknown {
  if (value === null || value === undefined) {
    return value ?? null;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (typeof value === "string") {
    if (keyHint && SENSITIVE_KEY_PATTERN.test(keyHint)) {
      return "[REDACTED]";
    }
    return redactComplianceText(value);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    if (keyHint && SENSITIVE_KEY_PATTERN.test(keyHint)) {
      return "[REDACTED]";
    }
    return value;
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return "[CIRCULAR]";
    }
    seen.add(value);
    const result = value.map((item) => redactComplianceData(item, keyHint, seen));
    seen.delete(value);
    return result;
  }

  if (isPlainObject(value)) {
    if (seen.has(value)) {
      return "[CIRCULAR]";
    }
    seen.add(value);
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        if (entry === null || entry === undefined) {
          output[key] = null;
        } else if (Array.isArray(entry) || isPlainObject(entry)) {
          output[key] = redactComplianceData(entry, key, seen);
        } else {
          output[key] = "[REDACTED]";
        }
      } else {
        output[key] = redactComplianceData(entry, key, seen);
      }
    }
    seen.delete(value);
    return output;
  }

  return String(value);
}

function toIsoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function computeSha256Hash(value: unknown): string {
  return (
    "sha256:" +
    createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex")
  );
}

export interface ComplianceMeetingInput {
  id: string;
  userId: string;
  name: string;
  status: string;
  legalHold: boolean;
  legalHoldReason: string | null;
  transcriptPurgedAt?: Date | string | null;
  recordingPurgedAt?: Date | string | null;
  redactedAt?: Date | string | null;
  endedAt?: Date | string | null;
  createdAt: Date | string;
}

export interface ComplianceStatusCountInput {
  userId: string;
  status: string;
  count: number;
}

export interface ComplianceAuditLogInput {
  id: string;
  userId: string;
  actorId?: string | null;
  meetingId?: string | null;
  targetMeetingId?: string | null;
  targetMeetingName?: string | null;
  deletionRequestId?: string | null;
  exportRequestId?: string | null;
  action: string;
  status: string;
  details?: Record<string, unknown> | null;
  createdAt: Date | string;
}

export interface ComplianceReportInput {
  userId: string;
  policy: RetentionPolicyConfig;
  meetings: readonly ComplianceMeetingInput[];
  deletionStatusCounts: readonly ComplianceStatusCountInput[];
  exportStatusCounts: readonly ComplianceStatusCountInput[];
  auditEventsTotal?: number;
  auditLogs: readonly ComplianceAuditLogInput[];
  holdSnapshotAudits?: readonly ComplianceAuditLogInput[];
  holdReasonSnapshotsTotal?: number;
  now?: Date;
  auditLimit?: number;
}

export interface ComplianceHeldMeetingItem {
  meetingId: string;
  meetingName: string;
  status: string;
  legalHoldReason: string | null;
  snapshottedReasons: string[];
  assetsState: {
    redactedAt: string | null;
    transcriptPurgedAt: string | null;
    recordingPurgedAt: string | null;
  };
  createdAt: string;
  endedAt: string | null;
}

export interface ComplianceHoldSnapshotItem {
  auditEventId: string;
  meetingId: string | null;
  meetingName: string | null;
  action: string;
  legalHold: boolean | null;
  snapshottedReason: string | null;
  releaseReason: string | null;
  recordedAt: string;
}

export interface ComplianceAuditEventItem {
  id: string;
  action: string;
  status: string;
  targetMeetingId: string | null;
  targetMeetingName: string | null;
  deletionRequestId: string | null;
  exportRequestId: string | null;
  createdAt: string;
  details: Record<string, unknown> | null;
  verificationHash: string;
  hashSource: "recorded" | "computed";
}

export interface ComplianceReportPayload {
  schemaVersion: "1.0";
  generatedAt: string;
  scopeUserId: string;
  policy: {
    transcriptRetentionDays: number | null;
    recordingRetentionDays: number | null;
    autoDeleteEnabled: boolean;
    deletionMode: RetentionPolicyConfig["deletionMode"];
    requireExportBeforeDelete: boolean;
    updatedAt: string | null;
  };
  counts: {
    heldMeetings: number;
    deletions: {
      total: number;
      pending: number;
      inProgress: number;
      completed: number;
      partialFailure: number;
      failed: number;
      cancelled: number;
    };
    exports: {
      total: number;
      pending: number;
      processing: number;
      completed: number;
      failed: number;
      cancelled: number;
    };
    auditEventsTotal: number;
    auditEventsIncluded: number;
    holdReasonSnapshots: number;
    holdReasonSnapshotsIncluded: number;
    holdReasonSnapshotsTruncated: boolean;
  };
  heldMeetings: ComplianceHeldMeetingItem[];
  holdReasonSnapshots: ComplianceHoldSnapshotItem[];
  recentAuditEvents: ComplianceAuditEventItem[];
  verification: {
    algorithm: "sha256";
    reportHash: string;
    auditEventHashes: Array<{
      auditEventId: string;
      verificationHash: string;
    }>;
  };
}

function isOwnedByUser(
  rowUserId: string | null | undefined,
  scopeUserId: string
): boolean {
  return Boolean(rowUserId && scopeUserId && rowUserId === scopeUserId);
}

/**
 * Strip/escape ASCII control characters, newlines, and Markdown inline
 * delimiters so untrusted meeting names or hold reasons cannot inject
 * headings, lists, or table cells into generated Markdown.
 */
export function escapeMarkdownInline(value: string): string {
  return value
    .replace(/[\r\n\u0000-\u001F\u007F]+/g, " ")
    .replace(/([\\`*_{}[\]()#+\-!|<>])/g, "\\$1")
    .trim();
}

function extractRecordedVerificationHash(
  details: Record<string, unknown> | null | undefined
): string | null {
  if (!details) return null;
  const candidate =
    typeof details.verificationHash === "string"
      ? details.verificationHash
      : typeof details.hash === "string"
        ? details.hash
        : null;
  if (!candidate) return null;
  const trimmed = candidate.trim();
  if (/^(?:sha256:)?[a-f0-9]{16,128}$/i.test(trimmed)) {
    return trimmed.startsWith("sha256:") ? trimmed : `sha256:${trimmed}`;
  }
  return null;
}

/**
 * Assemble a user-scoped legal-hold and retention compliance report with
 * deep redaction of URLs, tokens, and sensitive fields across all sections,
 * including immutable audit details and verification hashes.
 */
export function buildComplianceReport(
  input: ComplianceReportInput
): ComplianceReportPayload {
  const now = input.now ?? new Date();
  const auditLimit = Math.max(1, Math.min(250, Math.trunc(input.auditLimit ?? 100)));

  const scopedMeetings = input.meetings.filter((m) =>
    isOwnedByUser(m.userId, input.userId)
  );
  const scopedDeletionCounts = input.deletionStatusCounts.filter((d) =>
    isOwnedByUser(d.userId, input.userId)
  );
  const scopedExportCounts = input.exportStatusCounts.filter((e) =>
    isOwnedByUser(e.userId, input.userId)
  );
  const scopedAudits = input.auditLogs.filter((a) =>
    isOwnedByUser(a.userId, input.userId)
  );
  const scopedHoldSnapshotAudits = (
    input.holdSnapshotAudits ?? input.auditLogs
  ).filter(
    (audit) =>
      isOwnedByUser(audit.userId, input.userId) &&
      (audit.action.startsWith("legal_hold") ||
        (audit.details &&
          ("legalHoldReason" in audit.details || "legalHold" in audit.details)))
  );

  const sortAuditsDesc = (audits: readonly ComplianceAuditLogInput[]) =>
    [...audits].sort((a, b) => {
      const aTime = new Date(a.createdAt).getTime();
      const bTime = new Date(b.createdAt).getTime();
      return bTime - aTime;
    });

  const sortedAudits = sortAuditsDesc(scopedAudits);
  const sortedHoldAudits = sortAuditsDesc(scopedHoldSnapshotAudits);

  const holdSnapshots: ComplianceHoldSnapshotItem[] = [];
  const snapshotsByMeeting = new Map<string, string[]>();

  for (const audit of sortedHoldAudits.slice(0, MAX_HOLD_SNAPSHOT_ROWS)) {
    const redactedDetails = isPlainObject(audit.details)
      ? (redactComplianceData(audit.details) as Record<string, unknown>)
      : null;

    const snapshottedReason =
      redactedDetails && typeof redactedDetails.legalHoldReason === "string"
        ? redactedDetails.legalHoldReason
        : null;
    const releaseReason =
      redactedDetails && typeof redactedDetails.releaseReason === "string"
        ? redactedDetails.releaseReason
        : null;
    const legalHoldFlag =
      redactedDetails && typeof redactedDetails.legalHold === "boolean"
        ? redactedDetails.legalHold
        : null;

    const targetId = audit.targetMeetingId ?? audit.meetingId ?? null;
    if (targetId && snapshottedReason) {
      const existing = snapshotsByMeeting.get(targetId) ?? [];
      if (!existing.includes(snapshottedReason)) {
        existing.push(snapshottedReason);
        snapshotsByMeeting.set(targetId, existing);
      }
    }

    holdSnapshots.push({
      auditEventId: audit.id,
      meetingId: targetId,
      meetingName: audit.targetMeetingName
        ? redactComplianceText(audit.targetMeetingName)
        : null,
      action: redactComplianceText(audit.action),
      legalHold: legalHoldFlag,
      snapshottedReason,
      releaseReason,
      recordedAt: toIsoString(audit.createdAt) ?? now.toISOString(),
    });
  }

  const heldMeetings: ComplianceHeldMeetingItem[] = scopedMeetings
    .filter((meeting) => meeting.legalHold)
    .sort((a, b) =>
      (toIsoString(b.createdAt) ?? "").localeCompare(toIsoString(a.createdAt) ?? "")
    )
    .map((meeting) => {
      const currentReason = meeting.legalHoldReason
        ? redactComplianceText(meeting.legalHoldReason)
        : null;
      const recordedReasons = snapshotsByMeeting.get(meeting.id) ?? [];
      const combinedReasons = [...recordedReasons];
      if (currentReason && !combinedReasons.includes(currentReason)) {
        combinedReasons.unshift(currentReason);
      }

      return {
        meetingId: meeting.id,
        meetingName: redactComplianceText(meeting.name),
        status: redactComplianceText(meeting.status),
        legalHoldReason: currentReason,
        snapshottedReasons: combinedReasons,
        assetsState: {
          redactedAt: toIsoString(meeting.redactedAt),
          transcriptPurgedAt: toIsoString(meeting.transcriptPurgedAt),
          recordingPurgedAt: toIsoString(meeting.recordingPurgedAt),
        },
        createdAt: toIsoString(meeting.createdAt) ?? now.toISOString(),
        endedAt: toIsoString(meeting.endedAt),
      };
    });

  const deletions = {
    total: 0,
    pending: 0,
    inProgress: 0,
    completed: 0,
    partialFailure: 0,
    failed: 0,
    cancelled: 0,
  };
  for (const group of scopedDeletionCounts) {
    const n = Math.max(0, Math.trunc(group.count));
    deletions.total += n;
    switch (group.status) {
      case "pending":
        deletions.pending += n;
        break;
      case "in_progress":
        deletions.inProgress += n;
        break;
      case "completed":
        deletions.completed += n;
        break;
      case "partial_failure":
        deletions.partialFailure += n;
        break;
      case "failed":
        deletions.failed += n;
        break;
      case "cancelled":
        deletions.cancelled += n;
        break;
    }
  }

  const exportsSummary = {
    total: 0,
    pending: 0,
    processing: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  };
  for (const group of scopedExportCounts) {
    const n = Math.max(0, Math.trunc(group.count));
    exportsSummary.total += n;
    switch (group.status) {
      case "pending":
        exportsSummary.pending += n;
        break;
      case "processing":
        exportsSummary.processing += n;
        break;
      case "completed":
        exportsSummary.completed += n;
        break;
      case "failed":
        exportsSummary.failed += n;
        break;
      case "cancelled":
        exportsSummary.cancelled += n;
        break;
    }
  }

  const recentAuditEvents: ComplianceAuditEventItem[] = sortedAudits
    .slice(0, auditLimit)
    .map((audit) => {
      const redactedDetails = isPlainObject(audit.details)
        ? (redactComplianceData(audit.details) as Record<string, unknown>)
        : null;
      const recordedHash = extractRecordedVerificationHash(audit.details);
      const createdAt = toIsoString(audit.createdAt) ?? now.toISOString();
      const targetMeetingName = audit.targetMeetingName
        ? redactComplianceText(audit.targetMeetingName)
        : null;
      const action = redactComplianceText(audit.action);
      const status = redactComplianceText(audit.status);

      const verificationHash =
        recordedHash ??
        computeSha256Hash({
          id: audit.id,
          action,
          status,
          targetMeetingId: audit.targetMeetingId ?? null,
          targetMeetingName,
          deletionRequestId: audit.deletionRequestId ?? null,
          exportRequestId: audit.exportRequestId ?? null,
          createdAt,
          details: redactedDetails,
        });

      return {
        id: audit.id,
        action,
        status,
        targetMeetingId: audit.targetMeetingId ?? null,
        targetMeetingName,
        deletionRequestId: audit.deletionRequestId ?? null,
        exportRequestId: audit.exportRequestId ?? null,
        createdAt,
        details: redactedDetails,
        verificationHash,
        hashSource: recordedHash ? "recorded" : "computed",
      };
    });

  const policySummary: ComplianceReportPayload["policy"] = {
    transcriptRetentionDays: input.policy.transcriptRetentionDays,
    recordingRetentionDays: input.policy.recordingRetentionDays,
    autoDeleteEnabled: input.policy.autoDeleteEnabled,
    deletionMode: input.policy.deletionMode,
    requireExportBeforeDelete: input.policy.requireExportBeforeDelete,
    updatedAt: toIsoString(input.policy.updatedAt),
  };

  const auditEventsTotal = Math.max(
    recentAuditEvents.length,
    input.auditEventsTotal ?? sortedAudits.length
  );

  const holdReasonSnapshotsTotal = Math.max(
    sortedHoldAudits.length,
    input.holdReasonSnapshotsTotal ?? 0
  );

  const countsSummary: ComplianceReportPayload["counts"] = {
    heldMeetings: heldMeetings.length,
    deletions,
    exports: exportsSummary,
    auditEventsTotal,
    auditEventsIncluded: recentAuditEvents.length,
    holdReasonSnapshots: holdReasonSnapshotsTotal,
    holdReasonSnapshotsIncluded: holdSnapshots.length,
    holdReasonSnapshotsTruncated: holdReasonSnapshotsTotal > holdSnapshots.length,
  };

  const reportHash = computeSha256Hash({
    schemaVersion: "1.0",
    scopeUserId: input.userId,
    policy: policySummary,
    counts: countsSummary,
    heldMeetings,
    holdReasonSnapshots: holdSnapshots,
    recentAuditEvents,
  });

  return {
    schemaVersion: "1.0",
    generatedAt: now.toISOString(),
    scopeUserId: input.userId,
    policy: policySummary,
    counts: countsSummary,
    heldMeetings,
    holdReasonSnapshots: holdSnapshots,
    recentAuditEvents,
    verification: {
      algorithm: "sha256",
      reportHash,
      auditEventHashes: recentAuditEvents.map((event) => ({
        auditEventId: event.id,
        verificationHash: event.verificationHash,
      })),
    },
  };
}

export function formatComplianceReportMarkdown(
  report: ComplianceReportPayload
): string {
  const lines: string[] = [
    "# Legal-Hold & Retention Compliance Report",
    "",
    `- **Generated At:** ${report.generatedAt}`,
    `- **Scope User ID:** ${report.scopeUserId}`,
    `- **Report Verification Hash (${report.verification.algorithm.toUpperCase()}):** \`${report.verification.reportHash}\``,
    "",
    "## Active Retention Policy",
    "",
    `- **Transcript Retention Days:** ${report.policy.transcriptRetentionDays ?? "Never"}`,
    `- **Recording Retention Days:** ${report.policy.recordingRetentionDays ?? "Never"}`,
    `- **Auto Delete Enabled:** ${report.policy.autoDeleteEnabled ? "Yes" : "No"}`,
    `- **Deletion Mode:** ${report.policy.deletionMode}`,
    `- **Require Export Before Delete:** ${report.policy.requireExportBeforeDelete ? "Yes" : "No"}`,
    `- **Policy Last Updated:** ${report.policy.updatedAt ?? "Default (not customized)"}`,
    "",
    "## Compliance Summary Counts",
    "",
    "| Metric | Count |",
    "| --- | ---: |",
    `| Meetings Under Legal Hold | ${report.counts.heldMeetings} |`,
    `| Deletion Requests (Total) | ${report.counts.deletions.total} |`,
    `| Deletions Pending | ${report.counts.deletions.pending} |`,
    `| Deletions In Progress | ${report.counts.deletions.inProgress} |`,
    `| Deletions Completed | ${report.counts.deletions.completed} |`,
    `| Deletions Partial Failure | ${report.counts.deletions.partialFailure} |`,
    `| Deletions Failed | ${report.counts.deletions.failed} |`,
    `| Deletions Cancelled | ${report.counts.deletions.cancelled} |`,
    `| Exports (Total) | ${report.counts.exports.total} |`,
    `| Exports Pending / Processing | ${report.counts.exports.pending + report.counts.exports.processing} |`,
    `| Exports Completed | ${report.counts.exports.completed} |`,
    `| Exports Failed | ${report.counts.exports.failed} |`,
    `| Audit Events Included | ${report.counts.auditEventsIncluded} of ${report.counts.auditEventsTotal} |`,
    "",
    "## Meetings Under Legal Hold",
    "",
  ];

  if (report.heldMeetings.length === 0) {
    lines.push("No meetings are currently under legal hold.", "");
  } else {
    for (const meeting of report.heldMeetings) {
      lines.push(
        `### ${escapeMarkdownInline(meeting.meetingName)} (\`${escapeMarkdownInline(meeting.meetingId)}\`)`,
        ""
      );
      lines.push(`- **Status:** ${escapeMarkdownInline(meeting.status)}`);
      lines.push(
        `- **Current Hold Reason:** ${meeting.legalHoldReason ? escapeMarkdownInline(meeting.legalHoldReason) : "None recorded"}`
      );
      if (meeting.snapshottedReasons.length > 0) {
        lines.push(
          `- **Snapshotted Hold Reasons:** ${meeting.snapshottedReasons.map(escapeMarkdownInline).join(" | ")}`
        );
      }
      lines.push(`- **Created At:** ${meeting.createdAt}`);
      if (meeting.endedAt) {
        lines.push(`- **Ended At:** ${meeting.endedAt}`);
      }
      lines.push("");
    }
  }

  lines.push("## Snapshotted Legal-Hold Reasons", "");
  if (report.counts.holdReasonSnapshotsTruncated) {
    lines.push(
      `Showing the ${report.counts.holdReasonSnapshotsIncluded} most recent of ${report.counts.holdReasonSnapshots} legal-hold snapshots. Older snapshots were omitted.`,
      ""
    );
  }
  if (report.holdReasonSnapshots.length === 0) {
    lines.push("No legal-hold snapshot events recorded.", "");
  } else {
    for (const snapshot of report.holdReasonSnapshots) {
      const target = escapeMarkdownInline(
        snapshot.meetingName ?? snapshot.meetingId ?? "Meeting"
      );
      const holdLabel =
        snapshot.legalHold === null
          ? ""
          : snapshot.legalHold
            ? " [HOLD ENABLED]"
            : " [HOLD RELEASED]";
      lines.push(
        `- **${snapshot.recordedAt}** — \`${escapeMarkdownInline(snapshot.action)}\`${holdLabel} for ${target}: ` +
          `holdReason=${snapshot.snapshottedReason ? escapeMarkdownInline(snapshot.snapshottedReason) : "None"}` +
          (snapshot.releaseReason
            ? `; releaseReason=${escapeMarkdownInline(snapshot.releaseReason)}`
            : "")
      );
    }
    lines.push("");
  }

  lines.push("## Recent Audit Events & Verification Hashes", "");
  if (report.recentAuditEvents.length === 0) {
    lines.push("No audit events recorded.", "");
  } else {
    for (const event of report.recentAuditEvents) {
      const target = escapeMarkdownInline(
        event.targetMeetingName ?? event.targetMeetingId ?? "N/A"
      );
      lines.push(
        `- **${event.createdAt}** — \`${escapeMarkdownInline(event.action)}\` (${escapeMarkdownInline(event.status)}) — Target: ${target} — Hash (${event.hashSource}): \`${event.verificationHash}\``
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function createComplianceReportExport(
  input: ComplianceReportInput,
  format: ComplianceReportFormat
): {
  report: ComplianceReportPayload;
  format: ComplianceReportFormat;
  content: string;
  filename: string;
  mimeType: string;
} {
  const report = buildComplianceReport(input);
  const dateStamp = report.generatedAt.slice(0, 10);
  const content =
    format === "markdown"
      ? formatComplianceReportMarkdown(report)
      : JSON.stringify(report, null, 2);

  return {
    report,
    format,
    content,
    filename: `compliance-report-${dateStamp}.${format === "markdown" ? "md" : "json"}`,
    mimeType:
      format === "markdown"
        ? "text/markdown;charset=utf-8"
        : "application/json;charset=utf-8",
  };
}
