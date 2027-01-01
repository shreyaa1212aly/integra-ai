import { describe, it } from "node:test";
import assert from "node:assert";

import {
  applyConservativeSeverity,
  buildRiskDedupKey,
  buildRiskUpdate,
  containsDisallowedJudgment,
  DEFAULT_RISK_ALERT_PREFERENCES,
  evaluatePostMeetingRiskAlert,
  extractAndStoreRisks,
  filterNewRisks,
  hasRiskAccess,
  mapRiskEvidenceToTranscript,
  parseRiskExtraction,
  persistPostMeetingRiskAlert,
  prepareAndDedupeRisks,
  reconcileMeetingRiskAlerts,
  reconcileRiskAlert,
  resolveRiskOwner,
  type AlertCandidateRisk,
  type StoredRiskAlertRecord,
  type TranscriptSegment,
} from "../risk-detection";

const SAMPLE_TRANSCRIPT: TranscriptSegment[] = [
  {
    speaker_id: "user-1",
    text: "We are still blocked waiting on the security review from infra before we can deploy to production.",
    start_ts: 15_000,
    stop_ts: 22_000,
  },
  {
    speaker_id: "user-2",
    text: "Also nobody has taken ownership of the billing migration script yet.",
    start_ts: 48_500,
    stop_ts: 54_000,
  },
  {
    speaker_id: "user-1",
    text: "This is the third standup where the staging database timeouts came up.",
    start_ts: 92_000,
    stop_ts: 98_000,
  },
  {
    speaker_id: "user-2",
    text: "If QA finishes late on Thursday, Friday's release window is at risk.",
    start_ts: 125_000,
    stop_ts: 132_000,
  },
];

describe("parseRiskExtraction", () => {
  it("accepts typed risks across all supported categories", () => {
    const risks = parseRiskExtraction(
      JSON.stringify({
        risks: [
          {
            category: "blocker",
            severity: "high",
            title: "Production deploy blocked on infra security review",
            description: "Deployment cannot proceed until sign-off.",
            ownerName: "Ada Lovelace",
            sourceEvidence: "blocked waiting on the security review from infra",
            sourceTimestampMs: 15_000,
            confidence: 0.91,
          },
          {
            category: "owner_gap",
            severity: "medium",
            title: "Billing migration script has no assigned owner",
            sourceEvidence: "nobody has taken ownership of the billing migration script",
            confidence: 0.84,
          },
        ],
      })
    );

    assert.strictEqual(risks.length, 2);
    assert.strictEqual(risks[0].category, "blocker");
    assert.strictEqual(risks[1].category, "owner_gap");
    assert.strictEqual(risks[1].sourceTimestampMs, undefined);
  });

  it("accepts json wrapped in markdown fences", () => {
    const risks = parseRiskExtraction(
      '```json\n{"risks":[{"category":"delivery_risk","severity":"medium","title":"Friday release at risk","sourceEvidence":"Friday\'s release window is at risk","confidence":0.75}]}\n```'
    );
    assert.strictEqual(risks.length, 1);
    assert.strictEqual(risks[0].severity, "medium");
  });

  it("rejects malformed json, unknown categories, missing evidence, and invalid confidence", () => {
    assert.throws(() => parseRiskExtraction("not json"));
    assert.throws(() =>
      parseRiskExtraction(
        JSON.stringify({
          risks: [
            {
              category: "sentiment",
              severity: "high",
              title: "Team morale low",
              sourceEvidence: "some quote",
              confidence: 0.8,
            },
          ],
        })
      )
    );
    assert.throws(() =>
      parseRiskExtraction(
        JSON.stringify({
          risks: [
            {
              category: "blocker",
              severity: "high",
              title: "Missing evidence",
              sourceEvidence: "   ",
              confidence: 0.8,
            },
          ],
        })
      )
    );
    assert.throws(() =>
      parseRiskExtraction(
        JSON.stringify({
          risks: [
            {
              category: "blocker",
              severity: "high",
              title: "Out of bounds confidence",
              sourceEvidence: "blocked waiting on the security review",
              confidence: 1.4,
            },
          ],
        })
      )
    );
  });
});

