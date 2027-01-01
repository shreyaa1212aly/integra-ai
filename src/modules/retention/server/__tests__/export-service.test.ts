import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  cancelMeetingExportRequest,
  createAndExecuteMeetingExport,
  type ExportRequestRecord,
  type ExportServiceDeps,
} from "../export-service";

function createExportHarness() {
  const requests = new Map<string, ExportRequestRecord>();
  const audits: Array<{
    action: string;
    status: string;
    targetMeetingName: string;
    details?: Record<string, unknown>;
  }> = [];
  let seq = 1;
  const now = new Date("2026-12-28T00:00:00.000Z");

  const makeDeps = (
    overrides?: Partial<ExportServiceDeps>
  ): ExportServiceDeps => ({
    now: () => now,
    async createRequest(input) {
      const id = `exp-${seq++}`;
      const record: ExportRequestRecord = {
        id,
        userId: input.userId,
        meetingId: input.meetingId,
        targetMeetingId: input.meetingId,
        targetMeetingName: input.meetingName,
        format: input.format,
        status: "pending",
        includeTranscript: input.includeTranscript,
        includeSummary: input.includeSummary,
        includeDecisions: input.includeDecisions,
        includeTasks: input.includeTasks,
        includeRecordingUrl: input.includeRecordingUrl,
        errorMessage: null,
        completedAt: null,
        cancelledAt: null,
        createdAt: now,
        updatedAt: now,
      };
      requests.set(id, record);
      return structuredClone(record);
    },
    async getRequest(id, userId) {
      const row = requests.get(id);
      return row && row.userId === userId ? structuredClone(row) : null;
    },
    async updateRequest(id, userId, patch) {
      const row = requests.get(id);
      if (!row || row.userId !== userId) throw new Error("Not found");
      Object.assign(row, patch, { updatedAt: now });
      return structuredClone(row);
    },
    async getMeetingData(meetingId, userId) {
      if (userId !== "user-1" || meetingId !== "mtg-1") return null;
      return {
        meeting: {
          id: "mtg-1",
          name: "Customer Sync",
          status: "completed",
          agenda: "Onboarding",
          scheduledAt: null,
          startedAt: now,
          endedAt: now,
          legalHold: false,
          legalHoldReason: null,
          transcriptUrl: "https://stream/t.jsonl",
          recordingUrl: "https://stream/r.mp4",
          summary: "Discussed onboarding steps.",
          createdAt: now,
        },
        decisions: [
          {
            id: "dec-1",
            type: "decision",
            text: "Launch onboarding v2",
            status: "resolved",
            ownerName: "Ada",
            sourceEvidence: null,
          },
        ],
        tasks: [
          {
            id: "task-1",
            title: "Send welcome guide",
            description: null,
            status: "open",
            priority: "high",
            dueAt: null,
          },
        ],
      };
    },
    async fetchTranscript() {
      return [
        {
          speaker: "Ada",
          text: "Welcome to onboarding.",
          start_ts: 1000,
          stop_ts: 3000,
        },
      ];
    },
    async appendAudit(entry) {
      audits.push({
        action: entry.action,
        status: entry.status,
        targetMeetingName: entry.targetMeetingName,
      });
    },
    ...overrides,
  });

  return { requests, audits, makeDeps };
}

