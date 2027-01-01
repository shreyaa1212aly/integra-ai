CREATE TABLE email_notification_preferences (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  meeting_summaries_enabled boolean NOT NULL DEFAULT true,
  risk_alerts_enabled boolean NOT NULL DEFAULT true,
  upcoming_reminders_enabled boolean NOT NULL DEFAULT true,
  digest_only boolean NOT NULL DEFAULT false,
  unsubscribed_at timestamp,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX email_notification_preferences_user_idx
  ON email_notification_preferences (user_id);

ALTER TABLE meetings
  ADD COLUMN IF NOT EXISTS reminder_sent_at timestamp;