describe("evidence mapping", () => {
  it("maps exact transcript quotes and snaps sourceTimestampMs to the matching segment", () => {
    const match = mapRiskEvidenceToTranscript(
      {
        sourceEvidence: "blocked waiting on the security review from infra",
        sourceTimestampMs: 14_500,
      },
      SAMPLE_TRANSCRIPT
    );

    assert.ok(match);
    assert.strictEqual(match.sourceTimestampMs, 15_000);
  });

  it("maps quotes across adjacent segments when punctuation or phrasing differs slightly", () => {
    const match = mapRiskEvidenceToTranscript(
      {
        sourceEvidence:
          "nobody has taken ownership of the billing migration script third standup staging database",
        sourceTimestampMs: null,
      },
      SAMPLE_TRANSCRIPT
    );

    assert.ok(match);
    assert.strictEqual(match.sourceTimestampMs, 48_500);
  });

  it("rejects hallucinated quotes that are not supported by the transcript", () => {
    const match = mapRiskEvidenceToTranscript(
      {
        sourceEvidence:
          "The VP of sales threatened to cancel the enterprise contract immediately.",
        sourceTimestampMs: 30_000,
      },
      SAMPLE_TRANSCRIPT
    );

    assert.strictEqual(match, null);
  });

  it("breaks exact quote ties using the closest hint timestamp", () => {
    const repeatedTranscript: TranscriptSegment[] = [
      { text: "We still need API approval.", start_ts: 10_000 },
      { text: "We still need API approval.", start_ts: 80_000 },
    ];
    const match = mapRiskEvidenceToTranscript(
      {
        sourceEvidence: "We still need API approval.",
        sourceTimestampMs: 79_500,
      },
      repeatedTranscript
    );

    assert.ok(match);
    assert.strictEqual(match.sourceTimestampMs, 80_000);
  });
});

describe("conservative severity and non-judgment guards", () => {
  it("downgrades critical severity when confidence is below threshold or category is owner_gap", () => {
    assert.strictEqual(
      applyConservativeSeverity("critical", 0.65, "blocker"),
      "high"
    );
    assert.strictEqual(
      applyConservativeSeverity("critical", 0.95, "owner_gap"),
      "high"
    );
    assert.strictEqual(
      applyConservativeSeverity("critical", 0.9, "blocker"),
      "critical"
    );
  });

  it("flags personal performance and sentiment judgments", () => {
    assert.strictEqual(
      containsDisallowedJudgment("Engineer was lazy on migration", null),
      true
    );
    assert.strictEqual(
      containsDisallowedJudgment(
        "Unassigned migration",
        "Owner appeared underperforming and unprofessional."
      ),
      true
    );
    assert.strictEqual(
      containsDisallowedJudgment(
        "Staging database timeouts recurring across standups",
        "Repeated operational concern with no fix deployed yet."
      ),
      false
    );
  });

  it("filters out ungrounded, low-confidence, and judgmental findings during preparation", () => {
    const prepared = prepareAndDedupeRisks(
      [
        {
          category: "blocker",
          severity: "critical",
          title: "Production deploy blocked on infra security review",
          sourceEvidence: "blocked waiting on the security review from infra",
          confidence: 0.65,
        },
        {
          category: "delivery_risk",
          severity: "low",
          title: "Very weak speculative signal",
          sourceEvidence: "Friday's release window is at risk",
          confidence: 0.2,
        },
        {
          category: "delivery_risk",
          severity: "high",
          title: "QA team is lazy and underperforming",
          sourceEvidence: "Friday's release window is at risk",
          confidence: 0.9,
        },
        {
          category: "delivery_risk",
          severity: "high",
          title: "Hallucinated vendor outage",
          sourceEvidence: "Cloudflare went completely down for five hours",
          confidence: 0.95,
        },
      ],
      SAMPLE_TRANSCRIPT
    );

    assert.strictEqual(prepared.length, 1);
    assert.strictEqual(prepared[0].severity, "high");
    assert.strictEqual(prepared[0].sourceTimestampMs, 15_000);
  });
});

