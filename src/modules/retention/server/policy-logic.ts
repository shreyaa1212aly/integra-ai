import {
  DELETION_STEP_NAMES,
  type DeletionRequestStatus,
  type DeletionScope,
  type DeletionStepName,
  type DeletionStepStates,
  type MeetingExportPayload,
  type RetentionPolicyConfig,
} from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;

export const MAX_AUTO_RETRY_ATTEMPTS = 3;

export function getDefaultRetentionPolicy(userId: string): RetentionPolicyConfig {
  return {
    userId,
    transcriptRetentionDays: null,
    recordingRetentionDays: null,
    autoDeleteEnabled: false,
    deletionMode: "redact_assets",
    requireExportBeforeDelete: false,
  };
}

export function getApplicableStepsForScope(
  scope: DeletionScope
): DeletionStepName[] {
  switch (scope) {
    case "transcript":
      return ["stream_transcription", "database"];
    case "recording":
      return ["stream_recording", "database"];
    case "assets":
      return [
        "stream_transcription",
        "stream_recording",
        "stream_chat",
        "database",
      ];
    case "meeting":
      return [
        "stream_transcription",
        "stream_recording",
        "stream_chat",
        "stream_call",
        "database",
      ];
  }
}

export function createInitialStepStates(
  scope: DeletionScope
): DeletionStepStates {
  const applicable = new Set(getApplicableStepsForScope(scope));
  const states = {} as DeletionStepStates;

  for (const step of DELETION_STEP_NAMES) {
    states[step] = {
      status: applicable.has(step) ? "pending" : "skipped",
    };
  }

  return states;
}

export function computeRetentionCutoff(
  retentionDays: number,
  now: Date = new Date()
): Date {
  return new Date(now.getTime() - retentionDays * DAY_MS);
}

export function buildRetentionIdempotencyKey(
  userId: string,
  meetingId: string,
  scope: DeletionScope
): string {
  return `retention:${userId}:${meetingId}:${scope}`;
}

export interface RetentionCandidateMeeting {
  id: string;
  name: string;
  status: string;
  legalHold: boolean;
  endedAt: Date | null;
  createdAt: Date;
  transcriptUrl: string | null;
  recordingUrl: string | null;
  transcriptPurgedAt: Date | null;
  recordingPurgedAt: Date | null;
  redactedAt: Date | null;
}

export interface RetentionEvaluationResult {
  action:
    | "skip_legal_hold"
    | "skip_not_eligible"
    | "skip_no_expired_assets"
    | "purge";
  scope?: DeletionScope;
  expiredAssets: Array<"transcript" | "recording">;
}

/**
 * Determines whether a meeting is eligible for automatic retention purge
 * and which deletion scope should run. Pure and deterministic so sweeps
 * behave identically across manual dry-runs, Inngest cron runs, and tests.
 */
export function evaluateMeetingRetention(
  meeting: RetentionCandidateMeeting,
  policy: Pick<
    RetentionPolicyConfig,
    "transcriptRetentionDays" | "recordingRetentionDays" | "deletionMode"
  >,
  now: Date = new Date()
): RetentionEvaluationResult {
  if (meeting.legalHold) {
    return { action: "skip_legal_hold", expiredAssets: [] };
  }

  if (meeting.status !== "completed" && meeting.status !== "cancelled") {
    return { action: "skip_not_eligible", expiredAssets: [] };
  }

  const referenceDate = meeting.endedAt ?? meeting.createdAt;
  const expiredAssets: Array<"transcript" | "recording"> = [];

  const transcriptRetentionExpired =
    policy.transcriptRetentionDays !== null &&
    referenceDate.getTime() <=
      computeRetentionCutoff(policy.transcriptRetentionDays, now).getTime();

  const recordingRetentionExpired =
    policy.recordingRetentionDays !== null &&
    referenceDate.getTime() <=
      computeRetentionCutoff(policy.recordingRetentionDays, now).getTime();

  if (
    transcriptRetentionExpired &&
    !meeting.transcriptPurgedAt &&
    Boolean(meeting.transcriptUrl)
  ) {
    expiredAssets.push("transcript");
  }

  if (
    recordingRetentionExpired &&
    !meeting.recordingPurgedAt &&
    Boolean(meeting.recordingUrl)
  ) {
    expiredAssets.push("recording");
  }

  if (policy.deletionMode === "delete_meeting") {
    const configuredWindows = [
      policy.transcriptRetentionDays,
      policy.recordingRetentionDays,
    ].filter((days): days is number => days !== null);

    if (configuredWindows.length === 0) {
      return { action: "skip_no_expired_assets", expiredAssets: [] };
    }

    const maxWindowDays = Math.max(...configuredWindows);
    const allWindowsExpired =
      referenceDate.getTime() <=
      computeRetentionCutoff(maxWindowDays, now).getTime();

    if (allWindowsExpired) {
      return {
        action: "purge",
        scope: "meeting",
        expiredAssets,
      };
    }
  }

  if (expiredAssets.length === 0) {
    return { action: "skip_no_expired_assets", expiredAssets: [] };
  }

  if (
    expiredAssets.includes("transcript") &&
    expiredAssets.includes("recording")
  ) {
    return {
      action: "purge",
      scope: "assets",
      expiredAssets,
    };
  }

  return {
    action: "purge",
    scope: expiredAssets[0],
    expiredAssets,
  };
}

