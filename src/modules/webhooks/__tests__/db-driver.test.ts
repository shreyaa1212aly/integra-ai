import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { neonConfig, Pool } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";

import { configureNeonServerless, db } from "@/db";
import { webhookSubscriptions } from "@/db/schema";

describe("Neon serverless driver Node 20/22+ compatibility", () => {
  it("exposes working transaction support on exported db", () => {
    assert.equal(typeof db.transaction, "function");
  });

  it("configures ws fallback on Node 20 (undefined global WebSocket) and preserves HTTP fetch for standalone queries", async (t) => {
    const prevWebSocketConstructor = neonConfig.webSocketConstructor;
    const prevPoolQueryViaFetch = neonConfig.poolQueryViaFetch;
    const prevFetchFunction = neonConfig.fetchFunction;

    t.after(() => {
      neonConfig.webSocketConstructor = prevWebSocketConstructor;
      neonConfig.poolQueryViaFetch = prevPoolQueryViaFetch;
      neonConfig.fetchFunction = prevFetchFunction;
    });

    // Simulate Node 20 where globalThis.WebSocket is undefined.
    let wsConstructedUrls: string[] = [];
    class FakeWebSocket {
      constructor(url: string) {
        wsConstructedUrls.push(url);
        throw new Error("fake-ws-abort");
      }
      addEventListener() {}
    }

    configureNeonServerless({
      globalWebSocket: undefined,
      fallbackWebSocket:
        FakeWebSocket as unknown as typeof neonConfig.webSocketConstructor,
    });

    assert.equal(neonConfig.poolQueryViaFetch, true);
    assert.equal(
      neonConfig.webSocketConstructor,
      FakeWebSocket as unknown as typeof neonConfig.webSocketConstructor
    );

    // Default ws package is used automatically when fallbackWebSocket is omitted on Node 20.
    configureNeonServerless({ globalWebSocket: undefined });
    assert.equal(typeof neonConfig.webSocketConstructor, "function");

    // Re-apply FakeWebSocket and verify standalone queries route via HTTP fetch,
    // while transactions attempt WebSocket using webSocketConstructor (not ReferenceError).
    configureNeonServerless({
      globalWebSocket: undefined,
      fallbackWebSocket:
        FakeWebSocket as unknown as typeof neonConfig.webSocketConstructor,
    });

    let fetchCalledUrl: string | null = null;
    neonConfig.fetchFunction = async (url: string) => {
      fetchCalledUrl = url;
      return new Response(
        JSON.stringify({ fields: [], rows: [], rowCount: 0, command: "SELECT" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const pool = new Pool({
      connectionString:
        "postgresql://user:pass@ep-audit.us-east-2.aws.neon.tech/neondb?sslmode=require",
    });
    t.after(() => pool.end().catch(() => {}));
    const testDb = drizzle(pool);

    // Standalone query uses HTTP fetch (`poolQueryViaFetch: true`).
    const rows = await testDb.select({ id: webhookSubscriptions.id }).from(webhookSubscriptions);
    assert.deepEqual(rows, []);
    assert.equal(fetchCalledUrl, "https://api.us-east-2.aws.neon.tech/sql");
    assert.equal(wsConstructedUrls.length, 0);

    // Transaction uses WebSocket constructor (does not throw "No transactions support in neon-http driver").
    wsConstructedUrls = [];
    await assert.rejects(
      testDb.transaction(async (tx) => {
        await tx.select({ id: webhookSubscriptions.id }).from(webhookSubscriptions);
      }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.doesNotMatch(msg, /No transactions support in neon-http driver/i);
        assert.doesNotMatch(msg, /WebSocket is not defined/i);
        return true;
      }
    );
    assert.ok(wsConstructedUrls.length >= 1);
    assert.match(wsConstructedUrls[0], /^wss:\/\/ep-audit\.us-east-2\.aws\.neon\.tech\/v2/);

    // Simulate Node 22+ where native global WebSocket exists.
    configureNeonServerless({ globalWebSocket: FakeWebSocket });
    assert.equal(neonConfig.poolQueryViaFetch, true);
    assert.equal(neonConfig.webSocketConstructor, undefined);
  });
});