describe("deduplication and reprocessing", () => {
  it("deduplicates near-identical findings within a batch by keeping highest confidence", () => {
    const prepared = prepareAndDedupeRisks(
      [
        {
          category: "owner_gap",
          severity: "medium",
          title: "Billing migration script has no owner.",
          sourceEvidence: "nobody has taken ownership of the billing migration script",
          confidence: 0.6,
        },
        {
          category: "owner_gap",
          severity: "medium",
          title: "billing migration script has no owner",
          sourceEvidence: "nobody has taken ownership of the billing migration script",
          confidence: 0.88,
        },
      ],
      SAMPLE_TRANSCRIPT
    );

    assert.strictEqual(prepared.length, 1);
    assert.strictEqual(prepared[0].confidence, 0.88);
  });

  it("produces no new findings when reprocessing the same meeting", () => {
    const initial = prepareAndDedupeRisks(
      [
        {
          category: "blocker",
          severity: "high",
          title: "Production deploy blocked on infra security review",
          sourceEvidence: "blocked waiting on the security review from infra",
          confidence: 0.9,
        },
        {
          category: "repeated_concern",
          severity: "medium",
          title: "Staging database timeouts reported in three standups",
          sourceEvidence: "third standup where the staging database timeouts came up",
          confidence: 0.82,
        },
      ],
      SAMPLE_TRANSCRIPT
    );
    const existingKeys = initial.map((risk) => risk.dedupKey);

    assert.deepStrictEqual(filterNewRisks(initial, existingKeys), []);

    const reprocessed = prepareAndDedupeRisks(
      [
        {
          category: "blocker",
          severity: "high",
          title: "Production deploy blocked on infra security review!",
          sourceEvidence: "blocked waiting on the security review from infra",
          confidence: 0.92,
        },
        {
          category: "delivery_risk",
          severity: "high",
          title: "Friday release window depends on Thursday QA completion",
          sourceEvidence: "Friday's release window is at risk",
          confidence: 0.81,
        },
      ],
      SAMPLE_TRANSCRIPT
    );

    const fresh = filterNewRisks(reprocessed, existingKeys);
    assert.strictEqual(fresh.length, 1);
    assert.strictEqual(fresh[0].category, "delivery_risk");
  });
});

describe("resolution, dismissal, and edits", () => {
  const base = {
    category: "blocker" as const,
    severity: "high" as const,
    status: "open" as const,
    title: "Production deploy blocked on infra security review",
    description: null,
    ownerName: null,
    ownerUserId: null,
    resolvedAt: null,
    dismissedAt: null,
  };
  const now = new Date("2026-12-28T12:00:00.000Z");

  it("stamps resolvedAt on resolve, dismissedAt on dismiss, and clears both on reopen", () => {
    const resolved = buildRiskUpdate(base, { status: "resolved" }, now);
    assert.strictEqual(resolved.status, "resolved");
    assert.strictEqual(resolved.resolvedAt, now);
    assert.strictEqual(resolved.dismissedAt, null);

    const dismissed = buildRiskUpdate(
      { ...base, status: "resolved", resolvedAt: now },
      { status: "dismissed" },
      now
    );
    assert.strictEqual(dismissed.status, "dismissed");
    assert.strictEqual(dismissed.resolvedAt, null);
    assert.strictEqual(dismissed.dismissedAt, now);

    const reopened = buildRiskUpdate(
      { ...base, status: "dismissed", dismissedAt: now },
      { status: "open" },
      now
    );
    assert.strictEqual(reopened.status, "open");
    assert.strictEqual(reopened.resolvedAt, null);
    assert.strictEqual(reopened.dismissedAt, null);
  });

  it("recomputes dedupKey and normalizes owner fields on edit", () => {
    const updated = buildRiskUpdate(
      { ...base, ownerName: "Ada", ownerUserId: "user-1" },
      {
        category: "delivery_risk",
        severity: "medium",
        title: "  Infra review delaying release  ",
        ownerName: "   ",
        ownerUserId: null,
      },
      now
    );

    assert.strictEqual(updated.category, "delivery_risk");
    assert.strictEqual(updated.severity, "medium");
    assert.strictEqual(updated.title, "Infra review delaying release");
    assert.strictEqual(updated.ownerName, null);
    assert.strictEqual(updated.ownerUserId, null);
    assert.strictEqual(
      updated.dedupKey,
      buildRiskDedupKey("delivery_risk", "Infra review delaying release")
    );
  });
});

