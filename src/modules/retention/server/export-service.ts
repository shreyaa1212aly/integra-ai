import { redactPiiText } from "@/lib/pii-redaction";
import {
  evaluateMediaAccess,
  redactSignedUrlsInText,
  type MeetingMediaPolicy,
} from "@/modules/meetings/server/media-access";

import type {
  ExportFormat,
  ExportStatus,
  MeetingExportPayload,
} from "../types";
import { formatMeetingExportMarkdown } from "./policy-logic";

export interface ExportRequestRecord {
  id: string;
  userId: string;
  meetingId: string | null;
  targetMeetingId: string;
  targetMeetingName: string;
  format: ExportFormat;
  status: ExportStatus;
  includeTranscript: boolean;
  includeSummary: boolean;
  includeDecisions: boolean;
  includeTasks: boolean;
  includeRecordingUrl: boolean;
  errorMessage: string | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ExportSourceMeeting {
  id: string;
  userId?: string;
  name: string;
  status: string;
  agenda: string | null;
  scheduledAt: Date | null;
  startedAt: Date | null;
  endedAt: Date | null;
  legalHold: boolean;
  legalHoldReason: string | null;
  transcriptUrl: string | null;
  recordingUrl: string | null;
  hasTranscript?: boolean;
  hasRecording?: boolean;
  transcriptPurgedAt?: Date | null;
  recordingPurgedAt?: Date | null;
  redactedAt?: Date | null;
  summary: string | null;
  createdAt: Date;
}

export interface ExportServiceDeps {
  createRequest(input: {
    userId: string;
    meetingId: string;
    meetingName: string;
    format: ExportFormat;
    includeTranscript: boolean;
    includeSummary: boolean;
    includeDecisions: boolean;
    includeTasks: boolean;
    includeRecordingUrl: boolean;
  }): Promise<ExportRequestRecord>;
  getRequest(id: string, userId: string): Promise<ExportRequestRecord | null>;
  updateRequest(
    id: string,
    userId: string,
    patch: {
      status?: ExportStatus;
      errorMessage?: string | null;
      completedAt?: Date | null;
      cancelledAt?: Date | null;
    }
  ): Promise<ExportRequestRecord>;
  getMeetingData(
    meetingId: string,
    userId: string
  ): Promise<{
    meeting: ExportSourceMeeting;
    mediaPolicy?: Partial<MeetingMediaPolicy> | null;
    decisions: MeetingExportPayload["decisions"];
    tasks: MeetingExportPayload["tasks"];
  } | null>;
  fetchTranscript(
    transcriptUrl: string
  ): Promise<MeetingExportPayload["transcript"]>;
  resolveRecordingUrl?: (
    meeting: ExportSourceMeeting
  ) => Promise<string | null> | string | null;
  appendAudit(entry: {
    userId: string;
    actorId: string;
    meetingId: string | null;
    targetMeetingId: string;
    targetMeetingName: string;
    exportRequestId: string;
    action: string;
    status: string;
    details?: Record<string, unknown>;
  }): Promise<void>;
  now?: () => Date;
}

export interface ExecuteExportResult {
  request: ExportRequestRecord;
  content?: string;
  filename?: string;
  mimeType?: string;
}

function sanitizeExportFilename(name: string, ext: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${slug || "meeting"}-export.${ext}`;
}

function redactExportPayload(payload: MeetingExportPayload): MeetingExportPayload {
  return {
    ...payload,
    meeting: {
      ...payload.meeting,
      name: redactPiiText(payload.meeting.name),
      agenda:
        payload.meeting.agenda === null
          ? null
          : redactPiiText(payload.meeting.agenda),
      legalHoldReason:
        payload.meeting.legalHoldReason === null
          ? null
          : redactPiiText(payload.meeting.legalHoldReason),
    },
    summary: payload.summary === null ? null : redactPiiText(payload.summary),
    transcript:
      payload.transcript?.map((segment) => ({
        ...segment,
        speaker: redactPiiText(segment.speaker),
        text: redactPiiText(segment.text),
      })) ?? null,
    decisions: payload.decisions.map((decision) => ({
      ...decision,
      text: redactPiiText(decision.text),
      ownerName:
        decision.ownerName === null
          ? null
          : redactPiiText(decision.ownerName),
      sourceEvidence:
        decision.sourceEvidence === null
          ? null
          : redactPiiText(decision.sourceEvidence),
    })),
    tasks: payload.tasks.map((task) => ({
      ...task,
      title: redactPiiText(task.title),
      description:
        task.description === null
          ? null
          : redactPiiText(task.description),
    })),
  };
}

export async function createAndExecuteMeetingExport(
  deps: ExportServiceDeps,
  input: {
    userId: string;
    meetingId: string;
    format: ExportFormat;
    includeTranscript: boolean;
    includeSummary: boolean;
    includeDecisions: boolean;
    includeTasks: boolean;
    includeRecordingUrl: boolean;
    piiRedactionEnabled?: boolean;
  }
): Promise<ExecuteExportResult> {
  const source = await deps.getMeetingData(input.meetingId, input.userId);
  if (!source) {
    throw new Error("Meeting not found");
  }

  const storedMeetingName = input.piiRedactionEnabled
    ? redactPiiText(source.meeting.name)
    : source.meeting.name;
  const now = (deps.now ?? (() => new Date()))();
  const created = await deps.createRequest({
    userId: input.userId,
    meetingId: source.meeting.id,
    meetingName: storedMeetingName,
    format: input.format,
    includeTranscript: input.includeTranscript,
    includeSummary: input.includeSummary,
    includeDecisions: input.includeDecisions,
    includeTasks: input.includeTasks,
    includeRecordingUrl: input.includeRecordingUrl,
  });

  await deps.appendAudit({
    userId: input.userId,
    actorId: input.userId,
    meetingId: source.meeting.id,
    targetMeetingId: source.meeting.id,
    targetMeetingName: storedMeetingName,
    exportRequestId: created.id,
    action: "export_requested",
    status: "pending",
    details: { format: input.format },
  });

  const processing = await deps.updateRequest(created.id, input.userId, {
    status: "processing",
  });

  try {
    const isRedacted = Boolean(source.meeting.redactedAt);
    const hasTranscript =
      !isRedacted &&
      !source.meeting.transcriptPurgedAt &&
      Boolean(
        source.meeting.hasTranscript ?? source.meeting.transcriptUrl?.trim()
      );
    const hasRecording =
      !isRedacted &&
      !source.meeting.recordingPurgedAt &&
      Boolean(
        source.meeting.hasRecording ?? source.meeting.recordingUrl?.trim()
      );

    const accessTarget = {
      id: source.meeting.id,
      userId: source.meeting.userId ?? input.userId,
      transcriptUrl: hasTranscript ? source.meeting.transcriptUrl : null,
      recordingUrl: hasRecording ? source.meeting.recordingUrl : null,
    };

    let transcript: MeetingExportPayload["transcript"] = null;
    if (input.includeTranscript && hasTranscript) {
      const transcriptAccess = evaluateMediaAccess({
        actorUserId: input.userId,
        meeting: accessTarget,
        policy: source.mediaPolicy ?? null,
        asset: "transcript",
      });
      if (transcriptAccess.allowed) {
        transcript = await deps.fetchTranscript(transcriptAccess.providerUrl);
      }
    }

    let recordingUrl: string | null = null;
    if (input.includeRecordingUrl && hasRecording) {
      const recordingAccess = evaluateMediaAccess({
        actorUserId: input.userId,
        meeting: accessTarget,
        policy: source.mediaPolicy ?? null,
        asset: "recording",
      });
      if (recordingAccess.allowed && deps.resolveRecordingUrl) {
        recordingUrl = await deps.resolveRecordingUrl(source.meeting);
      }
    }

    const payload: MeetingExportPayload = {
      exportedAt: now.toISOString(),
      format: input.format,
      hasRecording,
      hasTranscript,
      meeting: {
        id: source.meeting.id,
        name: source.meeting.name,
        status: source.meeting.status,
        agenda: source.meeting.agenda,
        scheduledAt: source.meeting.scheduledAt?.toISOString() ?? null,
        startedAt: source.meeting.startedAt?.toISOString() ?? null,
        endedAt: source.meeting.endedAt?.toISOString() ?? null,
        legalHold: source.meeting.legalHold,
        legalHoldReason: source.meeting.legalHoldReason,
        createdAt: source.meeting.createdAt.toISOString(),
      },
      summary: input.includeSummary && !isRedacted ? source.meeting.summary : null,
      recordingUrl,
      transcript,
      decisions: input.includeDecisions ? source.decisions : [],
      tasks: input.includeTasks ? source.tasks : [],
    };
    const exportPayload = input.piiRedactionEnabled
      ? redactExportPayload(payload)
      : payload;

    const content =
      input.format === "markdown"
        ? formatMeetingExportMarkdown(exportPayload)
        : JSON.stringify(exportPayload, null, 2);

    const completed = await deps.updateRequest(processing.id, input.userId, {
      status: "completed",
      errorMessage: null,
      completedAt: now,
    });

    await deps.appendAudit({
      userId: input.userId,
      actorId: input.userId,
      meetingId: source.meeting.id,
      targetMeetingId: source.meeting.id,
      targetMeetingName: storedMeetingName,
      exportRequestId: completed.id,
      action: "export_completed",
      status: "success",
      details: { format: input.format },
    });

    return {
      request: completed,
      content,
      filename: sanitizeExportFilename(
        storedMeetingName,
        input.format === "markdown" ? "md" : "json"
      ),
      mimeType:
        input.format === "markdown"
          ? "text/markdown;charset=utf-8"
          : "application/json;charset=utf-8",
    };
  } catch (error) {
    const rawMessage =
      error instanceof Error ? error.message : "Failed to generate export";
    const message =
      redactPiiText(redactSignedUrlsInText(rawMessage)).slice(0, 240) ||
      "Failed to generate export";
    const failed = await deps.updateRequest(processing.id, input.userId, {
      status: "failed",
      errorMessage: message,
    });

    await deps.appendAudit({
      userId: input.userId,
      actorId: input.userId,
      meetingId: source.meeting.id,
      targetMeetingId: source.meeting.id,
      targetMeetingName: storedMeetingName,
      exportRequestId: failed.id,
      action: "export_failed",
      status: "failure",
      details: { format: input.format, error: message },
    });

    return { request: failed };
  }
}

export async function cancelMeetingExportRequest(
  deps: Pick<ExportServiceDeps, "getRequest" | "updateRequest" | "appendAudit" | "now">,
  input: {
    id: string;
    userId: string;
  }
): Promise<{
  cancelled: boolean;
  reason?: "not_found" | "invalid_status";
  request: ExportRequestRecord | null;
}> {
  const existing = await deps.getRequest(input.id, input.userId);
  if (!existing) {
    return { cancelled: false, reason: "not_found", request: null };
  }

  if (existing.status !== "pending" && existing.status !== "processing") {
    return { cancelled: false, reason: "invalid_status", request: existing };
  }

  const now = (deps.now ?? (() => new Date()))();
  const updated = await deps.updateRequest(existing.id, input.userId, {
    status: "cancelled",
    cancelledAt: now,
  });

  await deps.appendAudit({
    userId: input.userId,
    actorId: input.userId,
    meetingId: updated.meetingId,
    targetMeetingId: updated.targetMeetingId,
    targetMeetingName: updated.targetMeetingName,
    exportRequestId: updated.id,
    action: "export_cancelled",
    status: "cancelled",
    details: { previousStatus: existing.status },
  });

  return { cancelled: true, request: updated };
}
