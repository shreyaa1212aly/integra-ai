import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TRPCError } from "@trpc/server";

import {
  addRetryingDeliveryId,
  buildCleanedSlackCallbackUrl,
  formatDestinationSubtitle,
  getOAuthBannerMessage,
  isDeliveryRetrying,
  OAUTH_BANNER_MESSAGES,
  removeRetryingDeliveryId,
} from "@/modules/settings/ui/components/slack-notifications-utils";
import {
  exchangeSlackOAuthCode,
  fetchSlackOAuthChannels,
  revokeSlackOAuthToken,
} from "../slack-api";
import {
  decryptSlackCredentials,
  decryptSlackCredentialsWithKeys,
  encryptSlackCredentials,
  getSlackEncryptionSecret,
  getSlackEncryptionSecrets,
  getSlackOAuthStateSecret,
  resetSlackCryptoWarningsForTest,
} from "../slack-crypto";
import {
  computeUpdatedDestinationFields,
  listSlackOAuthChannelsWithDeps,
  revokeSlackDestinationWithDeps,
  type SlackIntegrationRow,
} from "../slack-destination-service";
import {
  dispatchSlackToDestination,
  emitSlackLifecycleNotificationWith,
  hydrateSlackDispatchEventWith,
  retrySlackDeliveryById,
  type SlackDeliveryRecord,
  type SlackDeliveryStore,
  type SlackDestinationRecord,
} from "../slack-dispatch-core";

const TEST_SECRET = "hardening-test-slack-secret-32-chars-ok";
const VALID_WEBHOOK =
  "https://hooks.slack.com/services/T00000001/B00000002/SecretTokenValue9876";

describe("Inngest payload minimization & server-side hydration (Finding #7)", () => {
  it("strips unredacted summaries, titles, tasks, emails, and tokens before calling inngest.send", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];

    await emitSlackLifecycleNotificationWith(
      async (payload) => {
        sentPayloads.push(payload as unknown as Record<string, unknown>);
      },
      // Simulate a caller passing extra unredacted fields at runtime
      {
        eventType: "meeting.completed",
        userId: "user_1",
        meetingId: "mtg_1",
        lifecycleKey: "hash_abc",
        meetingName: "Private CEO sync with alice@example.com",
        summaryPreview: "Raw summary containing xoxb-999999999-secret",
        followUpTasks: [{ title: "Secret task", priority: "high" }],
      } as unknown as Parameters<typeof emitSlackLifecycleNotificationWith>[1]
    );

    assert.strictEqual(sentPayloads.length, 1);
    assert.deepStrictEqual(sentPayloads[0].data, {
      eventType: "meeting.completed",
      userId: "user_1",
      meetingId: "mtg_1",
      lifecycleKey: "hash_abc",
    });
    const serialized = JSON.stringify(sentPayloads[0]);
    assert.strictEqual(serialized.includes("alice@example.com"), false);
    assert.strictEqual(serialized.includes("xoxb-999999999-secret"), false);
    assert.strictEqual(serialized.includes("Private CEO sync"), false);
    assert.strictEqual(serialized.includes("Secret task"), false);
  });

  it("hydrates meeting & follow-up task context server-side only at dispatch time", async () => {
    const hydrated = await hydrateSlackDispatchEventWith(
      {
        getMeeting: async (meetingId, userId) =>
          meetingId === "mtg_1" && userId === "user_1"
            ? {
                id: "mtg_1",
                name: "Ops Sync",
                scheduledAt: new Date("2026-02-01T10:00:00.000Z"),
                startedAt: new Date("2026-02-01T10:00:00.000Z"),
                endedAt: new Date("2026-02-01T10:25:00.000Z"),
                summary: "Discussed rollout",
              }
            : null,
        getFollowUpTasks: async () => ({
          tasks: [{ title: "Send checklist", priority: "high" }],
          totalCount: 3,
        }),
      },
      {
        eventType: "meeting.follow_up_tasks_generated",
        userId: "user_1",
        meetingId: "mtg_1",
        lifecycleKey: "sumhash",
      }
    );

    assert.ok(hydrated);
    assert.strictEqual(hydrated.meetingName, "Ops Sync");
    assert.strictEqual(hydrated.followUpTaskCount, 3);
    assert.deepStrictEqual(hydrated.followUpTasks, [
      { title: "Send checklist", priority: "high" },
    ]);
  });
});