describe("owner resolution and workspace access control", () => {
  const candidates = [
    { id: "user-1", name: "Ada Lovelace", email: "ada@example.com" },
    { id: "user-2", name: "Grace Hopper", email: "grace@example.com" },
    { id: "user-3", name: "Grace Hopper", email: "grace2@example.com" },
  ];

  it("links only unambiguous exact participant matches", () => {
    assert.strictEqual(
      resolveRiskOwner("ada lovelace", candidates)?.id,
      "user-1"
    );
    assert.strictEqual(
      resolveRiskOwner("GRACE@example.com", candidates)?.id,
      "user-2"
    );
    assert.strictEqual(resolveRiskOwner("Grace Hopper", candidates), null);
    assert.strictEqual(resolveRiskOwner("Unknown Person", candidates), null);
  });

  it("enforces strict user/workspace ownership scoping", () => {
    assert.strictEqual(hasRiskAccess("user-1", "user-1"), true);
    assert.strictEqual(hasRiskAccess("user-1", "user-2"), false);
    assert.strictEqual(hasRiskAccess(null, "user-1"), false);
    assert.strictEqual(hasRiskAccess("user-1", undefined), false);
  });
});

describe("post-meeting alert evaluation", () => {
  const risks = [
    {
      id: "risk-1",
      category: "blocker" as const,
      severity: "high" as const,
      title: "Production deploy blocked on infra security review",
      confidence: 0.9,
      status: "open" as const,
    },
    {
      id: "risk-2",
      category: "owner_gap" as const,
      severity: "medium" as const,
      title: "Billing migration script has no owner",
      confidence: 0.85,
      status: "open" as const,
    },
    {
      id: "risk-3",
      category: "delivery_risk" as const,
      severity: "critical" as const,
      title: "Low-confidence edge risk",
      confidence: 0.45,
      status: "open" as const,
    },
  ];

  it("filters risks by severity, confidence, and category preferences", () => {
    const alert = evaluatePostMeetingRiskAlert(
      risks,
      DEFAULT_RISK_ALERT_PREFERENCES,
      "Sprint Sync"
    );

    assert.ok(alert);
    assert.strictEqual(alert.highestSeverity, "high");
    assert.strictEqual(alert.riskCount, 1);
    assert.deepStrictEqual(alert.riskIds, ["risk-1"]);
    assert.ok(alert.summary.includes("Sprint Sync"));
  });

  it("returns null when alerts are disabled or no risk passes threshold", () => {
    assert.strictEqual(
      evaluatePostMeetingRiskAlert(
        risks,
        { ...DEFAULT_RISK_ALERT_PREFERENCES, enabled: false },
        "Sprint Sync"
      ),
      null
    );
    assert.strictEqual(
      evaluatePostMeetingRiskAlert(
        risks,
        { ...DEFAULT_RISK_ALERT_PREFERENCES, inAppEnabled: false },
        "Sprint Sync"
      ),
      null
    );
    assert.strictEqual(
      evaluatePostMeetingRiskAlert(
        risks,
        { ...DEFAULT_RISK_ALERT_PREFERENCES, categories: ["repeated_concern"] },
        "Sprint Sync"
      ),
      null
    );
  });

  it("produces deterministic dedupKeys so alert creation is idempotent on reprocessing", () => {
    const first = evaluatePostMeetingRiskAlert(
      risks,
      { ...DEFAULT_RISK_ALERT_PREFERENCES, minSeverity: "medium" },
      "Sprint Sync"
    );
    const second = evaluatePostMeetingRiskAlert(
      [...risks].reverse(),
      { ...DEFAULT_RISK_ALERT_PREFERENCES, minSeverity: "medium" },
      "Sprint Sync"
    );

    assert.ok(first && second);
    assert.strictEqual(first.dedupKey, second.dedupKey);
    assert.deepStrictEqual(first.riskIds, ["risk-1", "risk-2"]);
  });
});

