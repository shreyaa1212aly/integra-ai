import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildSignedMediaProxyPath,
  computeUpdatedMediaPolicy,
  DEFAULT_MEDIA_POLICY,
  evaluateMediaAccess,
  redactMeetingMediaFields,
  redactSignedUrlsInText,
  resolveEffectiveMediaPolicy,
  sanitizeMediaAuditEntry,
  signMediaAccessToken,
  validateProviderAssetUrl,
  verifyMediaAccessToken,
  type MeetingMediaPolicy,
} from "../media-access";
import {
  authorizeMediaDownloadWithDeps,
  issueSignedMediaUrlWithDeps,
  type MediaAccessOrchestratorDeps,
  type MeetingMediaRecord,
} from "../media-access-orchestrator";
import { canRetrySummary, SUMMARY_FAILURE_MESSAGE } from "../../utils/summary-processing";

const TEST_SECRET = "test-media-signing-secret-0123456789";
const RECORDING_URL = "https://stream-cdn.example.com/recordings/rec-1.mp4?signature=provider";
const TRANSCRIPT_URL = "https://stream-cdn.example.com/transcripts/tr-1.jsonl?signature=provider";

function createTestHarness(initial?: {
  record?: MeetingMediaRecord | null;
  nowMs?: number;
}) {
  let currentNowMs = initial?.nowMs ?? 1_700_000_000_000;
  let currentRecord: MeetingMediaRecord | null =
    initial && "record" in initial
      ? (initial.record ?? null)
      : {
          meeting: {
            id: "meeting-1",
            userId: "owner-1",
            recordingUrl: RECORDING_URL,
            transcriptUrl: TRANSCRIPT_URL,
          },
          policy: { ...DEFAULT_MEDIA_POLICY },
        };

  const auditLogs: Array<ReturnType<typeof sanitizeMediaAuditEntry>> = [];

  const deps: MediaAccessOrchestratorDeps = {
    loadMeetingRecord: async (meetingId) =>
      currentRecord && currentRecord.meeting.id === meetingId
        ? currentRecord
        : null,
    writeAuditLog: async (entry) => {
      auditLogs.push(entry);
    },
    getSigningSecret: () => TEST_SECRET,
    nowMs: () => currentNowMs,
  };

  return {
    deps,
    auditLogs,
    setNowMs: (next: number) => {
      currentNowMs = next;
    },
    setRecord: (next: MeetingMediaRecord | null) => {
      currentRecord = next;
    },
    updatePolicy: (patch: Parameters<typeof computeUpdatedMediaPolicy>[1]) => {
      if (!currentRecord) return;
      const effective = resolveEffectiveMediaPolicy(currentRecord.policy);
      currentRecord = {
        ...currentRecord,
        policy: computeUpdatedMediaPolicy(
          effective,
          patch,
          new Date(currentNowMs)
        ),
      };
    },
  };
}

