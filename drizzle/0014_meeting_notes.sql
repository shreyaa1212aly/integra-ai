CREATE TABLE "meeting_notes" (
  "id" text PRIMARY KEY,
  "meeting_id" text NOT NULL,
  "user_id" text NOT NULL,
  "timestamp_ms" integer,
  "content" text NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

ALTER TABLE "meeting_notes"
  ADD CONSTRAINT "meeting_notes_meeting_id_meetings_id_fk"
  FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE;

ALTER TABLE "meeting_notes"
  ADD CONSTRAINT "meeting_notes_user_id_user_id_fk"
  FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;

CREATE INDEX "meeting_notes_meeting_user_timestamp_idx"
  ON "meeting_notes" ("meeting_id", "user_id", "timestamp_ms");
