-- Issue #219: Per-meeting signed recording/transcript access policies and audit logs.
CREATE TYPE "meeting_media_asset_type" AS ENUM ('recording', 'transcript');
CREATE TYPE "meeting_media_access_action" AS ENUM ('issue_url', 'download', 'transcript_view');
CREATE TYPE "meeting_media_access_outcome" AS ENUM ('allowed', 'denied');

CREATE TABLE "meeting_access_policies" (
  "id" text PRIMARY KEY NOT NULL,
  "meeting_id" text NOT NULL REFERENCES "meetings"("id") ON DELETE cascade,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE cascade,
  "allow_recording" boolean NOT NULL DEFAULT true,
  "allow_transcript" boolean NOT NULL DEFAULT true,
  "ttl_seconds" integer NOT NULL DEFAULT 300,
  "policy_version" integer NOT NULL DEFAULT 1,
  "revoked_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "meeting_access_policies_ttl_range" CHECK ("ttl_seconds" >= 60 AND "ttl_seconds" <= 3600),
  CONSTRAINT "meeting_access_policies_version_positive" CHECK ("policy_version" >= 1)
);

CREATE UNIQUE INDEX "meeting_access_policies_meeting_idx" ON "meeting_access_policies" ("meeting_id");
CREATE INDEX "meeting_access_policies_user_idx" ON "meeting_access_policies" ("user_id");

CREATE TABLE "meeting_media_access_logs" (
  "id" text PRIMARY KEY NOT NULL,
  "meeting_id" text REFERENCES "meetings"("id") ON DELETE set null,
  "target_meeting_id" text NOT NULL,
  "actor_user_id" text REFERENCES "user"("id") ON DELETE set null,
  "asset_type" "meeting_media_asset_type" NOT NULL,
  "action" "meeting_media_access_action" NOT NULL,
  "outcome" "meeting_media_access_outcome" NOT NULL,
  "denial_reason" text,
  "policy_version" integer,
  "token_id" text,
  "ip_address" text,
  "user_agent" text,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX "meeting_media_access_logs_target_meeting_created_idx" ON "meeting_media_access_logs" ("target_meeting_id", "created_at");
CREATE INDEX "meeting_media_access_logs_actor_created_idx" ON "meeting_media_access_logs" ("actor_user_id", "created_at");
