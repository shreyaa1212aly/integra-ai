# Outbound Webhooks

Integra.AI outbound webhooks send signed HTTPS notifications to external services when subscribed meeting or task lifecycle events occur. They can be used to synchronize CRM systems, trigger downstream workflows, update external applications, or process meeting activity.

This guide covers subscription management, event payloads, delivery headers, signature verification, retries, and security.

## Webhook Subscriptions

Webhook subscriptions are managed from the application's **Settings** area, under **Webhook Subscriptions**.

### Create a subscription

1. Open **Webhook Subscriptions** and select **Add Endpoint**.
2. Enter an endpoint name, such as `CRM Sync`.
3. Enter a publicly reachable HTTPS endpoint URL.
4. Select one or more meeting or task events.
5. Decide whether to include transcript content and URLs.
6. Submit the form to create the subscription.

Endpoint names must contain between 1 and 100 characters. At least one event must be selected.

Endpoint URLs must:
- Use HTTPS.
- Not contain embedded username or password credentials.
- Use the default HTTPS port (443).
- Resolve to a public IP address.

Private, loopback, and cloud metadata addresses are blocked. Endpoint validation is also performed server-side.

### Signing secret

When a subscription is created, Integra.AI generates a signing secret with the `whsec_` prefix.

The plaintext secret is displayed only once, immediately after creation. Copy it and store it securely before closing the dialog. It cannot be retrieved later.

The subscription list displays only a masked secret prefix and its version metadata.

Use the plaintext secret to verify webhook signatures. Do not expose it in browser code, source control, logs, or client-side configuration.

### Update, pause, and delete

Subscriptions can be edited to change their name, endpoint URL, selected events, or transcript inclusion setting.

The active switch pauses or enables a subscription:
- Pausing a subscription cancels its pending and retrying deliveries.
- Re-enabling it allows future matching events to be delivered.

Deleting a subscription disables it, revokes its active signing secret, and cancels outstanding deliveries. Deletion cannot be treated as a temporary pause.

### Rotate a signing secret

Use the subscription's signing-secret rotation control when a secret may have been exposed or needs replacement.

Rotation:
1. Revokes the previous active secret.
2. Cancels pending and retrying deliveries associated with the old secret.
3. Creates a new secret version.
4. Displays the new plaintext secret once.

Update your receiving service with the new secret immediately. Future deliveries use the new secret.

## Supported Event Types

Subscriptions can select any of the following 15 event types.

### Meeting lifecycle events

| Event | Description |
|---|---|
| `meeting.created` | A new meeting is scheduled or created. |
| `meeting.updated` | Meeting details, its agent, or its agenda are updated. |
| `meeting.cancelled` | An upcoming meeting is cancelled. |
| `meeting.deleted` | A meeting record is deleted. |
| `meeting.started` | A meeting call session starts. |
| `meeting.ended` | A live meeting session ends. |
| `meeting.processing` | Post-meeting summary processing starts or retries. |
| `meeting.transcription_ready` | A meeting transcript becomes ready. Transcript content and URLs remain subject to redaction policies. |
| `meeting.recording_ready` | A meeting video recording becomes available. |
| `meeting.completed` | Meeting summary generation completes. |
| `meeting.failed` | Meeting summary processing fails. |

### Task lifecycle events

| Event | Description |
|---|---|
| `task.created` | A meeting task is created or accepted from a suggestion. |
| `task.updated` | A meeting task is edited. |
| `task.completed` | A meeting task transitions to completed. |
| `task.deleted` | A meeting task is deleted. |

## Payload Format

Every delivery contains a JSON event envelope with the following structure:

```json
{
  "id": "evt_example123",
  "type": "meeting.completed",
  "version": "2026-01-01",
  "occurredAt": "2026-12-30T10:30:00.000Z",
  "workspace": {
    "userId": "user_example123"
  },
  "resource": {
    "type": "meeting",
    "id": "meeting_example123"
  },
  "data": {
    "meetingId": "meeting_example123",
    "name": "Weekly Planning",
    "status": "completed",
    "agentId": "agent_example123",
    "scheduledAt": "2026-12-30T10:00:00.000Z",
    "startedAt": "2026-12-30T10:05:00.000Z",
    "endedAt": "2026-12-30T10:30:00.000Z",
    "hasSummary": true,
    "summary": "Example meeting summary.",
    "hasRecording": false,
    "recordingUrl": null,
    "recordingRedacted": false,
    "hasTranscript": true,
    "transcriptUrl": null,
    "transcriptRedacted": true,
    "failureReason": null
  }
}
```

The example is illustrative. Actual values depend on the event, resource, and applicable media and redaction policies.

### Envelope fields

| Field | Description |
|---|---|
| `id` | Unique webhook event identifier. |
| `type` | One of the supported event type strings. |
| `version` | Payload schema version, currently `2026-01-01`. |
| `occurredAt` | ISO 8601 timestamp indicating when the event occurred. |
| `workspace.userId` | User ID associated with the event. |
| `resource.type` | Either `meeting` or `task`. |
| `resource.id` | ID of the affected meeting or task. |
| `data` | Event-specific resource information. |

### Meeting event data

Meeting payloads can include:

- `meetingId`
- `name`
- `status`
- `agentId`
- `scheduledAt`
- `startedAt`
- `endedAt`
- `hasSummary`
- `summary`
- `hasRecording`
- `recordingUrl`
- `recordingRedacted`
- `hasTranscript`
- `transcriptUrl`
- `transcriptRedacted`
- `failureReason`

Date values are represented as ISO 8601 strings or `null`.

The summary is populated for `meeting.completed`; it is otherwise `null`. Recording URLs are made available for applicable recording-ready and completed events only when media policy permits access.

Failure reasons are sanitized. When a specific safe reason cannot be provided, a generic failure message is used.

### Task event data

Task payloads can include:

- `taskId`
- `meetingId`
- `title`
- `description`
- `status`
- `priority`
- `assigneeId`
- `dueAt`
- `completedAt`

Date values are represented as ISO 8601 strings or `null`.

Fields can be `null` when the corresponding value is unavailable.

## Delivery Headers

Each webhook request is an HTTPS POST with a JSON body and the following headers:

| Header | Description |
|---|---|
| `Content-Type` | `application/json`. |
| `User-Agent` | `IntegraAI-Webhooks/1.0`. |
| `X-Integra-Event` | Event type, such as `meeting.completed`. |
| `X-Integra-Event-Id` | Unique event identifier. |
| `X-Integra-Delivery` | Delivery idempotency key. |
| `X-Integra-Timestamp` | Unix timestamp in seconds used for signing. |
| `X-Integra-Signature` | HMAC-SHA256 signature header. |

The signed request body contains an `id` that uniquely identifies the event. Deduplicate deliveries using this body `id`, scoped to the subscription whose secret verified the request. Do not deduplicate on `X-Integra-Delivery` or `X-Integra-Event-Id`, because these headers are not covered by the signature.

The same delivery idempotency key is retained when a delivery is retried.

## Signature Verification

Every delivery is signed using HMAC-SHA256 and the subscription's plaintext `whsec_` signing secret.

Integra.AI signs the following UTF-8 content:

```text
<timestamp>.<raw_request_body>
```

The signature header has this format:

```text
t=<timestamp>,v1=<hex_signature>
```

The `v1` value is a hexadecimal HMAC-SHA256 digest.

**Important:** Verify the signature against the original, unmodified request body. Do not parse and re-serialize JSON before verification. Re-serialization can change whitespace, escaping, or property ordering and cause signature verification to fail.

The default timestamp tolerance is 300 seconds (5 minutes). Reject timestamps outside this window to reduce replay risk.

### Node.js example