describe("extractAndStoreRisks provider failure isolation", () => {
  it("stores evidence-verified risks and reports alert status", async () => {
    let storedCount = 0;
    const outcome = await extractAndStoreRisks({
      transcript: SAMPLE_TRANSCRIPT,
      extract: async () =>
        JSON.stringify({
          risks: [
            {
              category: "blocker",
              severity: "high",
              title: "Production deploy blocked on infra security review",
              sourceEvidence: "blocked waiting on the security review from infra",
              confidence: 0.9,
            },
          ],
        }),
      store: async (prepared) => {
        storedCount = prepared.length;
        return { storedCount: prepared.length, alertCreated: true };
      },
    });

    assert.strictEqual(storedCount, 1);
    assert.deepStrictEqual(outcome, {
      stored: 1,
      alertCreated: true,
      failed: false,
    });
  });

  it("never throws when provider fails, returns malformed JSON, or storage errors", async () => {
    const errors: unknown[] = [];

    const providerFailure = await extractAndStoreRisks({
      transcript: SAMPLE_TRANSCRIPT,
      extract: async () => {
        throw new Error("OpenAI rate limit");
      },
      store: async () => {
        throw new Error("should not reach store");
      },
      onError: (err) => errors.push(err),
    });
    assert.deepStrictEqual(providerFailure, {
      stored: 0,
      alertCreated: false,
      failed: true,
    });
    assert.strictEqual(errors.length, 1);

    const malformed = await extractAndStoreRisks({
      transcript: SAMPLE_TRANSCRIPT,
      extract: async () => "not valid json",
      store: async () => ({ storedCount: 0, alertCreated: false }),
    });
    assert.deepStrictEqual(malformed, {
      stored: 0,
      alertCreated: false,
      failed: true,
    });

    const dbFailure = await extractAndStoreRisks({
      transcript: SAMPLE_TRANSCRIPT,
      extract: async () =>
        JSON.stringify({
          risks: [
            {
              category: "blocker",
              severity: "high",
              title: "Production deploy blocked on infra security review",
              sourceEvidence: "blocked waiting on the security review from infra",
              confidence: 0.9,
            },
          ],
        }),
      store: async () => {
        throw new Error("DB connection lost");
      },
    });
    assert.deepStrictEqual(dbFailure, {
      stored: 0,
      alertCreated: false,
      failed: true,
    });
  });

  it("skips extraction cleanly on empty transcripts", async () => {
    let extractCalled = false;
    const outcome = await extractAndStoreRisks({
      transcript: [],
      extract: async () => {
        extractCalled = true;
        return '{"risks":[]}';
      },
      store: async () => ({ storedCount: 0, alertCreated: false }),
    });

    assert.strictEqual(extractCalled, false);
    assert.deepStrictEqual(outcome, {
      stored: 0,
      alertCreated: false,
      failed: false,
    });
  });
});

describe("evaluatePostMeetingRiskAlert digestOnly support", () => {
  const digestCandidates = [
    {
      id: "risk-1",
      category: "blocker" as const,
      severity: "critical" as const,
      title: "Production database migrations blocked",
      confidence: 0.94,
      status: "open" as const,
    },
    {
      id: "risk-2",
      category: "owner_gap" as const,
      severity: "high" as const,
      title: "Billing reconciliation has no owner",
      confidence: 0.85,
      status: "open" as const,
    },
  ];

  it("produces immediate deliveryMode when digestOnly is false and digest deliveryMode when true", () => {
    const immediate = evaluatePostMeetingRiskAlert(
      digestCandidates,
      { ...DEFAULT_RISK_ALERT_PREFERENCES, digestOnly: false },
      "Release Readiness"
    );
    const digest = evaluatePostMeetingRiskAlert(
      digestCandidates,
      { ...DEFAULT_RISK_ALERT_PREFERENCES, digestOnly: true },
      "Release Readiness"
    );

    assert.ok(immediate);
    assert.ok(digest);
    assert.strictEqual(immediate.deliveryMode, "immediate");
    assert.strictEqual(digest.deliveryMode, "digest");
    assert.notStrictEqual(digest.dedupKey, immediate.dedupKey);
    assert.ok(digest.summary.startsWith("Digest ("));
    assert.ok(digest.summary.includes("blocker"));
    assert.ok(digest.summary.includes("owner_gap"));
    assert.deepStrictEqual(digest.riskIds, ["risk-1", "risk-2"]);
    assert.strictEqual(digest.riskCount, 2);
  });

  it("keeps digest dedupKey deterministic across input ordering", () => {
    const first = evaluatePostMeetingRiskAlert(
      digestCandidates,
      { ...DEFAULT_RISK_ALERT_PREFERENCES, digestOnly: true },
      "Release Readiness"
    );
    const second = evaluatePostMeetingRiskAlert(
      [...digestCandidates].reverse(),
      { ...DEFAULT_RISK_ALERT_PREFERENCES, digestOnly: true },
      "Release Readiness"
    );

    assert.ok(first && second);
    assert.strictEqual(first.dedupKey, second.dedupKey);
    assert.strictEqual(first.summary, second.summary);
  });
});

