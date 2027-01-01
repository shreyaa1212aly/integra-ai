-- Issue #220: Configurable meeting retention and audited deletion workflows.
-- Numbered 0007 after 0004_media_access_policies, 0005_meeting_risks, and reserved 0006.

ALTER TABLE meetings
  ADD COLUMN IF NOT EXISTS legal_hold boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS legal_hold_reason text,
  ADD COLUMN IF NOT EXISTS legal_hold_set_at timestamp,
  ADD COLUMN IF NOT EXISTS transcript_purged_at timestamp,
  ADD COLUMN IF NOT EXISTS recording_purged_at timestamp,
  ADD COLUMN IF NOT EXISTS redacted_at timestamp;

CREATE TYPE retention_deletion_mode AS ENUM ('redact_assets', 'delete_meeting');
CREATE TYPE deletion_scope AS ENUM ('transcript', 'recording', 'assets', 'meeting');
CREATE TYPE deletion_trigger AS ENUM ('manual', 'retention_policy');
CREATE TYPE deletion_request_status AS ENUM (
  'pending',
  'in_progress',
  'completed',
  'partial_failure',
  'failed',
  'cancelled'
);
CREATE TYPE meeting_export_format AS ENUM ('json', 'markdown');
CREATE TYPE meeting_export_status AS ENUM (
  'pending',
  'processing',
  'completed',
  'failed',
  'cancelled'
);

CREATE TABLE retention_policies (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  transcript_retention_days integer,
  recording_retention_days integer,
  auto_delete_enabled boolean NOT NULL DEFAULT false,
  deletion_mode retention_deletion_mode NOT NULL DEFAULT 'redact_assets',
  require_export_before_delete boolean NOT NULL DEFAULT false,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT retention_policies_transcript_days_range
    CHECK (transcript_retention_days IS NULL OR (transcript_retention_days >= 1 AND transcript_retention_days <= 3650)),
  CONSTRAINT retention_policies_recording_days_range
    CHECK (recording_retention_days IS NULL OR (recording_retention_days >= 1 AND recording_retention_days <= 3650))
);
CREATE UNIQUE INDEX retention_policies_user_idx ON retention_policies (user_id);