This example uses Node.js built-in modules and verifies the raw request body before parsing JSON.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verifyIntegraWebhook(rawBody, signatureHeader, secret) {
  if (!signatureHeader || !secret) {
    return false;
  }

  let timestamp = null;
  const signatures = [];

  for (const part of signatureHeader.split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;

    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();

    if (key === "t") {
      const parsed = Number(value);
      if (Number.isInteger(parsed) && parsed > 0) {
        timestamp = parsed;
      }
    } else if (key === "v1" && /^[0-9a-f]+$/i.test(value)) {
      signatures.push(value);
    }
  }

  if (timestamp === null || signatures.length === 0) {
    return false;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const toleranceSeconds = 300;

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return false;
  }

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest();

  return signatures.some((signature) => {
    const received = Buffer.from(signature, "hex");

    return (
      received.length === expected.length &&
      timingSafeEqual(received, expected)
    );
  });
}

// Example with a raw HTTP request body:
const rawBody = requestBody;
const signature = request.headers["x-integra-signature"];
const secret = process.env.INTEGRA_WEBHOOK_SECRET;

if (!verifyIntegraWebhook(rawBody, signature, secret)) {
  throw new Error("Invalid webhook signature");
}

// Parse only after signature verification.
const event = JSON.parse(rawBody);
```

When using a web framework, configure its request-body handling so that the original raw body is available. Do not rely on a parsed request object for signature verification.

### Python example

This example uses Python's standard library.

```python
import hashlib
import hmac
import os
import time


def verify_integra_webhook(raw_body, signature_header, secret):
    if not signature_header or not secret:
        return False

    timestamp = None
    signatures = []

    for part in signature_header.split(","):
        if "=" not in part:
            continue

        key, value = part.split("=", 1)
        key = key.strip()
        value = value.strip()

        if key == "t":
            try:
                parsed = int(value)
                if parsed > 0:
                    timestamp = parsed
            except ValueError:
                pass

        elif key == "v1":
            if len(value) == 64:
                try:
                    bytes.fromhex(value)
                    signatures.append(value.lower())
                except ValueError:
                    pass

    if timestamp is None or not signatures:
        return False

    now_seconds = int(time.time())
    tolerance_seconds = 300

    if abs(now_seconds - timestamp) > tolerance_seconds:
        return False

    signed_content = str(timestamp).encode("utf-8") + b"." + raw_body

    expected = hmac.new(
        secret.encode("utf-8"),
        signed_content,
        hashlib.sha256
    ).hexdigest()

    return any(
        hmac.compare_digest(received, expected)
        for received in signatures
    )


# Example with raw HTTP request bytes:
raw_body = request_body
signature = request_headers.get("X-Integra-Signature")
secret = os.environ["INTEGRA_WEBHOOK_SECRET"]

if not verify_integra_webhook(raw_body, signature, secret):
    raise ValueError("Invalid webhook signature")

