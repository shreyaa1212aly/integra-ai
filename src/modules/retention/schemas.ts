import { z } from "zod";
import {
  DELETION_SCOPES,
  EXPORT_FORMATS,
  RETENTION_DELETION_MODES,
} from "./types";

export const MIN_RETENTION_DAYS = 1;
export const MAX_RETENTION_DAYS = 3650;

export const retentionDaysSchema = z
  .number()
  .int({ message: "Retention period must be a whole number of days" })
  .min(MIN_RETENTION_DAYS, {
    message: `Retention period must be at least ${MIN_RETENTION_DAYS} day`,
  })
  .max(MAX_RETENTION_DAYS, {
    message: `Retention period must be ${MAX_RETENTION_DAYS} days or fewer`,
  })
  .nullable();

export const retentionPolicyUpsertSchema = z
  .object({
    transcriptRetentionDays: retentionDaysSchema,
    recordingRetentionDays: retentionDaysSchema,
    autoDeleteEnabled: z.boolean(),
    deletionMode: z.enum(RETENTION_DELETION_MODES),
    requireExportBeforeDelete: z.boolean().default(false),
  })
  .superRefine((value, ctx) => {
    if (
      value.autoDeleteEnabled &&
      value.transcriptRetentionDays === null &&
      value.recordingRetentionDays === null
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["autoDeleteEnabled"],
        message:
          "Configure at least one retention period (transcript or recording) before enabling automatic deletion.",
      });
    }
  });

export const piiRedactionPreferenceSchema = z.object({
  enabled: z.boolean(),
});

export const setLegalHoldSchema = z.object({
  meetingId: z.string().trim().min(1, { message: "Meeting ID is required" }),
  legalHold: z.boolean(),
  reason: z
    .string()
    .trim()
    .max(500, { message: "Legal hold reason must be 500 characters or fewer" })
    .nullable()
    .optional(),
});

export const requestDeletionSchema = z
  .object({
    meetingId: z.string().trim().min(1, { message: "Meeting ID is required" }),
    scope: z.enum(DELETION_SCOPES),
    reason: z
      .string()
      .trim()
      .max(500, { message: "Reason must be 500 characters or fewer" })
      .optional(),
    executeImmediately: z.boolean().default(true),
    scheduledFor: z.string().datetime({ offset: true }).optional(),
    confirmPermanentDelete: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.scope === "meeting" && value.confirmPermanentDelete !== true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["confirmPermanentDelete"],
        message:
          "Permanent meeting deletion requires explicit confirmation.",
      });
    }
  });

export const deletionRequestIdSchema = z.object({
  id: z.string().trim().min(1, { message: "Deletion request ID is required" }),
});

export const requestExportSchema = z.object({
  meetingId: z.string().trim().min(1, { message: "Meeting ID is required" }),
  format: z.enum(EXPORT_FORMATS).default("json"),
  includeTranscript: z.boolean().default(true),
  includeSummary: z.boolean().default(true),
  includeDecisions: z.boolean().default(true),
  includeTasks: z.boolean().default(true),
  includeRecordingUrl: z.boolean().default(true),
});

export const exportRequestIdSchema = z.object({
  id: z.string().trim().min(1, { message: "Export request ID is required" }),
});

export const COMPLIANCE_REPORT_FORMATS = ["json", "markdown"] as const;

export const exportComplianceReportSchema = z.object({
  format: z.enum(COMPLIANCE_REPORT_FORMATS).default("json"),
  auditLimit: z.number().int().min(1).max(250).default(100),
});