CREATE TABLE meeting_export_requests (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  meeting_id text REFERENCES meetings(id) ON DELETE SET NULL,
  target_meeting_id text NOT NULL,
  target_meeting_name text NOT NULL,
  format meeting_export_format NOT NULL DEFAULT 'json',
  status meeting_export_status NOT NULL DEFAULT 'pending',
  include_transcript boolean NOT NULL DEFAULT true,
  include_summary boolean NOT NULL DEFAULT true,
  include_decisions boolean NOT NULL DEFAULT true,
  include_tasks boolean NOT NULL DEFAULT true,
  include_recording_url boolean NOT NULL DEFAULT true,
  error_message text,
  completed_at timestamp,
  cancelled_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX meeting_export_requests_user_created_idx
  ON meeting_export_requests (user_id, created_at);
CREATE INDEX meeting_export_requests_meeting_status_idx
  ON meeting_export_requests (target_meeting_id, status);

CREATE TABLE meeting_deletion_requests (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  meeting_id text REFERENCES meetings(id) ON DELETE SET NULL,
  target_meeting_id text NOT NULL,
  target_meeting_name text NOT NULL,
  scope deletion_scope NOT NULL,
  trigger deletion_trigger NOT NULL DEFAULT 'manual',
  status deletion_request_status NOT NULL DEFAULT 'pending',
  idempotency_key text NOT NULL,
  step_states jsonb NOT NULL,
  attempt_count integer NOT NULL DEFAULT 0,
  last_error text,
  reason text,
  scheduled_for timestamp,
  cancelled_at timestamp,
  cancelled_by text REFERENCES "user"(id) ON DELETE SET NULL,
  completed_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

-- Cancelled retention requests must not permanently block future retention sweeps.
CREATE UNIQUE INDEX meeting_deletion_requests_idempotency_idx
  ON meeting_deletion_requests (idempotency_key)
  WHERE status <> 'cancelled';

-- Prevent simultaneous active deletions on the same meeting and scope.
CREATE UNIQUE INDEX meeting_deletion_requests_active_scope_idx
  ON meeting_deletion_requests (target_meeting_id, scope)
  WHERE status IN ('pending', 'in_progress');

CREATE INDEX meeting_deletion_requests_user_status_idx
  ON meeting_deletion_requests (user_id, status, created_at);
CREATE INDEX meeting_deletion_requests_meeting_status_idx
  ON meeting_deletion_requests (target_meeting_id, status);

-- Immutable append-only audit log for retention, legal hold, export, and deletion.
-- `user_id` is nullable with ON DELETE SET NULL so deleting a user account does
-- not fail against the immutability trigger or erase historical audit entries.
CREATE TABLE meeting_deletion_audit (
  id text PRIMARY KEY,
  user_id text REFERENCES "user"(id) ON DELETE SET NULL,
  actor_id text REFERENCES "user"(id) ON DELETE SET NULL,
  meeting_id text REFERENCES meetings(id) ON DELETE SET NULL,
  target_meeting_id text,
  target_meeting_name text,
  deletion_request_id text REFERENCES meeting_deletion_requests(id) ON DELETE SET NULL,
  export_request_id text REFERENCES meeting_export_requests(id) ON DELETE SET NULL,
  action text NOT NULL,
  status text NOT NULL,
  details jsonb,
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX meeting_deletion_audit_user_created_idx
  ON meeting_deletion_audit (user_id, created_at);
CREATE INDEX meeting_deletion_audit_request_idx
  ON meeting_deletion_audit (deletion_request_id);

-- Enforce append-only immutability at the database layer.
-- Deletes are always rejected; updates are rejected unless PostgreSQL is
-- executing an ON DELETE SET NULL referential action after a parent row removal.
CREATE OR REPLACE FUNCTION prevent_meeting_deletion_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'meeting_deletion_audit is append-only and rows cannot be deleted';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS NOT DISTINCT FROM OLD.id
      AND NEW.target_meeting_id IS NOT DISTINCT FROM OLD.target_meeting_id
      AND NEW.target_meeting_name IS NOT DISTINCT FROM OLD.target_meeting_name
      AND NEW.action IS NOT DISTINCT FROM OLD.action
      AND NEW.status IS NOT DISTINCT FROM OLD.status
      AND NEW.details IS NOT DISTINCT FROM OLD.details
      AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
      AND (NEW.user_id IS NOT DISTINCT FROM OLD.user_id OR (NEW.user_id IS NULL AND NOT EXISTS (SELECT 1 FROM "user" WHERE id = OLD.user_id)))
      AND (NEW.actor_id IS NOT DISTINCT FROM OLD.actor_id OR (NEW.actor_id IS NULL AND NOT EXISTS (SELECT 1 FROM "user" WHERE id = OLD.actor_id)))
      AND (NEW.meeting_id IS NOT DISTINCT FROM OLD.meeting_id OR (NEW.meeting_id IS NULL AND NOT EXISTS (SELECT 1 FROM meetings WHERE id = OLD.meeting_id)))
      AND (NEW.deletion_request_id IS NOT DISTINCT FROM OLD.deletion_request_id OR (NEW.deletion_request_id IS NULL AND NOT EXISTS (SELECT 1 FROM meeting_deletion_requests WHERE id = OLD.deletion_request_id)))
      AND (NEW.export_request_id IS NOT DISTINCT FROM OLD.export_request_id OR (NEW.export_request_id IS NULL AND NOT EXISTS (SELECT 1 FROM meeting_export_requests WHERE id = OLD.export_request_id)))
    THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'meeting_deletion_audit is append-only and rows cannot be modified';
  END IF;

  RETURN NULL;
END;
$$;

CREATE TRIGGER prevent_meeting_deletion_audit_mutation_trigger
  BEFORE UPDATE OR DELETE ON meeting_deletion_audit
  FOR EACH ROW
  EXECUTE FUNCTION prevent_meeting_deletion_audit_mutation();