describe("provider URL validation and redaction", () => {
  it("accepts valid HTTPS provider URLs and blocks insecure or local hosts", () => {
    assert.deepStrictEqual(validateProviderAssetUrl(RECORDING_URL), {
      ok: true,
      url: RECORDING_URL,
    });

    for (const badUrl of [
      "",
      "   ",
      null,
      "not-a-url",
      "http://stream-cdn.example.com/rec.mp4",
      "https://user:pass@stream-cdn.example.com/rec.mp4",
      "https://localhost/rec.mp4",
      "https://127.0.0.1/rec.mp4",
      "https://100.64.0.1/rec.mp4",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/rec.mp4",
      "https://192.168.1.10/rec.mp4",
      "https://198.18.0.1/rec.mp4",
      "https://[::1]/rec.mp4",
      "https://[fc00::1]/rec.mp4",
      "https://[fd12:3456::1]/rec.mp4",
    ]) {
      assert.strictEqual(validateProviderAssetUrl(badUrl).ok, false);
    }

    // Legitimate domain names beginning with "fc" or "fd" must not be blocked
    // as IPv6 unique-local addresses.
    assert.strictEqual(
      validateProviderAssetUrl("https://fcd.stream-io-cdn.com/rec.mp4").ok,
      true
    );
    assert.strictEqual(
      validateProviderAssetUrl("https://fdc.example.com/tr.jsonl").ok,
      true
    );
  });

  it("redacts stored recording and transcript URLs while keeping availability flags", () => {
    const redacted = redactMeetingMediaFields({
      id: "meeting-1",
      name: "Weekly Sync",
      recordingUrl: RECORDING_URL,
      transcriptUrl: null,
    });

    assert.strictEqual(redacted.recordingUrl, null);
    assert.strictEqual(redacted.transcriptUrl, null);
    assert.strictEqual(redacted.hasRecording, true);
    assert.strictEqual(redacted.hasTranscript, false);
    assert.strictEqual(redacted.name, "Weekly Sync");
  });

  it("supports summary retry checks after transcriptUrl is redacted", () => {
    assert.strictEqual(
      canRetrySummary({
        status: "cancelled",
        summary: SUMMARY_FAILURE_MESSAGE,
        transcriptUrl: null,
        hasTranscript: true,
      }),
      true
    );
    assert.strictEqual(
      canRetrySummary({
        status: "cancelled",
        summary: SUMMARY_FAILURE_MESSAGE,
        transcriptUrl: null,
        hasTranscript: false,
      }),
      false
    );
  });

  it("strips signed tokens and provider URLs from logs and audit metadata", () => {
    const text =
      "Failed fetching https://stream-cdn.example.com/file.mp4?token=secret123&other=1";
    const redacted = redactSignedUrlsInText(text);
    assert.strictEqual(redacted.includes("secret123"), false);
    assert.strictEqual(redacted.includes("stream-cdn.example.com"), false);

    const entry = sanitizeMediaAuditEntry({
      meetingExists: true,
      targetMeetingId: "meeting-1",
      actorUserId: "owner-1",
      assetType: "recording",
      action: "download",
      outcome: "denied",
      denialReason:
        "bad /api/meetings/m1/media/recording?token=abc.def and https://evil.test/x",
      userAgent: "Agent https://example.com/?token=xyz",
    });

    assert.strictEqual(entry.denialReason?.includes("abc.def"), false);
    assert.strictEqual(entry.denialReason?.includes("evil.test"), false);
    assert.strictEqual(entry.userAgent?.includes("xyz"), false);
  });
});

describe("ownership and workspace role evaluation", () => {
  const meeting = {
    id: "meeting-1",
    userId: "owner-1",
    recordingUrl: RECORDING_URL,
    transcriptUrl: TRANSCRIPT_URL,
  };

  it("allows owner and permitted workspace roles for both recordings and transcripts", () => {
    for (const asset of ["recording", "transcript"] as const) {
      const ownerResult = evaluateMediaAccess({
        actorUserId: "owner-1",
        meeting,
        asset,
      });
      assert.strictEqual(ownerResult.allowed, true);

      for (const role of ["admin", "member"] as const) {
        const memberResult = evaluateMediaAccess({
          actorUserId: "member-2",
          meeting,
          asset,
          workspaceRole: role,
        });
        assert.strictEqual(memberResult.allowed, true);
      }
    }
  });

  it("denies unauthenticated users, non-owners without membership, and viewer roles uniformly", () => {
    for (const asset of ["recording", "transcript"] as const) {
      const unauth = evaluateMediaAccess({
        actorUserId: null,
        meeting,
        asset,
      });
      assert.strictEqual(unauth.allowed, false);
      if (!unauth.allowed) {
        assert.strictEqual(unauth.status, 401);
        assert.strictEqual(unauth.reason, "unauthorized");
      }

      const outsider = evaluateMediaAccess({
        actorUserId: "other-user",
        meeting,
        asset,
      });
      assert.strictEqual(outsider.allowed, false);
      if (!outsider.allowed) {
        assert.strictEqual(outsider.status, 403);
        assert.strictEqual(outsider.reason, "forbidden");
      }

      const viewer = evaluateMediaAccess({
        actorUserId: "viewer-user",
        meeting,
        asset,
        workspaceRole: "viewer",
      });
      assert.strictEqual(viewer.allowed, false);
      if (!viewer.allowed) {
        assert.strictEqual(viewer.status, 403);
        assert.strictEqual(viewer.reason, "forbidden");
      }
    }
  });
});