# Decode and parse JSON only after verification.
```

Store the signing secret in a server-side environment variable such as `INTEGRA_WEBHOOK_SECRET`. Never hardcode a production secret in application source.

## Delivery and Retry Behavior

Webhook delivery attempts use a default HTTP timeout of 10 seconds and a default maximum of five attempts.

### HTTP response classification

| Receiver response | Delivery behavior |
|---|---|
| `2xx` | Delivery succeeds. |
| `408` | Retryable failure. |
| `429` | Retryable failure. |
| `5xx` | Retryable failure. |
| `3xx` | Permanent failure; redirects are not followed. |
| Other `4xx` | Permanent failure. |

Transport errors can also be retried, except for blocked or unsafe requests classified as SSRF errors. SSRF errors fail permanently.

### Exponential backoff

Retry delays use exponential backoff with:

- Base delay: 15 seconds.
- Exponential multiplier: 2.
- Maximum delay: 300 seconds (5 minutes).
- Jitter: ±10%.
- Minimum calculated delay: 1 second.

The nominal delays before jitter are:

| Failed attempt | Nominal delay before next retry |
|---|---:|
| 1 | 15 seconds |
| 2 | 30 seconds |
| 3 | 60 seconds |
| 4 | 120 seconds |
| 5 | No further automatic retry |

The default maximum is five total delivery attempts. A further automatic retry is not scheduled once that limit is reached.

### Delivery statuses

The delivery log can report these statuses:

- `pending` — waiting to be processed.
- `delivering` — a worker is processing the delivery.
- `retrying` — a retry has been scheduled.
- `succeeded` — the receiver returned a successful 2xx response.
- `failed` — delivery permanently failed or exhausted its attempts.
- `cancelled` — delivery was cancelled, for example because its subscription was disabled, deleted, or its signing secret was revoked.

### Inspecting and retrying deliveries

The **Webhook Deliveries** section provides delivery history, including event type, endpoint, attempt count, HTTP response status, response preview, error information, and next retry time when applicable.

You can filter the log by endpoint and delivery status.

Eligible unsuccessful deliveries can be manually retried using the **Retry** action. The endpoint must still exist and be active, and it must have an active signing secret. A successful delivery cannot be retried.

## Transcript and PII Redaction

Transcript information is protected by default.

### Transcript redaction

The subscription option **Include transcript content & URLs in webhook payloads** is disabled by default.

When disabled, transcript-related fields and source evidence are recursively redacted from the delivered payload. Keys beginning with `transcript` and the `sourceEvidence` key are subject to redaction, while status indicators such as `hasTranscript` and `transcriptRedacted` are preserved.

The payload can indicate that transcript data was redacted through `transcriptRedacted`.

Enabling transcript inclusion allows transcript-related fields to be included where permitted. It does not override meeting-level media access policies. If media policy prohibits transcript access, transcript information remains redacted.

### PII redaction

Meeting names, summaries, task titles, and task descriptions are subject to the user's PII redaction preference.

If the preference lookup fails, the system defaults to redaction being enabled. This fail-safe behavior helps prevent accidental disclosure.

## Encryption Configuration

Signing secrets are encrypted at rest in `webhook_subscription_secrets.secret_encrypted` using AES-256-GCM.

The encrypted representation uses this format:

```text
enc:v1:<iv>:<tag>:<ciphertext>
```

- Encryption algorithm: AES-256-GCM.
- IV: 12 random bytes.
- Authentication tag: 16 bytes.
- Encoded binary values use base64url.

### WEBHOOK_ENCRYPTION_KEY

Production deployments must configure a dedicated, high-entropy `WEBHOOK_ENCRYPTION_KEY`.

Generate a suitable key with:

```bash
openssl rand -base64 32
```

Set the resulting value as a server-side environment variable:

```text
WEBHOOK_ENCRYPTION_KEY=<your-generated-secret>
```

In production, webhook secret encryption and decryption do not fall back to `BETTER_AUTH_SECRET`. This isolates webhook-secret encryption from authentication-session secret rotation.

In development and test environments, if `WEBHOOK_ENCRYPTION_KEY` is not set, the implementation falls back to `BETTER_AUTH_SECRET`.

**Do not replace the production encryption key without first re-encrypting existing active webhook secret rows.** Existing ciphertext will no longer be decryptable using a different key. Follow the [Webhook Secret Encryption & Key Rotation Runbook](WEBHOOK_ENCRYPTION_ROTATION.md) for the required re-encryption procedure.

## Security Recommendations

- Always use HTTPS for receiving webhook events.
- Verify the signature before parsing or processing the request body.
- Enforce the five-minute timestamp tolerance, or a suitably strict tolerance for your deployment.
- Store signing secrets securely and rotate them if exposure is suspected.
- Deduplicate deliveries using the signed request body's `id`, scoped to the subscription whose secret verified the request. Do not rely on `X-Integra-Delivery` or `X-Integra-Event-Id` for deduplication.
- Return a successful 2xx response after accepting a valid event for processing.
- Keep webhook secrets and encryption keys out of source control and client-side code.
- Treat transcript and meeting data as sensitive, and enable transcript inclusion only when required.
- Make event processing safe to repeat because delivery attempts can be retried.
