import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  isPiiRedactionEnabled,
  redactPiiText,
  redactPiiValue,
} from "../pii-redaction";

describe("PII redaction", () => {
  it("redacts email addresses, phone numbers, SSNs, and valid card numbers", () => {
    const value =
      "Email alex@example.com, call +1 (415) 555-2671 or +44 20 7946 0958, SSN 123-45-6789, card 4111 1111 1111 1111.";

    assert.equal(
      redactPiiText(value),
      "Email [REDACTED_EMAIL], call [REDACTED_PHONE] or [REDACTED_PHONE], SSN [REDACTED_SSN], card [REDACTED_CREDIT_CARD]."
    );
  });

  it("redacts bearer tokens and common or labeled API keys", () => {
    const value =
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc123def456; key=sk_live_51Nabcdef123456789; api_key='custom_secret_value_123'.";

    assert.equal(
      redactPiiText(value),
      "Authorization: [REDACTED_BEARER_TOKEN]; key=[REDACTED_API_KEY]; [REDACTED_API_KEY]."
    );
  });

  it("redacts recognized provider token prefixes", () => {
    const value =
      "OpenAI sk-proj-123456789012345678901234, GitHub ghp_abcdefghijklmnopqrstuvwxyz123456, AWS AKIA1234567890ABCDEF.";

    assert.equal(
      redactPiiText(value),
      "OpenAI [REDACTED_API_KEY], GitHub [REDACTED_API_KEY], AWS [REDACTED_API_KEY]."
    );
  });

  it("redacts multiple PII values in one input deterministically", () => {
    const value = "Contact alex@example.com or alex@example.com at 415-555-2671.";
    const expected =
      "Contact [REDACTED_EMAIL] or [REDACTED_EMAIL] at [REDACTED_PHONE].";

    assert.equal(redactPiiText(value), expected);
    assert.equal(redactPiiText(value), expected);
  });

  it("leaves ordinary text, dates, and non-Luhn numeric identifiers unchanged", () => {
    const value =
      "Release 2026-12-30, version 1.2.3, ticket 1234567890, and card-like 4111 1111 1111 1112.";

    assert.equal(redactPiiText(value), value);
  });

  it("redacts labeled phone values without treating ordinary labels as PII", () => {
    assert.equal(
      redactPiiText("phone: 4155552671"),
      "phone: [REDACTED_PHONE]"
    );
    assert.equal(
      redactPiiText("The phone setting is enabled."),
      "The phone setting is enabled."
    );
  });

  it("defaults missing preferences to opt-out and honors explicit opt-in/out", () => {
    assert.equal(isPiiRedactionEnabled(), false);
    assert.equal(isPiiRedactionEnabled(null), false);
    assert.equal(isPiiRedactionEnabled({ enabled: false }), false);
    assert.equal(isPiiRedactionEnabled({ enabled: true }), true);
  });

  it("returns a redacted copy without changing raw transcript evidence or its hash", () => {
    const raw = {
      transcript: [{ text: "Contact alex@example.com", start_ts: 12 }],
      sourceEvidence: "Call me at 415-555-2671",
    };
    const originalJson = JSON.stringify(raw);
    const originalHash = createHash("sha256").update(originalJson).digest("hex");

    const redacted = redactPiiValue(raw);

    assert.notStrictEqual(redacted, raw);
    assert.notStrictEqual(redacted.transcript, raw.transcript);
    assert.equal(raw.transcript[0].text, "Contact alex@example.com");
    assert.equal(raw.sourceEvidence, "Call me at 415-555-2671");
    assert.equal(redacted.transcript[0].text, "Contact [REDACTED_EMAIL]");
    assert.equal(redacted.sourceEvidence, "Call me at [REDACTED_PHONE]");
    assert.equal(
      createHash("sha256").update(JSON.stringify(raw)).digest("hex"),
      originalHash
    );
  });
});
