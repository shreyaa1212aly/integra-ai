export const RETENTION_DELETION_MODES = [
  "redact_assets",
  "delete_meeting",
] as const;
export type RetentionDeletionMode = (typeof RETENTION_DELETION_MODES)[number];

export const DELETION_SCOPES = [
  "transcript",
  "recording",
  "assets",
  "meeting",
] as const;
export type DeletionScope = (typeof DELETION_SCOPES)[number];

export const DELETION_TRIGGERS = ["manual", "retention_policy"] as const;
export type DeletionTrigger = (typeof DELETION_TRIGGERS)[number];

export const DELETION_REQUEST_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "partial_failure",
  "failed",
  "cancelled",
] as const;
export type DeletionRequestStatus =
  (typeof DELETION_REQUEST_STATUSES)[number];

export const DELETION_STEP_NAMES = [
  "stream_transcription",
  "stream_recording",
  "stream_chat",
  "stream_call",
  "database",
] as const;
export type DeletionStepName = (typeof DELETION_STEP_NAMES)[number];

export type DeletionStepStatus =
  | "pending"
  | "completed"
  | "failed"
  | "skipped";

export interface DeletionStepState {
  status: DeletionStepStatus;
  error?: string;
  updatedAt?: string;
  details?: string;
}

export type DeletionStepStates = Record<DeletionStepName, DeletionStepState>;

export const EXPORT_FORMATS = ["json", "markdown"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const EXPORT_STATUSES = [
  "pending",
  "processing",
  "completed",
  "failed",
  "cancelled",
] as const;
export type ExportStatus = (typeof EXPORT_STATUSES)[number];

export interface RetentionPolicyConfig {
  id?: string;
  userId: string;
  transcriptRetentionDays: number | null;
  recordingRetentionDays: number | null;
  autoDeleteEnabled: boolean;
  deletionMode: RetentionDeletionMode;
  requireExportBeforeDelete: boolean;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export interface MeetingExportPayload {
  exportedAt: string;
  format: ExportFormat;
  hasRecording?: boolean;
  hasTranscript?: boolean;
  meeting: {
    id: string;
    name: string;
    status: string;
    agenda: string | null;
    scheduledAt: string | null;
    startedAt: string | null;
    endedAt: string | null;
    legalHold: boolean;
    legalHoldReason: string | null;
    createdAt: string;
  };
  summary: string | null;
  recordingUrl: string | null;
  transcript: Array<{
    speaker: string;
    text: string;
    start_ts: number;
    stop_ts: number;
  }> | null;
  decisions: Array<{
    id: string;
    type: string;
    text: string;
    status: string;
    ownerName: string | null;
    sourceEvidence: string | null;
  }>;
  tasks: Array<{
    id: string;
    title: string;
    description: string | null;
    status: string;
    priority: string;
    dueAt: string | null;
  }>;
}