describe("meeting export service", () => {
  it("completes JSON and Markdown exports with explicit status and audit", async () => {
    const { audits, makeDeps } = createExportHarness();
    const res = await createAndExecuteMeetingExport(makeDeps(), {
      userId: "user-1",
      meetingId: "mtg-1",
      format: "json",
      includeTranscript: true,
      includeSummary: true,
      includeDecisions: true,
      includeTasks: true,
      includeRecordingUrl: true,
    });

    assert.equal(res.request.status, "completed");
    assert.equal(res.filename, "customer-sync-export.json");
    assert.ok(res.content?.includes("Launch onboarding v2"));
    assert.ok(res.content?.includes("Welcome to onboarding."));
    assert.deepEqual(audits, [
      {
        action: "export_requested",
        status: "pending",
        targetMeetingName: "Customer Sync",
      },
      {
        action: "export_completed",
        status: "success",
        targetMeetingName: "Customer Sync",
      },
    ]);
  });

  it("marks export as failed when transcript retrieval fails", async () => {
    const { audits, makeDeps } = createExportHarness();
    const res = await createAndExecuteMeetingExport(
      makeDeps({
        async fetchTranscript() {
          throw new Error("Transcript URL returned 403");
        },
      }),
      {
        userId: "user-1",
        meetingId: "mtg-1",
        format: "markdown",
        includeTranscript: true,
        includeSummary: true,
        includeDecisions: true,
        includeTasks: true,
        includeRecordingUrl: true,
      }
    );

    assert.equal(res.request.status, "failed");
    assert.equal(res.request.errorMessage, "Transcript URL returned 403");
    assert.equal(res.content, undefined);
    assert.deepEqual(audits, [
      {
        action: "export_requested",
        status: "pending",
        targetMeetingName: "Customer Sync",
      },
      {
        action: "export_failed",
        status: "failure",
        targetMeetingName: "Customer Sync",
      },
    ]);
  });

  it("supports cancelling pending exports and rejects cancelling completed ones", async () => {
    const { requests, audits, makeDeps } = createExportHarness();
    const deps = makeDeps();
    const pending = await deps.createRequest({
      userId: "user-1",
      meetingId: "mtg-1",
      meetingName: "Customer Sync",
      format: "json",
      includeTranscript: true,
      includeSummary: true,
      includeDecisions: true,
      includeTasks: true,
      includeRecordingUrl: true,
    });

    const cancelled = await cancelMeetingExportRequest(deps, {
      id: pending.id,
      userId: "user-1",
    });
    assert.equal(cancelled.cancelled, true);
    assert.equal(requests.get(pending.id)?.status, "cancelled");
    assert.ok(audits.some((a) => a.action === "export_cancelled"));

    const completed = await createAndExecuteMeetingExport(deps, {
      userId: "user-1",
      meetingId: "mtg-1",
      format: "json",
      includeTranscript: true,
      includeSummary: true,
      includeDecisions: true,
      includeTasks: true,
      includeRecordingUrl: true,
    });

    const rejectCancel = await cancelMeetingExportRequest(deps, {
      id: completed.request.id,
      userId: "user-1",
    });
    assert.equal(rejectCancel.cancelled, false);
    assert.equal(rejectCancel.reason, "invalid_status");
  });

  it("respects purged/redacted state and media access policies without leaking raw Stream URLs", async () => {
    const { makeDeps } = createExportHarness();
    let fetchedTranscript = false;
    let resolvedRecording = false;

    const redactedRes = await createAndExecuteMeetingExport(
      makeDeps({
        async getMeetingData() {
          return {
            meeting: {
              id: "mtg-1",
              userId: "user-1",
              name: "Redacted Sync",
              status: "completed",
              agenda: null,
              scheduledAt: null,
              startedAt: null,
              endedAt: null,
              legalHold: false,
              legalHoldReason: null,
              transcriptUrl: "https://stream.example.com/t.jsonl",
              recordingUrl: "https://stream.example.com/r.mp4",
              hasTranscript: false,
              hasRecording: false,
              transcriptPurgedAt: new Date("2026-12-27T00:00:00.000Z"),
              recordingPurgedAt: new Date("2026-12-27T00:00:00.000Z"),
              redactedAt: new Date("2026-12-27T00:00:00.000Z"),
              summary: "Should be hidden when redacted",
              createdAt: new Date("2026-12-20T00:00:00.000Z"),
            },
            decisions: [],
            tasks: [],
          };
        },
        async fetchTranscript() {
          fetchedTranscript = true;
          return [];
        },
        async resolveRecordingUrl() {
          resolvedRecording = true;
          return "/api/meetings/mtg-1/media/recording?token=signed";
        },
      }),
      {
        userId: "user-1",
        meetingId: "mtg-1",
        format: "json",
        includeTranscript: true,
        includeSummary: true,
        includeDecisions: true,
        includeTasks: true,
        includeRecordingUrl: true,
      }
    );

    assert.equal(fetchedTranscript, false);
    assert.equal(resolvedRecording, false);
    const parsedRedacted = JSON.parse(redactedRes.content!);
    assert.equal(parsedRedacted.hasRecording, false);
    assert.equal(parsedRedacted.hasTranscript, false);
    assert.equal(parsedRedacted.recordingUrl, null);
    assert.equal(parsedRedacted.transcript, null);
    assert.equal(parsedRedacted.summary, null);

    // Media policy disabled/revoked blocks raw URLs and uses signed proxy when allowed.
    const allowedRes = await createAndExecuteMeetingExport(
      makeDeps({
        async resolveRecordingUrl() {
          return "/api/meetings/mtg-1/media/recording?token=signed-abc";
        },
      }),
      {
        userId: "user-1",
        meetingId: "mtg-1",
        format: "json",
        includeTranscript: true,
        includeSummary: true,
        includeDecisions: true,
        includeTasks: true,
        includeRecordingUrl: true,
      }
    );
    const parsedAllowed = JSON.parse(allowedRes.content!);
    assert.equal(
      parsedAllowed.recordingUrl,
      "/api/meetings/mtg-1/media/recording?token=signed-abc"
    );
    assert.equal(parsedAllowed.content?.includes("https://stream/r.mp4"), undefined);
    assert.equal(allowedRes.content?.includes("https://stream/r.mp4"), false);

    // When resolveRecordingUrl is omitted, raw Stream URL is never leaked.
    const noSignerRes = await createAndExecuteMeetingExport(makeDeps(), {
      userId: "user-1",
      meetingId: "mtg-1",
      format: "json",
      includeTranscript: true,
      includeSummary: true,
      includeDecisions: true,
      includeTasks: true,
      includeRecordingUrl: true,
    });
    assert.equal(noSignerRes.content?.includes("https://stream/r.mp4"), false);
  });

  it("redacts signed URLs and tokens from export failure errorMessage and audit details", async () => {
    const { makeDeps, audits } = createExportHarness();
    const res = await createAndExecuteMeetingExport(
      makeDeps({
        async fetchTranscript() {
          throw new Error(
            "Upstream 403 fetching https://cdn.stream.example.com/tr.jsonl?token=secret-tok-123&sig=abc"
          );
        },
      }),
      {
        userId: "user-1",
        meetingId: "mtg-1",
        format: "json",
        includeTranscript: true,
        includeSummary: true,
        includeDecisions: true,
        includeTasks: true,
        includeRecordingUrl: false,
      }
    );

    assert.equal(res.request.status, "failed");
    assert.ok(res.request.errorMessage);
    assert.equal(res.request.errorMessage.includes("secret-tok-123"), false);
    assert.equal(res.request.errorMessage.includes("cdn.stream.example.com"), false);
    assert.equal(res.request.errorMessage.includes("Upstream 403"), true);

    const failureAudit = audits.find((a) => a.action === "export_failed");
    assert.ok(failureAudit);
    const auditErr = String(failureAudit.details?.error ?? "");
    assert.equal(auditErr.includes("secret-tok-123"), false);
    assert.equal(auditErr.includes("cdn.stream.example.com"), false);
  });

  it("redacts export content only when the user opted in and preserves source evidence", async () => {
    const { audits, makeDeps } = createExportHarness();
    const deps = makeDeps();
    const getMeetingData = deps.getMeetingData;
    deps.getMeetingData = async (meetingId, userId) => {
      const source = await getMeetingData(meetingId, userId);
      if (!source) return null;
      return {
        ...source,
        meeting: {
          ...source.meeting,
          name: "Contact alex@example.com",
        },
      };
    };
    const rawTranscript = [
      {
        speaker: "Ada",
        text: "Contact alex@example.com at 415-555-2671.",
        start_ts: 1000,
        stop_ts: 3000,
      },
    ];
    const rawTranscriptJson = JSON.stringify(rawTranscript);
    const rawTranscriptHash = createHash("sha256")
      .update(rawTranscriptJson)
      .digest("hex");
    const rawSource = await deps.getMeetingData("mtg-1", "user-1");
    assert.equal(rawSource?.meeting.name, "Contact alex@example.com");

    const redacted = await createAndExecuteMeetingExport(
      {
        ...deps,
        async fetchTranscript() {
          return rawTranscript;
        },
      },
      {
        userId: "user-1",
        meetingId: "mtg-1",
        format: "json",
        includeTranscript: true,
        includeSummary: true,
        includeDecisions: true,
        includeTasks: true,
        includeRecordingUrl: false,
        piiRedactionEnabled: true,
      }
    );
    const parsedRedacted = JSON.parse(redacted.content!);

    assert.equal(
      parsedRedacted.transcript[0].text,
      "Contact [REDACTED_EMAIL] at [REDACTED_PHONE]."
    );
    assert.equal(parsedRedacted.meeting.name, "Contact [REDACTED_EMAIL]");
    assert.equal(
      redacted.request.targetMeetingName,
      "Contact [REDACTED_EMAIL]"
    );
    assert.equal(redacted.filename, "contact-redacted-email-export.json");
    assert.equal(parsedRedacted.transcript[0].speaker, "Ada");
    assert.equal(
      rawTranscript[0].text,
      "Contact alex@example.com at 415-555-2671."
    );
    assert.equal(
      createHash("sha256").update(JSON.stringify(rawTranscript)).digest("hex"),
      rawTranscriptHash
    );

    for (const piiRedactionEnabled of [undefined, false]) {
      const unchanged = await createAndExecuteMeetingExport(
        {
          ...deps,
          async fetchTranscript() {
            return rawTranscript;
          },
        },
        {
          userId: "user-1",
          meetingId: "mtg-1",
          format: "json",
          includeTranscript: true,
          includeSummary: true,
          includeDecisions: true,
          includeTasks: true,
          includeRecordingUrl: false,
          piiRedactionEnabled,
        }
      );
      const parsedUnchanged = JSON.parse(unchanged.content!);
      assert.equal(
        parsedUnchanged.transcript[0].text,
        "Contact alex@example.com at 415-555-2671."
      );
      assert.equal(parsedUnchanged.meeting.name, "Contact alex@example.com");
      assert.equal(
        unchanged.request.targetMeetingName,
        "Contact alex@example.com"
      );
    }

    assert.deepEqual(
      audits.map((audit) => audit.targetMeetingName),
      [
        "Contact [REDACTED_EMAIL]",
        "Contact [REDACTED_EMAIL]",
        "Contact alex@example.com",
        "Contact alex@example.com",
        "Contact alex@example.com",
        "Contact alex@example.com",
      ]
    );
    assert.equal(rawSource?.meeting.name, "Contact alex@example.com");
  });

  it("keeps opted-in meeting names redacted in failed export and audit records", async () => {
    const { audits, makeDeps } = createExportHarness();
    const sourceDeps = makeDeps();
    const deps = makeDeps({
      async getMeetingData(meetingId, userId) {
        const source = await sourceDeps.getMeetingData(meetingId, userId);
        if (!source) return null;
        return {
          ...source,
          meeting: {
            ...source.meeting,
            name: "Contact alex@example.com",
          },
        };
      },
      async fetchTranscript() {
        throw new Error("Transcript fetch failed");
      },
    });

    const result = await createAndExecuteMeetingExport(deps, {
      userId: "user-1",
      meetingId: "mtg-1",
      format: "json",
      includeTranscript: true,
      includeSummary: true,
      includeDecisions: true,
      includeTasks: true,
      includeRecordingUrl: false,
      piiRedactionEnabled: true,
    });

    assert.equal(result.request.status, "failed");
    assert.equal(
      result.request.targetMeetingName,
      "Contact [REDACTED_EMAIL]"
    );
    assert.deepEqual(
      audits.map((audit) => audit.targetMeetingName),
      ["Contact [REDACTED_EMAIL]", "Contact [REDACTED_EMAIL]"]
    );
  });
});