describe("reconcileRiskAlert and reconcileMeetingRiskAlerts stale alert invalidation", () => {
  const baseAlert: StoredRiskAlertRecord = {
    id: "alert-1",
    userId: "user-1",
    meetingId: "meeting-1",
    highestSeverity: "critical",
    riskCount: 2,
    summary: "2 critical-priority risks detected in Sprint Sync (top: DB outage risk)",
    riskIds: ["risk-1", "risk-2"],
    acknowledgedAt: null,
    dedupKey: "orig-dedup-key",
  };

  it("removes resolved, dismissed, or deleted risk IDs while preserving still-open risks", () => {
    const resolvedCase = reconcileRiskAlert(baseAlert, {
      actorUserId: "user-1",
      closedOrDeletedRiskIds: ["risk-1"],
      openRisks: [
        {
          id: "risk-2",
          category: "owner_gap",
          severity: "high",
          title: "Unowned QA checklist",
          confidence: 0.88,
          status: "open",
        },
      ],
      meetingName: "Sprint Sync",
      now: new Date("2026-12-29T10:00:00Z"),
    });

    assert.strictEqual(resolvedCase.changed, true);
    assert.strictEqual(resolvedCase.autoAcknowledged, false);
    assert.strictEqual(resolvedCase.acknowledgedAt, null);
    assert.deepStrictEqual(resolvedCase.riskIds, ["risk-2"]);
    assert.strictEqual(resolvedCase.riskCount, 1);
    assert.strictEqual(resolvedCase.highestSeverity, "high");
    assert.ok(resolvedCase.summary.includes("Unowned QA checklist"));

    const dismissedCase = reconcileRiskAlert(baseAlert, {
      actorUserId: "user-1",
      closedOrDeletedRiskIds: ["risk-1"],
      openRisks: [
        {
          id: "risk-1",
          category: "blocker",
          severity: "critical",
          title: "DB outage risk",
          confidence: 0.9,
          status: "dismissed",
        },
        {
          id: "risk-2",
          category: "owner_gap",
          severity: "high",
          title: "Unowned QA checklist",
          confidence: 0.88,
          status: "open",
        },
      ],
      meetingName: "Sprint Sync",
    });

    assert.deepStrictEqual(dismissedCase.riskIds, ["risk-2"]);
    assert.strictEqual(dismissedCase.acknowledgedAt, null);
  });

  it("auto-acknowledges alerts with zero remaining open risks (resolved, dismissed, or deleted)", async () => {
    const ackTime = new Date("2026-12-29T12:00:00Z");
    const alerts: StoredRiskAlertRecord[] = [{ ...baseAlert }];
    const updatedRows: StoredRiskAlertRecord[] = [];

    const outcome = await reconcileMeetingRiskAlerts(
      {
        loadMeetingAlerts: async () => alerts,
        loadOpenMeetingRisks: async () => [],
        updateAlert: async (update) => {
          updatedRows.push({
            ...alerts[0],
            riskIds: update.riskIds,
            riskCount: update.riskCount,
            highestSeverity: update.highestSeverity,
            summary: update.summary,
            acknowledgedAt: update.acknowledgedAt,
            dedupKey: update.dedupKey,
          });
        },
      },
      {
        userId: "user-1",
        meetingId: "meeting-1",
        meetingName: "Sprint Sync",
        closedOrDeletedRiskIds: ["risk-1", "risk-2"],
        now: ackTime,
      }
    );

    assert.deepStrictEqual(outcome, { updatedCount: 1, autoAcknowledgedCount: 1 });
    assert.strictEqual(updatedRows.length, 1);
    assert.deepStrictEqual(updatedRows[0].riskIds, []);
    assert.strictEqual(updatedRows[0].riskCount, 0);
    assert.deepStrictEqual(updatedRows[0].acknowledgedAt, ackTime);
  });

  it("is idempotent on repeated invalidation and leaves unrelated users and alerts untouched", async () => {
    const initialAck = new Date("2026-12-29T12:00:00Z");
    const alreadyCleaned: StoredRiskAlertRecord = {
      ...baseAlert,
      riskIds: [],
      riskCount: 0,
      acknowledgedAt: initialAck,
    };
    const otherUserAlert: StoredRiskAlertRecord = {
      ...baseAlert,
      id: "alert-other-user",
      userId: "user-2",
    };
    const unrelatedAlert: StoredRiskAlertRecord = {
      ...baseAlert,
      id: "alert-unrelated-open",
      summary: "CRITICAL risk in Sprint Sync: Still open blocker",
      riskIds: ["risk-99"],
      riskCount: 1,
    };

    const repeated = reconcileRiskAlert(alreadyCleaned, {
      actorUserId: "user-1",
      closedOrDeletedRiskIds: ["risk-1", "risk-2"],
      openRisks: [],
      meetingName: "Sprint Sync",
      now: new Date("2026-12-29T13:00:00Z"),
    });
    assert.strictEqual(repeated.changed, false);
    assert.strictEqual(repeated.autoAcknowledged, false);
    assert.deepStrictEqual(repeated.acknowledgedAt, initialAck);

    const otherUserResult = reconcileRiskAlert(otherUserAlert, {
      actorUserId: "user-1",
      closedOrDeletedRiskIds: ["risk-1", "risk-2"],
      openRisks: [],
      meetingName: "Sprint Sync",
    });
    assert.strictEqual(otherUserResult.changed, false);
    assert.deepStrictEqual(otherUserResult.riskIds, ["risk-1", "risk-2"]);
    assert.strictEqual(otherUserResult.acknowledgedAt, null);

    let updateCount = 0;
    await reconcileMeetingRiskAlerts(
      {
        loadMeetingAlerts: async () => [unrelatedAlert],
        loadOpenMeetingRisks: async () => [
          {
            id: "risk-99",
            category: "blocker",
            severity: "critical",
            title: "Still open blocker",
            confidence: 0.9,
            status: "open",
          },
        ],
        updateAlert: async () => {
          updateCount += 1;
        },
      },
      {
        userId: "user-1",
        meetingId: "meeting-1",
        meetingName: "Sprint Sync",
        closedOrDeletedRiskIds: ["risk-1"],
      }
    );
    assert.strictEqual(updateCount, 0);
  });

  it("refreshes alert highestSeverity and summary when an open risk is edited with unchanged riskIds", () => {
    const edited = reconcileRiskAlert(
      {
        id: "alert-edit-1",
        userId: "user-1",
        meetingId: "meeting-1",
        highestSeverity: "critical",
        riskCount: 1,
        summary: "CRITICAL risk in Sprint Sync: Old DB outage title",
        riskIds: ["risk-1"],
        acknowledgedAt: null,
        dedupKey: "dedup-1",
      },
      {
        actorUserId: "user-1",
        openRisks: [
          {
            id: "risk-1",
            category: "blocker",
            severity: "low",
            title: "Downgraded minor follow-up",
            confidence: 0.7,
            status: "open",
          },
        ],
        meetingName: "Sprint Sync",
      }
    );

    assert.strictEqual(edited.changed, true);
    assert.deepStrictEqual(edited.riskIds, ["risk-1"]);
    assert.strictEqual(edited.highestSeverity, "low");
    assert.ok(edited.summary.includes("LOW risk in Sprint Sync: Downgraded minor follow-up"));

    const secondPass = reconcileRiskAlert(
      {
        id: "alert-edit-1",
        userId: "user-1",
        meetingId: "meeting-1",
        highestSeverity: edited.highestSeverity,
        riskCount: edited.riskCount,
        summary: edited.summary,
        riskIds: edited.riskIds,
        acknowledgedAt: edited.acknowledgedAt,
        dedupKey: edited.dedupKey,
      },
      {
        actorUserId: "user-1",
        openRisks: [
          {
            id: "risk-1",
            category: "blocker",
            severity: "low",
            title: "Downgraded minor follow-up",
            confidence: 0.7,
            status: "open",
          },
        ],
        meetingName: "Sprint Sync",
      }
    );
    assert.strictEqual(secondPass.changed, false);
  });

  it("serializes concurrent alert reconciliation under row locking without losing either mutation", async () => {
    let locked = false;
    const waitQueue: Array<() => void> = [];
    const acquireLock = async () => {
      if (!locked) {
        locked = true;
        return;
      }
      await new Promise<void>((resolve) => waitQueue.push(resolve));
      locked = true;
    };
    const releaseLock = () => {
      locked = false;
      const next = waitQueue.shift();
      next?.();
    };

    const alertRow: StoredRiskAlertRecord = {
      id: "alert-race",
      userId: "user-1",
      meetingId: "meeting-1",
      highestSeverity: "critical",
      riskCount: 2,
      summary: "2 critical-priority risks detected in Sprint Sync (top: Risk 1)",
      riskIds: ["risk-1", "risk-2"],
      acknowledgedAt: null,
      dedupKey: "orig",
    };
    const openRisks = new Map<string, AlertCandidateRisk>([
      ["risk-1", { id: "risk-1", category: "blocker", severity: "critical", title: "Risk 1", confidence: 0.9, status: "open" }],
      ["risk-2", { id: "risk-2", category: "blocker", severity: "high", title: "Risk 2", confidence: 0.9, status: "open" }],
    ]);

    const runMutation = async (removeId: string) => {
      await acquireLock();
      try {
        openRisks.delete(removeId);
        await reconcileMeetingRiskAlerts(
          {
            loadMeetingAlerts: async () => [structuredClone(alertRow)],
            loadOpenMeetingRisks: async () => [...openRisks.values()],
            updateAlert: async (upd) => {
              alertRow.riskIds = upd.riskIds;
              alertRow.riskCount = upd.riskCount;
              alertRow.highestSeverity = upd.highestSeverity;
              alertRow.summary = upd.summary;
              alertRow.acknowledgedAt = upd.acknowledgedAt;
              alertRow.dedupKey = upd.dedupKey;
            },
          },
          {
            userId: "user-1",
            meetingId: "meeting-1",
            meetingName: "Sprint Sync",
            closedOrDeletedRiskIds: [removeId],
          }
        );
      } finally {
        releaseLock();
      }
    };

    await Promise.all([runMutation("risk-1"), runMutation("risk-2")]);
    assert.deepStrictEqual(alertRow.riskIds, []);
    assert.strictEqual(alertRow.riskCount, 0);
    assert.ok(alertRow.acknowledgedAt !== null);
  });
});

