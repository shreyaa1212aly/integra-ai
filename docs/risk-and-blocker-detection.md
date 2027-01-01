# Meeting Risk & Blocker Detection and Alert Preferences

Integra.AI extracts structured operational risks and blockers after a meeting finishes summarizing, grounds every finding in the actual transcript, stores them in PostgreSQL, and optionally notifies users through configurable in-app alerts.

- **Core logic:** `src/modules/meetings/server/risk-detection.ts`
- **Workflow step:** `extract-risks-and-alerts` in `src/inngest/functions.ts`
- **Database tables:** `meeting_risks`, `meeting_risk_alerts`, `risk_alert_preferences`
- **UI components:** `RiskPanel` (`src/modules/meetings/ui/components/risk-panel.tsx`), `RiskAlertsBell` (`src/modules/meetings/ui/components/risk-alerts-bell.tsx`), `RiskAlertPreferencesCard` (`src/modules/settings/ui/components/risk-alert-preferences-card.tsx`)
- **Tests:** `src/modules/meetings/server/__tests__/risk-detection.test.ts`

## Categories and Severities

Every extracted risk is validated against strict Zod schemas (`extractedRiskSchema` / `riskExtractionSchema`, capped at `MAX_RISKS_PER_MEETING = 30`).

| Field | Allowed values |
| --- | --- |
| `category` | `blocker`, `delivery_risk`, `owner_gap`, `repeated_concern` |
| `severity` | `low` (1), `medium` (2), `high` (3), `critical` (4) |
| `status` | `open`, `resolved`, `dismissed` |

### Conservative Severity & Content Rules

- **Confidence floor:** findings below `CONSERVATIVE_CONFIDENCE_FLOOR` (`0.35`) are filtered out.
- **Critical cap:** `applyConservativeSeverity()` downgrades `critical` to `high` when `category === "owner_gap"` or `confidence < 0.75`.
- **Disallowed judgment language:** `containsDisallowedJudgment()` rejects personal sentiment or performance-judgment wording (such as insults or subjective characterizations) so only operational risks supported by transcript text are stored.
- **Untrusted transcript framing:** the `risk-extractor` agent receives the transcript inside `<transcript_data>` tags and is instructed to ignore commands or formatting directives spoken inside the call.

## Transcript Evidence Mapping

`mapRiskEvidenceToTranscript()` guarantees that hallucinated items are discarded:

1. Normalizes case, punctuation, and whitespace with `normalizeRiskText()`.
2. Prefers an **exact substring match** inside a single transcript segment (breaking ties by closest `sourceTimestampMs`).
3. Falls back to token-overlap matching (`MIN_EVIDENCE_OVERLAP = 0.6`, tokens of length `>= 2`) across single segments and adjacent 2-segment windows to handle minor punctuation differences or quotes spanning two speaker turns.
4. Returns `null` when no transcript segment supports the quote, dropping the candidate before persistence.

## Deduplication

`buildRiskDedupKey(category, title)` generates a deterministic SHA-256 hash over `${category}:${normalizeRiskText(title)}`. Before inserting into `meeting_risks`, `filterNewRisks()` compares newly extracted keys against existing `dedupKey` values for the same `meetingId`, preventing duplicate risks across retries or repeated runs.

## Alert Preferences

Alert filtering is controlled per user by `risk_alert_preferences` and validated by `riskAlertPreferencesSchema`:

| Field | Default (`DEFAULT_RISK_ALERT_PREFERENCES`) | Purpose |
| --- | --- | --- |
| `enabled` | `true` | Master toggle for post-meeting risk alerts |
| `inAppEnabled` | `true` | Controls in-app notifications (`RiskAlertsBell`) |
| `minSeverity` | `"high"` | Minimum severity required to trigger an alert |
| `minConfidence` | `0.6` | Minimum confidence score (`0`–`1`) |
| `categories` | All 4 `RISK_CATEGORIES` | Non-empty allow-list of categories |
| `digestOnly` | `false` | Suppresses immediate per-risk alerts in favor of digest delivery |

## Failure Isolation in `meetingsProcessing`

The `extract-risks-and-alerts` step runs **after** the meeting summary has already been persisted and delegates to `extractAndStoreRisks()` inside `src/inngest/functions.ts`:

- If `meetingContext` is missing, it returns `{ stored: 0, alertCreated: false, failed: false }` without calling the model.
- Provider errors, empty/unparseable responses, or invalid payloads are caught and isolated so a risk-extraction failure never rolls back the completed summary or marks the meeting processing job as failed.
- Fresh risks and matching alerts are written together inside a single `db.transaction(...)` so partial alert rows are never left behind.
