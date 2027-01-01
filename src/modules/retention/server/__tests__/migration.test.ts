import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.cwd());

function readWorkspaceFile(relPath: string): string {
  return readFileSync(path.join(ROOT, relPath), "utf8");
}

describe("SQL migrations, schema parity, and security invariants", () => {
  it("uses 0007_retention_deletion.sql and removes 0004_retention_deletion.sql", () => {
    const drizzleDir = path.join(ROOT, "drizzle");
    const files = readdirSync(drizzleDir).sort();

    assert.equal(files.includes("0004_retention_deletion.sql"), false);
    assert.equal(files.includes("0004_media_access_policies.sql"), true);
    assert.equal(files.includes("0005_meeting_risks.sql"), true);
    assert.equal(files.includes("0006_webhook_subscriptions.sql"), true);
    assert.equal(files.includes("0007_retention_deletion.sql"), true);

    for (const file of [
      "0000_add_agent_voice.sql",
      "0001_webhook_events.sql",
      "0002_meeting_decision_items.sql",
      "0002_meetings_scheduled_at.sql",
      "0002_preserve_meetings.sql",
      "0003_meeting_tasks.sql",
      "0004_media_access_policies.sql",
      "0005_meeting_risks.sql",
      "0006_webhook_subscriptions.sql",
      "0007_retention_deletion.sql",
    ]) {
      const sql = readWorkspaceFile(path.join("drizzle", file));
      assert.ok(sql.trim().length > 0, `${file} must be non-empty`);
    }
  });

  it("defines partial unique indexes, composite index, and audit immutability trigger in 0007 and schema.ts", () => {
    const migrationSql = readWorkspaceFile("drizzle/0007_retention_deletion.sql");
    const schemaTs = readWorkspaceFile("src/db/schema.ts");

    // 1. Meetings retention columns
    for (const col of [
      "legal_hold",
      "legal_hold_reason",
      "legal_hold_set_at",
      "transcript_purged_at",
      "recording_purged_at",
      "redacted_at",
    ]) {
      assert.ok(migrationSql.includes(col), `0007 missing column ${col}`);
      assert.ok(schemaTs.includes(`"${col}"`), `schema.ts missing column ${col}`);
    }

    // 2. Partial unique index excluding cancelled requests (Finding #6)
    assert.match(
      migrationSql,
      /CREATE UNIQUE INDEX meeting_deletion_requests_idempotency_idx[\s\S]*?WHERE status <> 'cancelled'/i
    );
    assert.match(
      schemaTs,
      /meeting_deletion_requests_idempotency_idx[\s\S]*?where\(sql`[^`]*status[^`]*<> 'cancelled'`\)/
    );

    // 3. Partial unique index preventing simultaneous active deletions (Finding #7)
    assert.match(
      migrationSql,
      /CREATE UNIQUE INDEX meeting_deletion_requests_active_scope_idx[\s\S]*?ON meeting_deletion_requests \(target_meeting_id, scope\)[\s\S]*?WHERE status IN \('pending', 'in_progress'\)/i
    );
    assert.match(
      schemaTs,
      /meeting_deletion_requests_active_scope_idx[\s\S]*?\.on\(table\.targetMeetingId, table\.scope\)[\s\S]*?\.where\(sql`[^`]*IN \('pending', 'in_progress'\)`\)/
    );

    // 4. Composite index on (target_meeting_id, status) (Finding #5)
    assert.match(
      migrationSql,
      /CREATE INDEX meeting_deletion_requests_meeting_status_idx[\s\S]*?ON meeting_deletion_requests \(target_meeting_id, status\)/i
    );
    assert.match(
      schemaTs,
      /meeting_deletion_requests_meeting_status_idx[\s\S]*?\.on\(\s*table\.targetMeetingId,\s*table\.status\s*\)/
    );

    // 5. Audit log immutability & user deletion semantics (Finding #11)
    const auditSectionMatch = migrationSql.match(
      /CREATE TABLE meeting_deletion_audit[\s\S]*?\);/
    );
    assert.ok(auditSectionMatch, "meeting_deletion_audit DDL must exist");
    const auditDdl = auditSectionMatch[0];
    assert.equal(/ON DELETE CASCADE/i.test(auditDdl), false);
    assert.match(
      auditDdl,
      /user_id text REFERENCES "user"\(id\) ON DELETE SET NULL/i
    );
    assert.match(
      migrationSql,
      /CREATE OR REPLACE FUNCTION prevent_meeting_deletion_audit_mutation\(\)/i
    );
    assert.match(
      migrationSql,
      /CREATE TRIGGER prevent_meeting_deletion_audit_mutation_trigger[\s\S]*?BEFORE UPDATE OR DELETE ON meeting_deletion_audit/i
    );
    assert.match(
      migrationSql,
      /IF TG_OP = 'DELETE' THEN[\s\S]*?RAISE EXCEPTION/i
    );
    assert.match(
      migrationSql,
      /NOT EXISTS \(SELECT 1 FROM "user" WHERE id = OLD\.user_id\)/i
    );
  });

  it("enforces store, webhook guard, Inngest registration, and UI invariants", () => {
    const storeTs = readWorkspaceFile("src/modules/retention/server/drizzle-store.ts");
    const guardTs = readWorkspaceFile("src/modules/retention/server/webhook-guard.ts");
    const inngestRouteTs = readWorkspaceFile("src/app/api/inngest/route.ts");
    const settingsUiTs = readWorkspaceFile(
      "src/modules/retention/ui/components/retention-settings-section.tsx"
    );
    const dialogUiTs = readWorkspaceFile(
      "src/modules/retention/ui/components/meeting-deletion-dialog.tsx"
    );
    const meetingIdViewTs = readWorkspaceFile(
      "src/modules/meetings/ui/views/meeting-id-view.tsx"
    );

    assert.match(storeTs, /eq\(meetingDeletionRequests\.userId, input\.userId\)/);
    assert.match(storeTs, /ne\(meetingDeletionRequests\.status, "cancelled"\)/);
    assert.match(storeTs, /eq\(meetings\.legalHold, false\)/);
    assert.match(storeTs, /\.limit\(limit\)/);

    assert.match(guardTs, /isNull\(purgedColumn\)/);
    assert.match(guardTs, /isNull\(meetings\.redactedAt\)/);
    assert.match(guardTs, /notExists\(/);

    assert.match(inngestRouteTs, /meetingsRetentionUserSweep/);

    assert.match(settingsUiTs, /policyQuery\.isError/);
    assert.match(settingsUiTs, /paginateAuditEntries/);

    assert.match(dialogUiTs, /useEffect\(/);
    assert.match(dialogUiTs, /\[open, meetingId\]/);

    assert.match(meetingIdViewTs, /hasTranscript=\{data\.hasTranscript\}/);
    assert.match(meetingIdViewTs, /hasRecording=\{data\.hasRecording\}/);
    assert.equal(existsSync(path.join(ROOT, "drizzle/0004_retention_deletion.sql")), false);
  });
});
