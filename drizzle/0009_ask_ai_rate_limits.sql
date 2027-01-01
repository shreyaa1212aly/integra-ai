CREATE TABLE "ask_ai_rate_limits" (
  "meeting_id" text NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "window_start" timestamptz NOT NULL DEFAULT now(),
  "requests" integer NOT NULL DEFAULT 1,
  "allowed_event_ids" text[] NOT NULL DEFAULT ARRAY[]::text[],
  "notice_event_id" text,
  PRIMARY KEY ("meeting_id", "user_id")
);
