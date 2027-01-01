import { z } from "zod";

export const WEBHOOK_EVENT_TYPES = [
  "meeting.created",
  "meeting.updated",
  "meeting.cancelled",
  "meeting.deleted",
  "meeting.started",
  "meeting.ended",
  "meeting.processing",
  "meeting.transcription_ready",
  "meeting.recording_ready",
  "meeting.completed",
  "meeting.failed",
  "task.created",
  "task.updated",
  "task.completed",
  "task.deleted",
] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export const WEBHOOK_DELIVERY_STATUSES = [
  "pending",
  "delivering",
  "succeeded",
  "retrying",
  "failed",
  "cancelled",
] as const;

export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];

export interface WebhookEventMeta {
  type: WebhookEventType;
  category: "meeting" | "task";
  label: string;
  description: string;
}

export const WEBHOOK_EVENT_CATALOG: readonly WebhookEventMeta[] = [
  {
    type: "meeting.created",
    category: "meeting",
    label: "Meeting created",
    description: "Emitted when a new meeting is scheduled or created.",
  },
  {
    type: "meeting.updated",
    category: "meeting",
    label: "Meeting updated",
    description: "Emitted when meeting details, agent, or agenda are updated.",
  },
  {
    type: "meeting.cancelled",
    category: "meeting",
    label: "Meeting cancelled",
    description: "Emitted when an upcoming meeting is cancelled.",
  },
  {
    type: "meeting.deleted",
    category: "meeting",
    label: "Meeting deleted",
    description: "Emitted when a meeting record is deleted.",
  },
  {
    type: "meeting.started",
    category: "meeting",
    label: "Meeting started",
    description: "Emitted when a meeting call session starts.",
  },
  {
    type: "meeting.ended",
    category: "meeting",
    label: "Meeting ended",
    description: "Emitted when a live meeting session ends.",
  },
  {
    type: "meeting.processing",
    category: "meeting",
    label: "Meeting processing",
    description: "Emitted when post-meeting summary processing starts or retries.",
  },
  {
    type: "meeting.transcription_ready",
    category: "meeting",
    label: "Transcription ready",
    description: "Emitted when a meeting transcript is ready (URL/content redacted unless opted in).",
  },
  {
    type: "meeting.recording_ready",
    category: "meeting",
    label: "Recording ready",
    description: "Emitted when a meeting video recording is available.",
  },
  {
    type: "meeting.completed",
    category: "meeting",
    label: "Meeting completed",
    description: "Emitted when summary generation completes.",
  },
  {
    type: "meeting.failed",
    category: "meeting",
    label: "Meeting failed",
    description: "Emitted when summary processing fails.",
  },
  {
    type: "task.created",
    category: "task",
    label: "Task created",
    description: "Emitted when a meeting task is created or accepted from a suggestion.",
  },
  {
    type: "task.updated",
    category: "task",
    label: "Task updated",
    description: "Emitted when a meeting task is edited.",
  },
  {
    type: "task.completed",
    category: "task",
    label: "Task completed",
    description: "Emitted when a meeting task transitions to completed.",
  },
  {
    type: "task.deleted",
    category: "task",
    label: "Task deleted",
    description: "Emitted when a meeting task is deleted.",
  },
] as const;

export const webhookEventTypeSchema = z.enum(WEBHOOK_EVENT_TYPES);
export const webhookDeliveryStatusSchema = z.enum(WEBHOOK_DELIVERY_STATUSES);

/**
 * Client-safe synchronous URL check before server DNS/SSRF validation runs.
 */
export function isValidHttpsWebhookUrlSyntax(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return false;
    if (!parsed.hostname) return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (parsed.port && parsed.port !== "443") return false;
    return true;
  } catch {
    return false;
  }
}

const webhookUrlInputSchema = z
  .string()
  .trim()
  .min(1, "Endpoint URL is required")
  .max(2048, "Endpoint URL is too long")
  .refine(isValidHttpsWebhookUrlSyntax, {
    message: "Webhook endpoint must be a valid HTTPS URL without embedded credentials",
  });

const webhookEventsInputSchema = z
  .array(webhookEventTypeSchema)
  .min(1, "Select at least one event type")
  .max(WEBHOOK_EVENT_TYPES.length)
  .transform((events) => [...new Set(events)]);

export const webhookSubscriptionCreateSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(100, "Name must be 100 characters or fewer"),
  url: webhookUrlInputSchema,
  events: webhookEventsInputSchema,
  includeTranscript: z.boolean().default(false),
});

export const webhookSubscriptionUpdateSchema = z
  .object({
    id: z.string().min(1),
    name: z
      .string()
      .trim()
      .min(1, "Name is required")
      .max(100, "Name must be 100 characters or fewer")
      .optional(),
    url: webhookUrlInputSchema.optional(),
    events: webhookEventsInputSchema.optional(),
    includeTranscript: z.boolean().optional(),
    active: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.url !== undefined ||
      data.events !== undefined ||
      data.includeTranscript !== undefined ||
      data.active !== undefined,
    { message: "At least one field must be updated" }
  );

export interface WebhookEventEnvelope<TData = Record<string, unknown>> {
  id: string;
  type: WebhookEventType;
  version: "2026-01-01";
  occurredAt: string;
  workspace: {
    userId: string;
  };
  resource: {
    type: "meeting" | "task";
    id: string;
  };
  data: TData;
}
