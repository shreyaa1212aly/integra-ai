import type { DeletionScope } from "../types";
import { shouldSkipWebhookForRetention } from "./policy-logic";

export type WebhookMediaAsset = "transcript" | "recording";

export interface WebhookRetentionSnapshot {
  id: string;
  transcriptPurgedAt: Date | null;
  recordingPurgedAt: Date | null;
  redactedAt: Date | null;
  legalHold: boolean;
  transcriptUrl: string | null;
  recordingUrl: string | null;
}

export interface WebhookGuardDeps {
  getMeeting(meetingId: string): Promise<WebhookRetentionSnapshot | null>;
  listDeletionScopes(meetingId: string): Promise<DeletionScope[]>;
  updateMeetingAssetUrlIfEligible(params: {
    meetingId: string;
    asset: WebhookMediaAsset;
    url: string;
  }): Promise<boolean>;
}

export type WebhookMediaGuardResult =
  | { status: "updated"; meetingId: string }
  | { status: "skipped"; reason: string }
  | { status: "not_found" };

export async function applyRetentionGuardedMediaWebhookWithDeps(
  deps: WebhookGuardDeps,
  input: {
    meetingId: string;
    asset: WebhookMediaAsset;
    url: string;
  }
): Promise<WebhookMediaGuardResult> {
  const [existingMeeting, deletionScopes] = await Promise.all([
    deps.getMeeting(input.meetingId),
    deps.listDeletionScopes(input.meetingId),
  ]);

  const retentionCheck = shouldSkipWebhookForRetention(
    existingMeeting,
    deletionScopes
  );
  const shouldSkipAsset =
    input.asset === "transcript"
      ? retentionCheck.skipTranscript
      : retentionCheck.skipRecording;

  if (shouldSkipAsset) {
    if (!existingMeeting && deletionScopes.length === 0) {
      return { status: "not_found" };
    }
    return {
      status: "skipped",
      reason: retentionCheck.reason ?? "retention_or_deletion_active",
    };
  }

  const existingUrl =
    input.asset === "transcript"
      ? existingMeeting?.transcriptUrl
      : existingMeeting?.recordingUrl;
  if (existingMeeting?.legalHold && existingUrl) {
    return {
      status: "skipped",
      reason: "legal_hold_preserved",
    };
  }

  const updated = await deps.updateMeetingAssetUrlIfEligible({
    meetingId: input.meetingId,
    asset: input.asset,
    url: input.url,
  });

  if (updated) {
    return { status: "updated", meetingId: input.meetingId };
  }

  const latestMeeting = await deps.getMeeting(input.meetingId);
  if (!latestMeeting) {
    return { status: "not_found" };
  }

  return {
    status: "skipped",
    reason: latestMeeting.legalHold
      ? "legal_hold_preserved"
      : "retention_or_deletion_active",
  };
}
