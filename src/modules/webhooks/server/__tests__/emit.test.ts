import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type { MeetingMediaPolicy } from "@/modules/meetings/server/media-access";

describe("meeting webhook PII redaction", () => {
  it("redacts completed-meeting summaries only when enabled", async () => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    if (!previousDatabaseUrl) {
      process.env.DATABASE_URL =
        "postgresql://test:test@localhost:5432/integra-test";
    }

    let applyMediaPolicyToMeetingWebhookData:
      | typeof import("../emit")["applyMediaPolicyToMeetingWebhookData"]
      | undefined;
    let applyPiiRedactionToTaskWebhookData:
      | typeof import("../emit")["applyPiiRedactionToTaskWebhookData"]
      | undefined;
    try {
      ({
        applyMediaPolicyToMeetingWebhookData,
        applyPiiRedactionToTaskWebhookData,
      } = await import("../emit"));
    } finally {
      if (!previousDatabaseUrl) {
        delete process.env.DATABASE_URL;
      }
    }

    assert.ok(applyMediaPolicyToMeetingWebhookData);

    const meeting = {
      id: "meeting-1",
      userId: "user-1",
      name: "Contact alex@example.com",
      status: "completed",
      agentId: null,
      summary: "Contact alex@example.com at 415-555-2671.",
    };
    const policy: MeetingMediaPolicy = {
      allowRecording: true,
      allowTranscript: true,
      ttlSeconds: 300,
      policyVersion: 1,
      revokedAt: null,
    };

    const optedOut = applyMediaPolicyToMeetingWebhookData({
      eventType: "meeting.completed",
      meeting,
      policy,
    });
    const optedIn = applyMediaPolicyToMeetingWebhookData({
      eventType: "meeting.completed",
      meeting,
      policy,
      piiRedactionEnabled: true,
    });

    assert.equal(
      optedOut.summary,
      "Contact alex@example.com at 415-555-2671."
    );
    assert.equal(
      optedIn.summary,
      "Contact [REDACTED_EMAIL] at [REDACTED_PHONE]."
    );
    assert.equal(optedOut.name, "Contact alex@example.com");
    assert.equal(optedIn.name, "Contact [REDACTED_EMAIL]");
    assert.equal(meeting.summary, "Contact alex@example.com at 415-555-2671.");

    assert.ok(applyPiiRedactionToTaskWebhookData);
    const task = {
      title: "Call 415-555-2671",
      description: "Email alex@example.com",
    };
    assert.deepEqual(applyPiiRedactionToTaskWebhookData(task, false), task);
    assert.deepEqual(applyPiiRedactionToTaskWebhookData(task, true), {
      title: "Call [REDACTED_PHONE]",
      description: "Email [REDACTED_EMAIL]",
    });
    assert.equal(task.title, "Call 415-555-2671");
  });
});