describe("signed token expiry, tampering, and policy versioning", () => {
  it("mints expiring tokens that validate before expiry and fail after expiry", () => {
    const nowMs = 1_700_000_000_000;
    const signed = signMediaAccessToken({
      meetingId: "meeting-1",
      userId: "owner-1",
      asset: "recording",
      policyVersion: 1,
      ttlSeconds: 120,
      secret: TEST_SECRET,
      nowMs,
    });

    const beforeExpiry = verifyMediaAccessToken({
      token: signed.token,
      expectedMeetingId: "meeting-1",
      expectedAsset: "recording",
      expectedUserId: "owner-1",
      currentPolicyVersion: 1,
      secret: TEST_SECRET,
      nowMs: nowMs + 119_000,
    });
    assert.strictEqual(beforeExpiry.valid, true);

    const atExpiry = verifyMediaAccessToken({
      token: signed.token,
      expectedMeetingId: "meeting-1",
      expectedAsset: "recording",
      expectedUserId: "owner-1",
      currentPolicyVersion: 1,
      secret: TEST_SECRET,
      nowMs: nowMs + 120_000,
    });
    assert.strictEqual(atExpiry.valid, false);
    if (!atExpiry.valid) {
      assert.strictEqual(atExpiry.reason, "token_expired");
      assert.strictEqual(atExpiry.tokenId, signed.tokenId);
    }
  });

  it("rejects tampered tokens, wrong meeting/asset, and cross-user reuse", () => {
    const nowMs = 1_700_000_000_000;
    const signed = signMediaAccessToken({
      meetingId: "meeting-1",
      userId: "owner-1",
      asset: "recording",
      policyVersion: 1,
      secret: TEST_SECRET,
      nowMs,
    });

    const tampered = `${signed.token.slice(0, -1)}X`;
    const tamperedRes = verifyMediaAccessToken({
      token: tampered,
      expectedMeetingId: "meeting-1",
      expectedAsset: "recording",
      expectedUserId: "owner-1",
      currentPolicyVersion: 1,
      secret: TEST_SECRET,
      nowMs,
    });
    assert.strictEqual(tamperedRes.valid, false);
    if (!tamperedRes.valid) assert.strictEqual(tamperedRes.reason, "invalid_token");

    const wrongAsset = verifyMediaAccessToken({
      token: signed.token,
      expectedMeetingId: "meeting-1",
      expectedAsset: "transcript",
      expectedUserId: "owner-1",
      currentPolicyVersion: 1,
      secret: TEST_SECRET,
      nowMs,
    });
    assert.strictEqual(wrongAsset.valid, false);
    if (!wrongAsset.valid) assert.strictEqual(wrongAsset.reason, "invalid_token");

    const otherUser = verifyMediaAccessToken({
      token: signed.token,
      expectedMeetingId: "meeting-1",
      expectedAsset: "recording",
      expectedUserId: "attacker-2",
      currentPolicyVersion: 1,
      secret: TEST_SECRET,
      nowMs,
    });
    assert.strictEqual(otherUser.valid, false);
    if (!otherUser.valid) assert.strictEqual(otherUser.reason, "user_mismatch");
  });

  it("invalidates previously minted tokens when meeting policy changes", () => {
    const nowMs = 1_700_000_000_000;
    const initialPolicy: MeetingMediaPolicy = { ...DEFAULT_MEDIA_POLICY };
    const signed = signMediaAccessToken({
      meetingId: "meeting-1",
      userId: "owner-1",
      asset: "recording",
      policyVersion: initialPolicy.policyVersion,
      secret: TEST_SECRET,
      nowMs,
    });

    const disabled = computeUpdatedMediaPolicy(initialPolicy, {
      allowRecording: false,
    });
    const reEnabled = computeUpdatedMediaPolicy(disabled, {
      allowRecording: true,
    });
    assert.strictEqual(reEnabled.policyVersion, 3);

    const reused = verifyMediaAccessToken({
      token: signed.token,
      expectedMeetingId: "meeting-1",
      expectedAsset: "recording",
      expectedUserId: "owner-1",
      currentPolicyVersion: reEnabled.policyVersion,
      secret: TEST_SECRET,
      nowMs,
    });
    assert.strictEqual(reused.valid, false);
    if (!reused.valid) assert.strictEqual(reused.reason, "policy_changed");
  });
});

