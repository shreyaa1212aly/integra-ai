-- Issue #218: Workspace-scoped Slack notifications and delivery audit log.
CREATE TYPE slack_integration_auth_mode AS ENUM ('webhook', 'oauth');
CREATE TYPE slack_integration_status AS ENUM ('active', 'revoked');
CREATE TYPE slack_delivery_status AS ENUM ('pending', 'sent', 'failed', 'skipped');

CREATE TABLE slack_integrations (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  auth_mode slack_integration_auth_mode NOT NULL,
  status slack_integration_status NOT NULL DEFAULT 'active',
  team_id text,
  team_name text,
  channel_id text,
  channel_name text,
  masked_destination text NOT NULL,
  encrypted_credentials text NOT NULL,
  enabled_events jsonb NOT NULL DEFAULT '[]'::jsonb,
  revoked_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE INDEX slack_integrations_user_status_idx
  ON slack_integrations (user_id, status);

CREATE TABLE slack_notification_deliveries (
  id text PRIMARY KEY,
  integration_id text NOT NULL REFERENCES slack_integrations(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  meeting_id text REFERENCES meetings(id) ON DELETE SET NULL,
  event_type text NOT NULL,
  dedup_key text NOT NULL,
  status slack_delivery_status NOT NULL DEFAULT 'pending',
  attempt_count integer NOT NULL DEFAULT 0,
  http_status integer,
  error_message text,
  event_context jsonb,
  payload_preview jsonb,
  last_attempt_at timestamp,
  sent_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX slack_deliveries_integration_dedup_idx
  ON slack_notification_deliveries (integration_id, dedup_key);

CREATE INDEX slack_deliveries_user_created_idx
  ON slack_notification_deliveries (user_id, created_at);

CREATE INDEX slack_deliveries_integration_status_idx
  ON slack_notification_deliveries (integration_id, status);
