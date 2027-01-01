import type { WebhookEventEnvelope, WebhookEventType } from "../schemas";

const TRANSCRIPT_SECRET_KEY_PATTERN = /^(transcript.*|sourceEvidence)$/i;
const TRANSCRIPT_PRESERVED_KEYS = new Set(["hasTranscript", "transcriptRedacted"]);
export const PUBLIC_MEETING_FAILURE_REASON =
  "Summary generation failed. Please retry.";

const ALLOWED_PUBLIC_FAILURE_REASONS = new Set<string>([
  PUBLIC_MEETING_FAILURE_REASON,
  "Transcript is unavailable or invalid.",
  "Transcript exceeded maximum supported size.",
]);

export function toPublicMeetingFailureReason(reason?: unknown): string {
  if (typeof reason === "string" && ALLOWED_PUBLIC_FAILURE_REASONS.has(reason)) {
    return reason;
  }
  return PUBLIC_MEETING_FAILURE_REASON;
}

export function buildWebhookEnvelope<TData extends Record<string, unknown>>(input: {
  id: string;
  eventType: WebhookEventType;
  userId: string;
  resourceType: "meeting" | "task";
  resourceId: string;
  data: TData;
  occurredAt?: Date | string;
}): WebhookEventEnvelope<TData> {
  const occurredAt =
    input.occurredAt instanceof Date
      ? input.occurredAt.toISOString()
      : input.occurredAt ?? new Date().toISOString();

  return {
    id: input.id,
    type: input.eventType,
    version: "2026-01-01",
    occurredAt,
    workspace: {
      userId: input.userId,
    },
    resource: {
      type: input.resourceType,
      id: input.resourceId,
    },
    data: input.data,
  };
}

function redactValue(value: unknown): { value: unknown; redacted: boolean } {
  if (Array.isArray(value)) {
    let anyRedacted = false;
    const next = value.map((item) => {
      const res = redactValue(item);
      if (res.redacted) anyRedacted = true;
      return res.value;
    });
    return { value: next, redacted: anyRedacted };
  }

  if (value !== null && typeof value === "object") {
    let anyRedacted = false;
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (
        !TRANSCRIPT_PRESERVED_KEYS.has(key) &&
        TRANSCRIPT_SECRET_KEY_PATTERN.test(key)
      ) {
        if (entry !== null && entry !== undefined && entry !== "") {
          anyRedacted = true;
        }
        output[key] = null;
      } else {
        const res = redactValue(entry);
        if (res.redacted) anyRedacted = true;
        output[key] = res.value;
      }
    }
    return { value: output, redacted: anyRedacted };
  }

  return { value, redacted: false };
}

export function buildDeliveredPayload(
  envelope: Record<string, unknown>,
  options: { includeTranscript: boolean }
): Record<string, unknown> {
  const cloned = structuredClone(envelope);

  if (options.includeTranscript) {
    if (
      cloned.data &&
      typeof cloned.data === "object" &&
      !Array.isArray(cloned.data)
    ) {
      const dataObj = cloned.data as Record<string, unknown>;
      if ("hasTranscript" in dataObj || "transcriptUrl" in dataObj || "transcriptText" in dataObj) {
        if (dataObj.transcriptRedacted !== true) {
          dataObj.transcriptRedacted = false;
        }
      }
    }
    return cloned;
  }

  const result = redactValue(cloned);
  const redactedPayload = result.value as Record<string, unknown>;
  if (
    redactedPayload.data &&
    typeof redactedPayload.data === "object" &&
    !Array.isArray(redactedPayload.data)
  ) {
    const dataObj = redactedPayload.data as Record<string, unknown>;
    if (
      result.redacted ||
      "hasTranscript" in dataObj ||
      "transcriptUrl" in dataObj ||
      "transcriptText" in dataObj
    ) {
      dataObj.transcriptRedacted = true;
    }
  }

  return redactedPayload;
}

export function sanitizeResponsePreview(
  raw: string | null | undefined,
  maxLength = 500
): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > maxLength
    ? `${cleaned.slice(0, maxLength)}...`
    : cleaned;
}

export function computeRetryDelayMs(
  attemptCount: number,
  options?: {
    baseDelayMs?: number;
    maxDelayMs?: number;
    jitterRatio?: number;
    random?: () => number;
  }
): number {
  const baseDelayMs = options?.baseDelayMs ?? 15_000;
  const maxDelayMs = options?.maxDelayMs ?? 300_000;
  const jitterRatio = options?.jitterRatio ?? 0.1;
  const random = options?.random ?? Math.random;

  const exponent = Math.max(0, attemptCount - 1);
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);

  if (jitterRatio <= 0) {
    return Math.round(exponential);
  }

  const jitterSpan = exponential * jitterRatio;
  const offset = (random() * 2 - 1) * jitterSpan;
  return Math.max(1_000, Math.min(maxDelayMs, Math.round(exponential + offset)));
}

export type DeliveryClassification =
  | { kind: "succeeded" }
  | { kind: "retryable"; reason: string }
  | { kind: "permanent_failure"; reason: string };

export function classifyHttpStatus(statusCode: number): DeliveryClassification {
  if (statusCode >= 200 && statusCode < 300) {
    return { kind: "succeeded" };
  }
  if (statusCode >= 300 && statusCode < 400) {
    return {
      kind: "permanent_failure",
      reason: `Redirects are not followed (HTTP ${statusCode})`,
    };
  }
  if (statusCode === 408 || statusCode === 429 || statusCode >= 500) {
    return {
      kind: "retryable",
      reason: `Endpoint returned HTTP ${statusCode}`,
    };
  }
  return {
    kind: "permanent_failure",
    reason: `Endpoint rejected payload with HTTP ${statusCode}`,
  };
}