describe("end-to-end orchestration and audit logs", () => {
  it("issues proxy URLs without exposing raw provider URLs and audits every step", async () => {
    const harness = createTestHarness();

    const issued = await issueSignedMediaUrlWithDeps(harness.deps, {
      meetingId: "meeting-1",
      actorUserId: "owner-1",
      asset: "recording",
      download: true,
      context: { ipAddress: "203.0.113.10", userAgent: "Mozilla/5.0" },
    });

    assert.strictEqual(issued.ok, true);
    if (!issued.ok) return;

    assert.ok(issued.url.startsWith("/api/meetings/meeting-1/media/recording?"));
    assert.strictEqual(issued.url.includes("stream-cdn.example.com"), false);
    assert.strictEqual(issued.url.includes("download=1"), true);

    const token = new URL(`https://app.local${issued.url}`).searchParams.get("token");
    assert.ok(token);

    const download = await authorizeMediaDownloadWithDeps(harness.deps, {
      meetingId: "meeting-1",
      asset: "recording",
      actorUserId: "owner-1",
      token,
      context: { ipAddress: "203.0.113.10", userAgent: "Mozilla/5.0" },
    });

    assert.strictEqual(download.ok, true);
    if (download.ok) {
      assert.strictEqual(download.providerUrl, RECORDING_URL);
      assert.strictEqual(download.tokenId, issued.tokenId);
    }

    assert.strictEqual(harness.auditLogs.length, 2);
    assert.deepStrictEqual(
      harness.auditLogs.map((entry) => ({
        action: entry.action,
        outcome: entry.outcome,
        assetType: entry.assetType,
        tokenId: entry.tokenId,
        denialReason: entry.denialReason,
      })),
      [
        {
          action: "issue_url",
          outcome: "allowed",
          assetType: "recording",
          tokenId: issued.tokenId,
          denialReason: null,
        },
        {
          action: "download",
          outcome: "allowed",
          assetType: "recording",
          tokenId: issued.tokenId,
          denialReason: null,
        },
      ]
    );

    const serializedLogs = JSON.stringify(harness.auditLogs);
    assert.strictEqual(serializedLogs.includes(token!), false);
    assert.strictEqual(serializedLogs.includes("stream-cdn.example.com"), false);
  });

  it("denies and audits revoked, expired, non-owner, missing-asset, and deleted-meeting attempts", async () => {
    const harness = createTestHarness();

    const issued = await issueSignedMediaUrlWithDeps(harness.deps, {
      meetingId: "meeting-1",
      actorUserId: "owner-1",
      asset: "transcript",
    });
    assert.strictEqual(issued.ok, true);
    if (!issued.ok) return;
    const token = new URL(`https://app.local${issued.url}`).searchParams.get("token");

    // 1. Unauthenticated direct download
    const unauth = await authorizeMediaDownloadWithDeps(harness.deps, {
      meetingId: "meeting-1",
      asset: "transcript",
      actorUserId: null,
      token,
    });
    assert.strictEqual(unauth.ok, false);
    if (!unauth.ok) assert.strictEqual(unauth.status, 401);

    // 2. Non-owner attempt
    const nonOwner = await authorizeMediaDownloadWithDeps(harness.deps, {
      meetingId: "meeting-1",
      asset: "transcript",
      actorUserId: "other-user",
      token,
    });
    assert.strictEqual(nonOwner.ok, false);
    if (!nonOwner.ok) assert.strictEqual(nonOwner.reason, "forbidden");

    // 3. Revoked policy denies access and old token cannot be reused even after restore
    harness.updatePolicy({ revoked: true });
    const revokedDownload = await authorizeMediaDownloadWithDeps(harness.deps, {
      meetingId: "meeting-1",
      asset: "transcript",
      actorUserId: "owner-1",
      token,
    });
    assert.strictEqual(revokedDownload.ok, false);
    if (!revokedDownload.ok) assert.strictEqual(revokedDownload.reason, "policy_revoked");

    harness.updatePolicy({ revoked: false });
    const reusedAfterRestore = await authorizeMediaDownloadWithDeps(harness.deps, {
      meetingId: "meeting-1",
      asset: "transcript",
      actorUserId: "owner-1",
      token,
    });
    assert.strictEqual(reusedAfterRestore.ok, false);
    if (!reusedAfterRestore.ok) {
      assert.strictEqual(reusedAfterRestore.reason, "policy_changed");
    }

    // 4. Fresh link expires after TTL
    const fresh = await issueSignedMediaUrlWithDeps(harness.deps, {
      meetingId: "meeting-1",
      actorUserId: "owner-1",
      asset: "transcript",
    });
    assert.strictEqual(fresh.ok, true);
    if (!fresh.ok) return;
    const freshToken = new URL(`https://app.local${fresh.url}`).searchParams.get("token");

    harness.setNowMs(1_700_000_000_000 + 301_000);
    const expiredDownload = await authorizeMediaDownloadWithDeps(harness.deps, {
      meetingId: "meeting-1",
      asset: "transcript",
      actorUserId: "owner-1",
      token: freshToken,
    });
    assert.strictEqual(expiredDownload.ok, false);
    if (!expiredDownload.ok) assert.strictEqual(expiredDownload.reason, "token_expired");

    // 5. Missing asset produces clear 404 state
    harness.setRecord({
      meeting: {
        id: "meeting-1",
        userId: "owner-1",
        recordingUrl: null,
        transcriptUrl: null,
      },
      policy: { ...DEFAULT_MEDIA_POLICY },
    });
    const missing = await issueSignedMediaUrlWithDeps(harness.deps, {
      meetingId: "meeting-1",
      actorUserId: "owner-1",
      asset: "recording",
    });
    assert.strictEqual(missing.ok, false);
    if (!missing.ok) {
      assert.strictEqual(missing.status, 404);
      assert.strictEqual(missing.reason, "asset_missing");
    }

    // 6. Deleted meeting denies access and keeps targetMeetingId in audit log
    harness.setRecord(null);
    const deleted = await authorizeMediaDownloadWithDeps(harness.deps, {
      meetingId: "meeting-1",
      asset: "transcript",
      actorUserId: "owner-1",
      token: freshToken,
    });
    assert.strictEqual(deleted.ok, false);
    if (!deleted.ok) {
      assert.strictEqual(deleted.status, 404);
      assert.strictEqual(deleted.reason, "meeting_not_found");
    }

    const lastAudit = harness.auditLogs.at(-1);
    assert.strictEqual(lastAudit?.meetingId, null);
    assert.strictEqual(lastAudit?.targetMeetingId, "meeting-1");
    assert.strictEqual(lastAudit?.outcome, "denied");
    assert.strictEqual(lastAudit?.denialReason, "meeting_not_found");
  });

  it("builds expected signed proxy paths", () => {
    assert.strictEqual(
      buildSignedMediaProxyPath("meet/1", "recording", "tok.sig"),
      "/api/meetings/meet%2F1/media/recording?token=tok.sig"
    );
    assert.strictEqual(
      buildSignedMediaProxyPath("meet-1", "transcript", "tok.sig", {
        download: true,
      }),
      "/api/meetings/meet-1/media/transcript?token=tok.sig&download=1"
    );
  });
});
