import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";

const DRIZZLE_DIR = join(process.cwd(), "drizzle");
const MIGRATION_FILE = join(DRIZZLE_DIR, "0006_webhook_subscriptions.sql");
const SCHEMA_FILE = join(process.cwd(), "src", "db", "schema.ts");

describe("webhook migration alignment and constraints", () => {
  it("uses unique prefix 0006 after 0005 without colliding with 0004", async () => {
    const entries = await readdir(DRIZZLE_DIR);
    const sqlFiles = entries.filter((name) => name.endsWith(".sql")).sort();

    assert.equal(existsSync(join(DRIZZLE_DIR, "0004_webhook_subscriptions.sql")), false);
    assert.ok(sqlFiles.includes("0004_media_access_policies.sql"));
    assert.ok(sqlFiles.includes("0005_meeting_risks.sql"));
    assert.ok(sqlFiles.includes("0006_webhook_subscriptions.sql"));
    assert.equal(
      sqlFiles.filter((name) => name.startsWith("0006_")).length,
      1
    );
  });

  it("defines partial unique index for one active secret per subscription and locked_at column", async () => {
    const [sql, schema] = await Promise.all([
      readFile(MIGRATION_FILE, "utf8"),
      readFile(SCHEMA_FILE, "utf8"),
    ]);

    assert.match(
      sql,
      /CREATE UNIQUE INDEX "webhook_subscription_secrets_one_active_idx"\s+ON "webhook_subscription_secrets" \("subscription_id"\)\s+WHERE "is_active" = true;/i
    );
    assert.match(sql, /"locked_at" timestamp,/i);
    assert.match(
      sql,
      /CREATE INDEX "webhook_deliveries_status_locked_idx"\s+ON "webhook_deliveries" \("status", "locked_at"\);/i
    );

    assert.match(schema, /webhook_subscription_secrets_one_active_idx/);
    assert.match(schema, /lockedAt:\s*timestamp\("locked_at"\)/);
    assert.match(schema, /webhook_deliveries_status_locked_idx/);
  });
});