describe("Atomic retry claim & outbound redirect='error' (Findings #8 & #9)", () => {
  it("prevents duplicate Slack sends when concurrent retries race on a failed delivery", async () => {
    const encrypted = encryptSlackCredentials(
      { authMode: "webhook", webhookUrl: VALID_WEBHOOK },
      TEST_SECRET
    );
    const dest: SlackDestinationRecord = {
      id: "int_1",
      userId: "user_1",
      authMode: "webhook",
      status: "active",
      channelId: null,
      channelName: "#ops",
      maskedDestination: "https://hooks.slack.com/services/.../9876",
      encryptedCredentials: encrypted,
      enabledEvents: ["meeting.created"],
    };
    const delivery: SlackDeliveryRecord = {
      id: "del_race",
      integrationId: "int_1",
      userId: "user_1",
      meetingId: "mtg_1",
      eventType: "meeting.created",
      dedupKey: "dedup_1",
      status: "failed",
      attemptCount: 1,
      httpStatus: 503,
      errorMessage: "Service unavailable",
      eventContext: {
        eventType: "meeting.created",
        userId: "user_1",
        meetingId: "mtg_1",
        meetingName: "Race Test",
      },
      payloadPreview: null,
      lastAttemptAt: new Date(),
      sentAt: null,
    };

    const store: SlackDeliveryStore = {
      async getDestinationById(id) {
        return id === dest.id ? dest : null;
      },
      async claimDelivery() {
        return { claimed: false };
      },
      async claimDeliveryForRetry({ deliveryId, userId, now }) {
        if (
          delivery.id !== deliveryId ||
          delivery.userId !== userId ||
          delivery.status !== "failed"
        ) {
          return null;
        }
        delivery.status = "processing";
        delivery.lastAttemptAt = now;
        return { ...delivery };
      },
      async getDeliveryById(deliveryId, userId) {
        return delivery.id === deliveryId && delivery.userId === userId
          ? { ...delivery }
          : null;
      },
      async getDeliveryByDedupKey() {
        return { ...delivery };
      },
      async markDeliverySent({ attemptCount, httpStatus, now }) {
        delivery.status = "sent";
        delivery.attemptCount = attemptCount;
        delivery.httpStatus = httpStatus;
        delivery.sentAt = now;
      },
      async markDeliveryFailed({ attemptCount, httpStatus, errorMessage, now }) {
        delivery.status = "failed";
        delivery.attemptCount = attemptCount;
        delivery.httpStatus = httpStatus;
        delivery.errorMessage = errorMessage;
        delivery.lastAttemptAt = now;
      },
      async markDeliverySkipped({ errorMessage }) {
        delivery.status = "skipped";
        delivery.errorMessage = errorMessage;
      },
    };

    const fetchInits: Array<RequestInit | undefined> = [];
    const slowFetch = async (_url: string, init?: RequestInit) => {
      fetchInits.push(init);
      await new Promise((r) => setTimeout(r, 25));
      return new Response("ok", { status: 200 });
    };

    const [a, b] = await Promise.all([
      retrySlackDeliveryById({
        store,
        deliveryId: "del_race",
        userId: "user_1",
        encryptionSecret: TEST_SECRET,
        fetchFn: slowFetch,
      }),
      retrySlackDeliveryById({
        store,
        deliveryId: "del_race",
        userId: "user_1",
        encryptionSecret: TEST_SECRET,
        fetchFn: slowFetch,
      }),
    ]);

    assert.strictEqual(fetchInits.length, 1);
    assert.strictEqual(fetchInits[0]?.redirect, "error");
    assert.deepStrictEqual(
      [a.outcome, b.outcome].sort(),
      ["conflict", "sent"]
    );
    assert.strictEqual(delivery.attemptCount, 2);
  });

  it("enforces redirect='error' across chat.postMessage and oauth.v2.access", async () => {
    const encryptedOAuth = encryptSlackCredentials(
      { authMode: "oauth", botToken: "xoxb-oauth-bot-123456" },
      TEST_SECRET
    );
    const dest: SlackDestinationRecord = {
      id: "int_oauth",
      userId: "user_1",
      authMode: "oauth",
      status: "active",
      channelId: "C01234567",
      channelName: "#general",
      maskedDestination: "#general (Acme)",
      encryptedCredentials: encryptedOAuth,
      enabledEvents: ["meeting.created"],
    };

    let delivered = false;
    const store: SlackDeliveryStore = {
      async getDestinationById() {
        return dest;
      },
      async claimDelivery() {
        if (delivered) return { claimed: false };
        delivered = true;
        return { claimed: true, deliveryId: "del_1" };
      },
      async claimDeliveryForRetry() {
        return null;
      },
      async getDeliveryById() {
        return null;
      },
      async getDeliveryByDedupKey() {
        return null;
      },
      async markDeliverySent() {},
      async markDeliveryFailed() {},
      async markDeliverySkipped() {},
    };

    const redirects: Array<RequestRedirect | undefined> = [];
    await dispatchSlackToDestination({
      store,
      destination: dest,
      event: {
        eventType: "meeting.created",
        userId: "user_1",
        meetingId: "mtg_1",
        meetingName: "Sync",
      },
      encryptionSecret: TEST_SECRET,
      fetchFn: async (_url, init) => {
        redirects.push(init?.redirect);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    await exchangeSlackOAuthCode({
      clientId: "cid",
      clientSecret: "csec",
      code: "code_1",
      redirectUri: "https://app.integra.test/api/integrations/slack/callback",
      fetchFn: async (_url, init) => {
        redirects.push(init?.redirect);
        return new Response(
          JSON.stringify({ ok: true, access_token: "xoxb-123" }),
          { status: 200 }
        );
      },
    });

    assert.deepStrictEqual(redirects, ["error", "error"]);
  });
});

describe("Slack API channel pagination, timeouts, errors, and crypto safety (Findings #10, #11, #15, #16)", () => {
  it("paginates conversations.list via next_cursor and enforces maxPages cap", async () => {
    const seenCursors: string[] = [];
    const seenRedirects: Array<RequestRedirect | undefined> = [];

    const channels = await fetchSlackOAuthChannels({
      botToken: "xoxb-test-token",
      maxPages: 2,
      fetchFn: async (url, init) => {
        const parsed = new URL(url);
        const cursor = parsed.searchParams.get("cursor") ?? "";
        seenCursors.push(cursor);
        seenRedirects.push(init?.redirect);

        if (!cursor) {
          return new Response(
            JSON.stringify({
              ok: true,
              channels: [{ id: "C00001", name: "general", is_private: false }],
              response_metadata: { next_cursor: "cursor_page_2" },
            }),
            { status: 200 }
          );
        }

        return new Response(
          JSON.stringify({
            ok: true,
            channels: [{ id: "G00002", name: "eng-private", is_private: true }],
            response_metadata: { next_cursor: "cursor_page_3_ignored" },
          }),
          { status: 200 }
        );
      },
    });

    assert.deepStrictEqual(seenCursors, ["", "cursor_page_2"]);
    assert.deepStrictEqual(seenRedirects, ["error", "error"]);
    assert.deepStrictEqual(channels, [
      { id: "C00001", name: "#general", isPrivate: false },
      { id: "G00002", name: "#eng-private", isPrivate: true },
    ]);
  });

  it("wraps Slack HTTP 200 {ok:false}, AbortError timeouts, network failures, and decryption failures as sanitized TRPCErrors", async () => {
    const encrypted = encryptSlackCredentials(
      { authMode: "oauth", botToken: "xoxb-secret-token-value" },
      TEST_SECRET
    );
    const integration = {
      authMode: "oauth" as const,
      status: "active" as const,
      encryptedCredentials: encrypted,
    };

    // HTTP 200 { ok: false, error: "invalid_auth" }
    await assert.rejects(
      () =>
        listSlackOAuthChannelsWithDeps({
          integration,
          getEncryptionSecrets: () => [TEST_SECRET],
          fetchFn: async () =>
            new Response(JSON.stringify({ ok: false, error: "invalid_auth" }), {
              status: 200,
            }),
        }),
      (err: unknown) =>
        err instanceof TRPCError &&
        err.code === "BAD_GATEWAY" &&
        err.message.includes("invalid_auth")
    );

    // AbortError timeout
    await assert.rejects(
      () =>
        listSlackOAuthChannelsWithDeps({
          integration,
          getEncryptionSecrets: () => [TEST_SECRET],
          timeoutMs: 10,
          fetchFn: async () => {
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          },
        }),
      (err: unknown) =>
        err instanceof TRPCError &&
        err.code === "TIMEOUT" &&
        err.message.includes("timed out")
    );

    // Network failure
    await assert.rejects(
      () =>
        listSlackOAuthChannelsWithDeps({
          integration,
          getEncryptionSecrets: () => [TEST_SECRET],
          fetchFn: async () => {
            throw new Error("ECONNREFUSED https://hooks.slack.com/services/T1/B2/secret");
          },
        }),
      (err: unknown) =>
        err instanceof TRPCError &&
        err.code === "BAD_GATEWAY" &&
        !err.message.includes("secret")
    );

    // Corrupted ciphertext / key mismatch never leaks secret or raw ciphertext
    await assert.rejects(
      () =>
        listSlackOAuthChannelsWithDeps({
          integration: {
            ...integration,
            encryptedCredentials: "v1:AAAA:BBBB:corrupted_payload",
          },
          getEncryptionSecrets: () => [TEST_SECRET],
        }),
      (err: unknown) =>
        err instanceof TRPCError &&
        err.code === "INTERNAL_SERVER_ERROR" &&
        !err.message.includes(TEST_SECRET) &&
        !err.message.includes("corrupted_payload")
    );

    assert.throws(
      () => decryptSlackCredentials("v1:invalid:tag:data", TEST_SECRET),
      (err: unknown) =>
        err instanceof Error &&
        !err.message.includes(TEST_SECRET) &&
        !err.message.includes("Unsupported state")
    );
  });

  it("enforces dedicated SLACK_ENCRYPTION_KEY & SLACK_OAUTH_STATE_SECRET in production and supports key rotation", () => {
    const prevEnv = { ...process.env };
    try {
      resetSlackCryptoWarningsForTest();
      const env = process.env as Record<string, string | undefined>;
      env.NODE_ENV = "production";
      env.BETTER_AUTH_SECRET = "auth-only-secret";
      delete env.SLACK_ENCRYPTION_KEY;
      delete env.SLACK_CREDENTIALS_ENCRYPTION_KEY;
      delete env.SLACK_OAUTH_STATE_SECRET;

      assert.throws(() => getSlackEncryptionSecret());
      assert.throws(() => getSlackOAuthStateSecret());

      // Dev fallback works with explicit warning
      env.NODE_ENV = "development";
      const warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      };
      try {
        assert.strictEqual(getSlackEncryptionSecret(), "auth-only-secret");
        assert.strictEqual(getSlackOAuthStateSecret(), "auth-only-secret");
        assert.strictEqual(warnings.length, 2);
      } finally {
        console.warn = origWarn;
      }

      // Key rotation via SLACK_ENCRYPTION_KEY_PREVIOUS
      env.NODE_ENV = "production";
      env.SLACK_ENCRYPTION_KEY = "new-key-2027";
      env.SLACK_ENCRYPTION_KEY_PREVIOUS = "old-key-2026";
      env.SLACK_OAUTH_STATE_SECRET = "dedicated-oauth-state-secret";

      const oldCipher = encryptSlackCredentials(
        { authMode: "webhook", webhookUrl: VALID_WEBHOOK },
        "old-key-2026"
      );
      const secrets = getSlackEncryptionSecrets();
      assert.deepStrictEqual(secrets, ["new-key-2027", "old-key-2026"]);
      assert.deepStrictEqual(
        decryptSlackCredentialsWithKeys(oldCipher, secrets),
        { authMode: "webhook", webhookUrl: VALID_WEBHOOK }
      );
    } finally {
      process.env = prevEnv;
      resetSlackCryptoWarningsForTest();
    }
  });
});

describe("Revocation, auth.revoke, and maskedDestination reset (Findings #12, #13, #14)", () => {
  it("calls auth.revoke with redirect='error' and revokes locally even when auth.revoke fails", async () => {
    const encryptedOAuth = encryptSlackCredentials(
      { authMode: "oauth", botToken: "xoxb-oauth-revoke-me" },
      TEST_SECRET
    );

    const makeRow = (): SlackIntegrationRow => ({
      id: "int_oauth_1",
      userId: "user_1",
      authMode: "oauth",
      status: "active",
      teamId: "T1",
      teamName: "Acme",
      channelId: "C12345",
      channelName: "#general",
      maskedDestination: "#general (Acme)",
      encryptedCredentials: encryptedOAuth,
      enabledEvents: ["meeting.created"],
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Case 1: auth.revoke succeeds
    let row = makeRow();
    let skippedPending = false;
    const revokeCalls: Array<{ url: string; auth?: string; redirect?: RequestRedirect }> = [];

    const revokedOk = await revokeSlackDestinationWithDeps(
      {
        findActiveIntegration: async () => row,
        markIntegrationRevoked: async (_id, _userId, now) => {
          row = {
            ...row,
            status: "revoked",
            revokedAt: now,
            enabledEvents: [],
            encryptedCredentials: "",
          };
          return row;
        },
        markPendingDeliveriesSkipped: async () => {
          skippedPending = true;
        },
        getEncryptionSecrets: () => [TEST_SECRET],
        fetchFn: async (url, init) => {
          revokeCalls.push({
            url,
            auth: (init?.headers as Record<string, string>)?.Authorization,
            redirect: init?.redirect,
          });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
      { id: "int_oauth_1", userId: "user_1" }
    );

    assert.strictEqual(revokedOk.status, "revoked");
    assert.strictEqual(revokedOk.encryptedCredentials, "");
    assert.strictEqual(skippedPending, true);
    assert.deepStrictEqual(revokeCalls, [
      {
        url: "https://slack.com/api/auth.revoke",
        auth: "Bearer xoxb-oauth-revoke-me",
        redirect: "error",
      },
    ]);

    // Case 2: auth.revoke network failure still clears local credentials & marks revoked
    row = makeRow();
    skippedPending = false;
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const revokedDespiteFailure = await revokeSlackDestinationWithDeps(
        {
          findActiveIntegration: async () => row,
          markIntegrationRevoked: async (_id, _userId, now) => {
            row = {
              ...row,
              status: "revoked",
              revokedAt: now,
              enabledEvents: [],
              encryptedCredentials: "",
            };
            return row;
          },
          markPendingDeliveriesSkipped: async () => {
            skippedPending = true;
          },
          getEncryptionSecrets: () => [TEST_SECRET],
          fetchFn: async () => {
            throw new Error("Slack unreachable");
          },
        },
        { id: "int_oauth_1", userId: "user_1" }
      );

      assert.strictEqual(revokedDespiteFailure.status, "revoked");
      assert.strictEqual(revokedDespiteFailure.encryptedCredentials, "");
      assert.strictEqual(skippedPending, true);
    } finally {
      console.warn = origWarn;
    }

    const directRevokeFail = await revokeSlackOAuthToken({
      botToken: "xoxb-123",
      fetchFn: async () =>
        new Response(JSON.stringify({ ok: false, error: "token_revoked" }), {
          status: 200,
        }),
    });
    assert.strictEqual(directRevokeFail.ok, false);
  });

  it("resets stale maskedDestination when channelName is cleared to null in updateDestination", () => {
    const updated = computeUpdatedDestinationFields(
      {
        authMode: "oauth",
        teamName: "Acme Corp",
        channelId: "C01234567",
        channelName: "#old-channel",
        maskedDestination: "#old-channel (Acme Corp)",
      },
      {
        enabledEvents: ["meeting.created"],
        channelId: null,
        channelName: null,
      }
    );

    assert.strictEqual(updated.channelId, null);
    assert.strictEqual(updated.channelName, null);
    assert.strictEqual(updated.maskedDestination, "Acme Corp (select channel)");
  });
});

describe("Slack UI banner messages, per-row retry tracking, and URL cleanup (Findings #17, #18, #19)", () => {
  it("includes invalid_request, server_error, and unknown fallback OAuth banner messages", () => {
    assert.strictEqual(OAUTH_BANNER_MESSAGES.invalid_request?.type, "error");
    assert.strictEqual(OAUTH_BANNER_MESSAGES.server_error?.type, "error");
    assert.strictEqual(OAUTH_BANNER_MESSAGES.connected?.type, "success");
    assert.strictEqual(OAUTH_BANNER_MESSAGES.invalid_state?.type, "error");
    assert.strictEqual(getOAuthBannerMessage("invalid_request")?.type, "error");
    assert.strictEqual(getOAuthBannerMessage("unexpected_code")?.type, "error");
    assert.strictEqual(getOAuthBannerMessage(undefined), null);
  });

  it("formats destination subtitle without repeating OAuth channel names", () => {
    assert.strictEqual(
      formatDestinationSubtitle({
        authMode: "oauth",
        channelName: "#general",
        maskedDestination: "#general (Acme)",
      }),
      "#general (Acme)"
    );
    assert.strictEqual(
      formatDestinationSubtitle({
        authMode: "oauth",
        channelName: null,
        maskedDestination: "Acme (select channel)",
      }),
      "Acme (select channel)"
    );
    assert.strictEqual(
      formatDestinationSubtitle({
        authMode: "webhook",
        channelName: "#ops",
        maskedDestination: "https://hooks.slack.com/services/.../9876",
      }),
      "#ops · https://hooks.slack.com/services/.../9876"
    );
  });

  it("tracks retry pending state per delivery ID without disabling sibling rows", () => {
    let retrying = new Set<string>();
    retrying = addRetryingDeliveryId(retrying, "del_1");

    assert.strictEqual(isDeliveryRetrying(retrying, "del_1"), true);
    assert.strictEqual(isDeliveryRetrying(retrying, "del_2"), false);

    retrying = removeRetryingDeliveryId(retrying, "del_1");
    assert.strictEqual(isDeliveryRetrying(retrying, "del_1"), false);
  });

  it("cleans up slack query parameter from URL while preserving other query parameters", () => {
    assert.strictEqual(
      buildCleanedSlackCallbackUrl("/settings", "?slack=connected"),
      "/settings"
    );
    assert.strictEqual(
      buildCleanedSlackCallbackUrl("/settings", "?tab=deliveries&slack=invalid_state&page=2"),
      "/settings?tab=deliveries&page=2"
    );
    assert.strictEqual(
      buildCleanedSlackCallbackUrl("/settings", "?tab=deliveries"),
      null
    );
  });
});