describe("persistPostMeetingRiskAlert retry and acknowledgment concurrency guards", () => {
  it("reports alertCreated=false on retry when unacked digest alert already has the same dedupKey", async () => {
    const payload = evaluatePostMeetingRiskAlert(
      [
        {
          id: "risk-1",
          category: "blocker",
          severity: "high",
          title: "Deploy blocked",
          confidence: 0.9,
          status: "open",
        },
      ],
      { ...DEFAULT_RISK_ALERT_PREFERENCES, digestOnly: true },
      "Sprint Sync"
    )!;

    let updateCalls = 0;
    let insertCalls = 0;
    const outcome = await persistPostMeetingRiskAlert(
      {
        findLatestUnackedAlert: async () => ({
          id: "alert-1",
          dedupKey: payload.dedupKey,
        }),
        hasDedupKeyConflict: async () => false,
        updateUnackedAlert: async () => {
          updateCalls += 1;
          return true;
        },
        insertAlertIfAbsent: async () => {
          insertCalls += 1;
          return true;
        },
      },
      payload
    );

    assert.deepStrictEqual(outcome, { alertCreated: false, action: "deduped" });
    assert.strictEqual(updateCalls, 0);
    assert.strictEqual(insertCalls, 0);
  });

  it("does not overwrite a concurrently acknowledged digest alert and falls back to inserting a new alert", async () => {
    const payload = evaluatePostMeetingRiskAlert(
      [
        {
          id: "risk-1",
          category: "blocker",
          severity: "high",
          title: "Deploy blocked",
          confidence: 0.9,
          status: "open",
        },
        {
          id: "risk-2",
          category: "owner_gap",
          severity: "high",
          title: "Missing QA owner",
          confidence: 0.85,
          status: "open",
        },
      ],
      { ...DEFAULT_RISK_ALERT_PREFERENCES, digestOnly: true },
      "Sprint Sync"
    )!;

    let insertCalls = 0;
    const outcome = await persistPostMeetingRiskAlert(
      {
        findLatestUnackedAlert: async () => ({
          id: "alert-1",
          dedupKey: "older-dedup-key",
        }),
        hasDedupKeyConflict: async () => false,
        // Simulates `WHERE id = $1 AND acknowledged_at IS NULL` returning 0 rows
        updateUnackedAlert: async () => false,
        insertAlertIfAbsent: async () => {
          insertCalls += 1;
          return true;
        },
      },
      payload
    );

    assert.deepStrictEqual(outcome, { alertCreated: true, action: "inserted" });
    assert.strictEqual(insertCalls, 1);
  });
});
