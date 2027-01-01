CREATE TYPE "risk_category" AS ENUM ('blocker', 'delivery_risk', 'owner_gap', 'repeated_concern');
CREATE TYPE "risk_severity" AS ENUM ('low', 'medium', 'high', 'critical');
CREATE TYPE "risk_status" AS ENUM ('open', 'resolved', 'dismissed');

CREATE TABLE "meeting_risks" (
  "id" text PRIMARY KEY,
  "meeting_id" text NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "category" "risk_category" NOT NULL,
  "severity" "risk_severity" DEFAULT 'medium' NOT NULL,
  "status" "risk_status" DEFAULT 'open' NOT NULL,
  "title" text NOT NULL,
  "description" text,
  "owner_name" text,
  "owner_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
  "source_evidence" text NOT NULL,
  "source_timestamp_ms" bigint,
  "confidence" real NOT NULL,
  "dedup_key" text NOT NULL,
  "resolved_at" timestamp,
  "dismissed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "meeting_risks_confidence_range"
    CHECK ("confidence" >= 0 AND "confidence" <= 1),
  CONSTRAINT "meeting_risks_timestamp_non_negative"
    CHECK ("source_timestamp_ms" IS NULL OR "source_timestamp_ms" >= 0)
);

CREATE UNIQUE INDEX "meeting_risks_meeting_dedup_idx"
  ON "meeting_risks" ("meeting_id", "dedup_key");
CREATE INDEX "meeting_risks_user_status_idx"
  ON "meeting_risks" ("user_id", "status");
CREATE INDEX "meeting_risks_meeting_idx"
  ON "meeting_risks" ("meeting_id");

CREATE TABLE "risk_alert_preferences" (
  "id" text PRIMARY KEY,
  "user_id" text NOT NULL UNIQUE REFERENCES "user"("id") ON DELETE CASCADE,
  "enabled" boolean DEFAULT true NOT NULL,
  "in_app_enabled" boolean DEFAULT true NOT NULL,
  "min_severity" "risk_severity" DEFAULT 'high' NOT NULL,
  "min_confidence" real DEFAULT 0.6 NOT NULL,
  "categories" jsonb DEFAULT '["blocker","delivery_risk","owner_gap","repeated_concern"]'::jsonb NOT NULL,
  "digest_only" boolean DEFAULT false NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "risk_alert_preferences_confidence_range"
    CHECK ("min_confidence" >= 0 AND "min_confidence" <= 1)
);

CREATE TABLE "meeting_risk_alerts" (
  "id" text PRIMARY KEY,
  "meeting_id" text NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "highest_severity" "risk_severity" NOT NULL,
  "risk_count" integer NOT NULL,
  "summary" text NOT NULL,
  "risk_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "acknowledged_at" timestamp,
  "dedup_key" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "meeting_risk_alerts_risk_count_non_negative"
    CHECK ("risk_count" >= 0)
);

CREATE UNIQUE INDEX "meeting_risk_alerts_meeting_dedup_idx"
  ON "meeting_risk_alerts" ("meeting_id", "dedup_key");
CREATE INDEX "meeting_risk_alerts_user_ack_idx"
  ON "meeting_risk_alerts" ("user_id", "acknowledged_at");