export function canCancelDeletionStatus(
  status: DeletionRequestStatus
): boolean {
  return (
    status === "pending" ||
    status === "partial_failure" ||
    status === "failed"
  );
}

export function canRetryDeletionStatus(status: DeletionRequestStatus): boolean {
  return status === "partial_failure" || status === "failed";
}

export function deriveDeletionStatus(
  stepStates: DeletionStepStates,
  scope: DeletionScope
): DeletionRequestStatus {
  const applicable = getApplicableStepsForScope(scope);
  const statuses = applicable.map((step) => stepStates[step].status);

  if (statuses.every((s) => s === "completed" || s === "skipped")) {
    return "completed";
  }

  const hasFailed = statuses.some((s) => s === "failed");
  const hasCompleted = statuses.some((s) => s === "completed");

  if (hasFailed && hasCompleted) {
    return "partial_failure";
  }

  if (hasFailed) {
    return "failed";
  }

  return "pending";
}

export function buildLegalHoldAuditDetails(params: {
  nextLegalHold: boolean;
  previousLegalHoldReason: string | null | undefined;
  nextLegalHoldReason: string | null | undefined;
  releaseReason?: string | null;
}) {
  const snapshotReason = params.nextLegalHold
    ? params.nextLegalHoldReason ?? null
    : params.previousLegalHoldReason ?? null;

  return {
    legalHold: params.nextLegalHold,
    hasReason: Boolean(snapshotReason),
    legalHoldReason: snapshotReason,
    ...(params.nextLegalHold
      ? {}
      : { releaseReason: params.releaseReason ?? null }),
  };
}

export function doDeletionScopesConflict(
  existingScope: DeletionScope,
  requestedScope: DeletionScope
): boolean {
  if (existingScope === requestedScope) return true;
  if (existingScope === "meeting" || requestedScope === "meeting") return true;
  if (
    existingScope === "assets" &&
    (requestedScope === "transcript" || requestedScope === "recording")
  ) {
    return true;
  }
  if (
    requestedScope === "assets" &&
    (existingScope === "transcript" || existingScope === "recording")
  ) {
    return true;
  }
  return false;
}

export function shouldSkipWebhookForRetention(
  meeting: {
    transcriptPurgedAt?: Date | null;
    recordingPurgedAt?: Date | null;
    redactedAt?: Date | null;
  } | null,
  activeOrCompletedScopes: DeletionScope[]
): {
  skipTranscript: boolean;
  skipRecording: boolean;
  reason?: string;
} {
  if (!meeting) {
    return {
      skipTranscript: true,
      skipRecording: true,
      reason: "meeting_not_found",
    };
  }

  const scopeSet = new Set(activeOrCompletedScopes);
  const skipTranscript =
    Boolean(meeting.transcriptPurgedAt) ||
    Boolean(meeting.redactedAt) ||
    scopeSet.has("transcript") ||
    scopeSet.has("assets") ||
    scopeSet.has("meeting");

  const skipRecording =
    Boolean(meeting.recordingPurgedAt) ||
    Boolean(meeting.redactedAt) ||
    scopeSet.has("recording") ||
    scopeSet.has("assets") ||
    scopeSet.has("meeting");

  return {
    skipTranscript,
    skipRecording,
    reason:
      skipTranscript || skipRecording ? "retention_or_deletion_active" : undefined,
  };
}

