-- Issue #222: Outbound authenticated webhook subscriptions and delivery tracking.
CREATE TYPE "webhook_delivery_status" AS ENUM (
  'pending',
  'delivering',
  'succeeded',
  'retrying',
  'failed',
  'cancelled'
);

CREATE TABLE "webhook_subscriptions" (
  "id" text PRIMARY KEY,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "url" text NOT NULL,
  "events" text[] NOT NULL,
  "include_transcript" boolean NOT NULL DEFAULT false,
  "active" boolean NOT NULL DEFAULT true,
  "deleted_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX "webhook_subscriptions_user_active_idx"
  ON "webhook_subscriptions" ("user_id", "deleted_at", "active");

CREATE TABLE "webhook_subscription_secrets" (
  "id" text PRIMARY KEY,
  "subscription_id" text NOT NULL REFERENCES "webhook_subscriptions"("id") ON DELETE CASCADE,
  "secret_prefix" text NOT NULL,
  "secret_encrypted" text NOT NULL,
  "version" integer NOT NULL DEFAULT 1,
  "is_active" boolean NOT NULL DEFAULT true,
  "revoked_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX "webhook_subscription_secrets_sub_active_idx"
  ON "webhook_subscription_secrets" ("subscription_id", "is_active");

CREATE UNIQUE INDEX "webhook_subscription_secrets_one_active_idx"
  ON "webhook_subscription_secrets" ("subscription_id")
  WHERE "is_active" = true;

CREATE TABLE "outbound_webhook_events" (
  "id" text PRIMARY KEY,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "event_type" text NOT NULL,
  "resource_type" text NOT NULL,
  "resource_id" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "payload" jsonb NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX "outbound_webhook_events_user_idempotency_idx"
  ON "outbound_webhook_events" ("user_id", "idempotency_key");

CREATE INDEX "outbound_webhook_events_user_created_idx"
  ON "outbound_webhook_events" ("user_id", "created_at");

CREATE TABLE "webhook_deliveries" (
  "id" text PRIMARY KEY,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "subscription_id" text NOT NULL REFERENCES "webhook_subscriptions"("id") ON DELETE CASCADE,
  "secret_id" text REFERENCES "webhook_subscription_secrets"("id") ON DELETE SET NULL,
  "event_id" text NOT NULL REFERENCES "outbound_webhook_events"("id") ON DELETE CASCADE,
  "idempotency_key" text NOT NULL,
  "status" "webhook_delivery_status" NOT NULL DEFAULT 'pending',
  "attempt_count" integer NOT NULL DEFAULT 0,
  "max_attempts" integer NOT NULL DEFAULT 5,
  "next_retry_at" timestamp,
  "locked_at" timestamp,
  "last_attempt_at" timestamp,
  "delivered_at" timestamp,
  "response_status" integer,
  "response_body_preview" text,
  "error_message" text,
  "request_duration_ms" integer,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX "webhook_deliveries_sub_event_idx"
  ON "webhook_deliveries" ("subscription_id", "event_id");

CREATE UNIQUE INDEX "webhook_deliveries_idempotency_idx"
  ON "webhook_deliveries" ("idempotency_key");

CREATE INDEX "webhook_deliveries_user_created_idx"
  ON "webhook_deliveries" ("user_id", "created_at");

CREATE INDEX "webhook_deliveries_status_retry_idx"
  ON "webhook_deliveries" ("status", "next_retry_at");

CREATE INDEX "webhook_deliveries_status_locked_idx"
  ON "webhook_deliveries" ("status", "locked_at");
