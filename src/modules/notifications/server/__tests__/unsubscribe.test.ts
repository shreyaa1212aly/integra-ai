import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createUnsubscribeToken } from "@/lib/email";
import {
  handleUnsubscribeGet,
  handleUnsubscribePost,
} from "../unsubscribe";

describe("unsubscribe endpoint handlers (#333)", () => {
  const env = { EMAIL_UNSUBSCRIBE_SECRET: "test-unsub-secret" };
  const nowMs = 1_700_000_000_000;

  it("GET renders a POST confirmation form without mutating state", async () => {
    const token = createUnsubscribeToken("user_1", "summary", {
      nowMs,
      ttlMs: 60_000,
      env,
    });

    const response = handleUnsubscribeGet(token, { nowMs: nowMs + 1_000, env });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);

    const html = await response.text();
    assert.match(html, /Confirm unsubscribe/);
    assert.match(html, /<form method="POST"/);
    assert.match(html, /completed meeting summary emails/);
  });

  it("GET rejects missing or invalid tokens with 400", async () => {
    const missing = handleUnsubscribeGet(null, { nowMs, env });
    assert.equal(missing.status, 400);

    const invalid = handleUnsubscribeGet("bad.token", { nowMs, env });
    assert.equal(invalid.status, 400);
  });

  it("POST mutates preferences for valid tokens and supports RFC 8058 JSON and HTML form responses", async () => {
    const mutations: Array<{ userId: string; scope: string }> = [];
    const store = {
      async applyUnsubscribe(params: {
        userId: string;
        scope: string;
        now: Date;
      }) {
        mutations.push({ userId: params.userId, scope: params.scope });
      },
    };

    const token = createUnsubscribeToken("user_2", "risk", {
      nowMs,
      ttlMs: 60_000,
      env,
    });

    const jsonRes = await handleUnsubscribePost(token, {
      store,
      nowMs: nowMs + 1_000,
      env,
    });
    assert.equal(jsonRes.status, 200);
    assert.deepEqual(await jsonRes.json(), {
      unsubscribed: true,
      scope: "risk",
    });

    const htmlRes = await handleUnsubscribePost(token, {
      store,
      acceptHeader: "text/html",
      nowMs: nowMs + 1_000,
      env,
    });
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /You have been unsubscribed from risk alert emails/);

    assert.deepEqual(mutations, [
      { userId: "user_2", scope: "risk" },
      { userId: "user_2", scope: "risk" },
    ]);
  });

  it("POST rejects invalid tokens without mutating state", async () => {
    let called = false;
    const store = {
      async applyUnsubscribe() {
        called = true;
      },
    };

    const res = await handleUnsubscribePost("tampered.token", {
      store,
      nowMs,
      env,
    });
    assert.equal(res.status, 400);
    assert.equal(called, false);
  });
});