/**
 * Extracts a Stream session identifier from a transcription URL when the
 * listTranscriptions payload omits session_id.
 */
export function extractStreamSessionFromTranscriptionUrl(
  url: string
): string | null {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const transcriptionsIndex = segments.indexOf("transcriptions");
    if (transcriptionsIndex > 0) {
      return segments[transcriptionsIndex - 1] ?? null;
    }
    const sessionIndex = segments.indexOf("sessions");
    if (sessionIndex >= 0 && segments[sessionIndex + 1]) {
      return segments[sessionIndex + 1] ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

export function isStreamNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
    response?: { status?: unknown };
  };

  if (
    record.status === 404 ||
    record.statusCode === 404 ||
    record.response?.status === 404
  ) {
    return true;
  }

  // Stream API error code 16 corresponds to resource not found in some endpoints.
  if (record.code === 16 || record.code === 404) {
    return true;
  }

  if (typeof record.message === "string") {
    const msg = record.message.toLowerCase();
    return (
      msg.includes("not found") ||
      msg.includes("does not exist") ||
      msg.includes("status code 404")
    );
  }

  return false;
}

export function formatMeetingExportMarkdown(
  payload: MeetingExportPayload
): string {
  const lines: string[] = [
    `# Meeting Export: ${payload.meeting.name}`,
    "",
    `- **Meeting ID:** ${payload.meeting.id}`,
    `- **Status:** ${payload.meeting.status}`,
    `- **Created At:** ${payload.meeting.createdAt}`,
    `- **Exported At:** ${payload.exportedAt}`,
    `- **Legal Hold:** ${payload.meeting.legalHold ? "Enabled" : "Disabled"}`,
  ];

  if (payload.meeting.legalHoldReason) {
    lines.push(`- **Legal Hold Reason:** ${payload.meeting.legalHoldReason}`);
  }
  if (payload.meeting.scheduledAt) {
    lines.push(`- **Scheduled At:** ${payload.meeting.scheduledAt}`);
  }
  if (payload.meeting.startedAt) {
    lines.push(`- **Started At:** ${payload.meeting.startedAt}`);
  }
  if (payload.meeting.endedAt) {
    lines.push(`- **Ended At:** ${payload.meeting.endedAt}`);
  }
  if (payload.meeting.agenda) {
    lines.push("", "## Agenda", "", payload.meeting.agenda);
  }
  if (payload.recordingUrl) {
    lines.push("", "## Recording URL", "", payload.recordingUrl);
  }
  if (payload.summary) {
    lines.push("", "## Summary", "", payload.summary);
  }
  if (payload.decisions.length > 0) {
    lines.push("", "## Decisions & Questions", "");
    for (const item of payload.decisions) {
      const owner = item.ownerName ? ` (Owner: ${item.ownerName})` : "";
      lines.push(`- [${item.type} / ${item.status}] ${item.text}${owner}`);
    }
  }
  if (payload.tasks.length > 0) {
    lines.push("", "## Tasks", "");
    for (const task of payload.tasks) {
      lines.push(
        `- [${task.status} / ${task.priority}] ${task.title}${task.dueAt ? ` (Due: ${task.dueAt})` : ""}`
      );
    }
  }
  if (payload.transcript && payload.transcript.length > 0) {
    lines.push("", "## Transcript", "");
    for (const entry of payload.transcript) {
      const totalSeconds = Math.max(0, Math.floor(entry.start_ts / 1000));
      const mins = Math.floor(totalSeconds / 60);
      const secs = String(totalSeconds % 60).padStart(2, "0");
      lines.push(`- **[${mins}:${secs}] ${entry.speaker}:** ${entry.text}`);
    }
  }

  return lines.join("\n") + "\n";
}
