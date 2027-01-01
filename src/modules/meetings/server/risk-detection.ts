import { createHash } from "node:crypto";

import { z } from "zod";

/**
 * Pure helpers for meeting risk & blocker detection and post-meeting alerts (issue #221).
 *
 * Free of database and network calls so extraction validation, transcript
 * evidence mapping, conservative severity rules, deduplication, owner resolution,
 * access control, alert evaluation, and provider-failure isolation can be unit
 * tested directly.
 */

export const RISK_CATEGORIES = [
  "blocker",
  "delivery_risk",
  "owner_gap",
  "repeated_concern",
] as const;

export const RISK_SEVERITIES = [
  "low",
  "medium",
  "high",
  "critical",
] as const;

export const RISK_STATUSES = ["open", "resolved", "dismissed"] as const;

export type RiskCategory = (typeof RISK_CATEGORIES)[number];
export type RiskSeverity = (typeof RISK_SEVERITIES)[number];
export type RiskStatus = (typeof RISK_STATUSES)[number];

export const SEVERITY_RANK: Record<RiskSeverity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

export const CONSERVATIVE_CONFIDENCE_FLOOR = 0.35;
const CRITICAL_CONFIDENCE_THRESHOLD = 0.75;
const MAX_RISKS_PER_MEETING = 30;
const MIN_EVIDENCE_OVERLAP = 0.6;

export interface TranscriptSegment {
  speaker_id?: string;
  text: string;
  start_ts: number;
  stop_ts?: number;
}

export const extractedRiskSchema = z.object({
  category: z.enum(RISK_CATEGORIES),
  severity: z.enum(RISK_SEVERITIES),
  title: z.string().trim().min(1).max(240),
  description: z.string().trim().min(1).max(1_000).nullish(),
  ownerName: z.string().trim().min(1).max(120).nullish(),
  sourceEvidence: z.string().trim().min(1).max(1_000),
  sourceTimestampMs: z.number().finite().nonnegative().nullish(),
  confidence: z.number().finite().min(0).max(1),
});

export type ExtractedRisk = z.infer<typeof extractedRiskSchema>;

export const riskExtractionSchema = z.object({
  risks: z.array(extractedRiskSchema).max(MAX_RISKS_PER_MEETING),
});

export interface RiskAlertPreferences {
  enabled: boolean;
  inAppEnabled: boolean;
  minSeverity: RiskSeverity;
  minConfidence: number;
  categories: RiskCategory[];
  digestOnly: boolean;
}

export const DEFAULT_RISK_ALERT_PREFERENCES: RiskAlertPreferences = {
  enabled: true,
  inAppEnabled: true,
  minSeverity: "high",
  minConfidence: 0.6,
  categories: [...RISK_CATEGORIES],
  digestOnly: false,
};

export const riskAlertPreferencesSchema = z.object({
  enabled: z.boolean(),
  inAppEnabled: z.boolean(),
  minSeverity: z.enum(RISK_SEVERITIES),
  minConfidence: z.number().finite().min(0).max(1),
  categories: z.array(z.enum(RISK_CATEGORIES)).min(1),
  digestOnly: z.boolean(),
});

/**
 * Parse and validate raw provider output. Accepts a JSON string (optionally
 * wrapped in a markdown code fence) or an already-parsed object.
 */
export function parseRiskExtraction(raw: unknown): ExtractedRisk[] {
  let value: unknown = raw;

  if (typeof raw === "string") {
    const unfenced = raw
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
    value = JSON.parse(unfenced);
  }

  return riskExtractionSchema.parse(value).risks;
}

/** Collapse case, punctuation, and whitespace for stable text comparison. */
export function normalizeRiskText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildRiskDedupKey(
  category: RiskCategory,
  title: string
): string {
  return createHash("sha256")
    .update(`${category}:${normalizeRiskText(title)}`)
    .digest("hex");
}

const DISALLOWED_JUDGMENT_PATTERN =
  /\b(lazy|incompetent|useless|toxic|hostile|dishonest|unprofessional|bad attitude|underperforming|slacking|careless|clueless)\b/i;

/**
 * Reject personal sentiment or performance-judgment language that should never
 * be synthesized as an operational risk without explicit evidence.
 */
export function containsDisallowedJudgment(
  title: string,
  description?: string | null
): boolean {
  return (
    DISALLOWED_JUDGMENT_PATTERN.test(title) ||
    (typeof description === "string" &&
      DISALLOWED_JUDGMENT_PATTERN.test(description))
  );
}

/**
 * Define severity conservatively:
 * - Owner gaps do not escalate to critical on their own.
 * - Critical severity requires high confidence (>= 0.75); otherwise cap at high.
 */
export function applyConservativeSeverity(
  severity: RiskSeverity,
  confidence: number,
  category: RiskCategory
): RiskSeverity {
  if (severity === "critical") {
    if (category === "owner_gap" || confidence < CRITICAL_CONFIDENCE_THRESHOLD) {
      return "high";
    }
  }
  return severity;
}

function tokenize(normalizedText: string): string[] {
  return normalizedText.split(" ").filter((token) => token.length >= 2);
}

function computeTokenOverlap(needleTokens: string[], haystackTokens: string[]): number {
  if (needleTokens.length === 0 || haystackTokens.length === 0) return 0;
  const haystackSet = new Set(haystackTokens);
  let matched = 0;
  for (const token of needleTokens) {
    if (haystackSet.has(token)) matched += 1;
  }
  return matched / needleTokens.length;
}

export interface EvidenceMatch {
  sourceEvidence: string;
  sourceTimestampMs: number;
}

/**
 * Verify that `sourceEvidence` is grounded in the actual transcript and map it
 * to the matching segment's `start_ts` timestamp. Returns `null` when no
 * transcript segment supports the quote so hallucinated findings are discarded.
 */
export function mapRiskEvidenceToTranscript(
  item: Pick<ExtractedRisk, "sourceEvidence" | "sourceTimestampMs">,
  transcript: TranscriptSegment[]
): EvidenceMatch | null {
  if (transcript.length === 0) return null;

  const normalizedQuote = normalizeRiskText(item.sourceEvidence);
  if (!normalizedQuote) return null;

  const quoteTokens = tokenize(normalizedQuote);
  if (quoteTokens.length === 0) return null;

  const normalizedSegments = transcript.map((segment) => ({
    segment,
    normalized: normalizeRiskText(segment.text),
    tokens: tokenize(normalizeRiskText(segment.text)),
  }));

  // 1. Prefer exact substring matches in a single segment; break ties using the
  //    closest timestamp when the model provided one.
  const exactMatches = normalizedSegments.filter(({ normalized }) =>
    normalized.includes(normalizedQuote)
  );

  if (exactMatches.length > 0) {
    const best = pickClosestSegment(exactMatches, item.sourceTimestampMs);
    const ts = sanitizeTimestampMs(best.segment.start_ts);
    if (ts === null) return null;
    return {
      sourceEvidence: item.sourceEvidence.trim(),
      sourceTimestampMs: ts,
    };
  }

  // 2. Fallback: check single segments and adjacent 2-segment windows for high
  //    token overlap (handles quotes spanning two turns or minor punctuation edits).
  let bestScore = 0;
  let bestSegment: TranscriptSegment | null = null;

  for (let i = 0; i < normalizedSegments.length; i += 1) {
    const singleScore = computeTokenOverlap(
      quoteTokens,
      normalizedSegments[i].tokens
    );
    if (singleScore > bestScore) {
      bestScore = singleScore;
      bestSegment = normalizedSegments[i].segment;
    }

    if (i + 1 < normalizedSegments.length) {
      const windowTokens = [
        ...normalizedSegments[i].tokens,
        ...normalizedSegments[i + 1].tokens,
      ];
      const windowScore = computeTokenOverlap(quoteTokens, windowTokens);
      if (windowScore > bestScore) {
        bestScore = windowScore;
        bestSegment = normalizedSegments[i].segment;
      }
    }
  }

  if (bestScore < MIN_EVIDENCE_OVERLAP || !bestSegment) {
    return null;
  }

  const ts = sanitizeTimestampMs(bestSegment.start_ts);
  if (ts === null) return null;

  return {
    sourceEvidence: item.sourceEvidence.trim(),
    sourceTimestampMs: ts,
  };
}

function pickClosestSegment<T extends { segment: TranscriptSegment }>(
  matches: T[],
  hintTimestampMs: number | null | undefined
): T {
  if (
    typeof hintTimestampMs !== "number" ||
    !Number.isFinite(hintTimestampMs) ||
    matches.length === 1
  ) {
    return matches[0];
  }

  return matches.reduce((best, current) => {
    const bestDiff = Math.abs(best.segment.start_ts - hintTimestampMs);
    const currentDiff = Math.abs(current.segment.start_ts - hintTimestampMs);
    return currentDiff < bestDiff ? current : best;
  });
}

function sanitizeTimestampMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.round(value);
}

export interface PreparedRisk extends ExtractedRisk {
  sourceTimestampMs: number;
  dedupKey: string;
}

/**
 * Filter extracted risks down to evidence-backed, non-judgmental items with
 * conservative severity, and deduplicate within the batch keeping the highest
 * confidence copy for each dedup key.
 */
export function prepareAndDedupeRisks(
  items: ExtractedRisk[],
  transcript: TranscriptSegment[]
): PreparedRisk[] {
  const byKey = new Map<string, PreparedRisk>();

  for (const item of items) {
    if (item.confidence < CONSERVATIVE_CONFIDENCE_FLOOR) continue;
    if (containsDisallowedJudgment(item.title, item.description)) continue;

    const evidence = mapRiskEvidenceToTranscript(item, transcript);
    if (!evidence) continue;

    const conservativeSeverity = applyConservativeSeverity(
      item.severity,
      item.confidence,
      item.category
    );
    const dedupKey = buildRiskDedupKey(item.category, item.title);
    const existing = byKey.get(dedupKey);

    if (!existing || item.confidence > existing.confidence) {
      byKey.set(dedupKey, {
        ...item,
        severity: conservativeSeverity,
        sourceEvidence: evidence.sourceEvidence,
        sourceTimestampMs: evidence.sourceTimestampMs,
        dedupKey,
      });
    }
  }

  return [...byKey.values()];
}

/**
 * Drop risks that already exist for the meeting, so reprocessing never creates
 * duplicate records or resets resolved/dismissed findings.
 */
export function filterNewRisks(
  risks: PreparedRisk[],
  existingDedupKeys: Iterable<string>
): PreparedRisk[] {
  const existing = new Set(existingDedupKeys);
  return risks.filter((risk) => !existing.has(risk.dedupKey));
}

export interface OwnerCandidate {
  id: string;
  name: string;
  email: string;
}

/**
 * Link a suggested owner name only when it unambiguously matches a person
 * participating in or owning the meeting.
 */
export function resolveRiskOwner(
  ownerName: string | null | undefined,
  candidates: OwnerCandidate[]
): OwnerCandidate | null {
  const needle = ownerName?.trim().toLowerCase();
  if (!needle) return null;

  const matches = candidates.filter(
    (candidate) =>
      candidate.name.trim().toLowerCase() === needle ||
      candidate.email.trim().toLowerCase() === needle
  );

  return matches.length === 1 ? matches[0] : null;
}

/**
 * Enforce workspace/user scoping on risk records and alert preferences.
 */
export function hasRiskAccess(
  resourceUserId: string | null | undefined,
  actorUserId: string | null | undefined
): boolean {
  return Boolean(
    resourceUserId && actorUserId && resourceUserId === actorUserId
  );
}

export interface RiskEdit {
  category?: RiskCategory;
  severity?: RiskSeverity;
  status?: RiskStatus;
  title?: string;
  description?: string | null;
  ownerName?: string | null;
  ownerUserId?: string | null;
}

export interface RiskUpdateFields {
  category: RiskCategory;
  severity: RiskSeverity;
  status: RiskStatus;
  title: string;
  description: string | null;
  ownerName: string | null;
  ownerUserId: string | null;
  dedupKey: string;
  resolvedAt: Date | null;
  dismissedAt: Date | null;
  updatedAt: Date;
}

/**
 * Compute consistent update fields for editing, resolving, dismissing, or
 * reopening a meeting risk.
 */
export function buildRiskUpdate(
  current: {
    category: RiskCategory;
    severity: RiskSeverity;
    status: RiskStatus;
    title: string;
    description: string | null;
    ownerName: string | null;
    ownerUserId: string | null;
    resolvedAt: Date | null;
    dismissedAt: Date | null;
  },
  edit: RiskEdit,
  now: Date = new Date()
): RiskUpdateFields {
  const category = edit.category ?? current.category;
  const severity = edit.severity ?? current.severity;
  const status = edit.status ?? current.status;
  const title = (edit.title ?? current.title).trim();

  const resolvedAt =
    status === "resolved" ? (current.resolvedAt ?? now) : null;
  const dismissedAt =
    status === "dismissed" ? (current.dismissedAt ?? now) : null;

  return {
    category,
    severity,
    status,
    title,
    description:
      edit.description === undefined
        ? current.description
        : edit.description?.trim() || null,
    ownerName:
      edit.ownerName === undefined
        ? current.ownerName
        : edit.ownerName?.trim() || null,
    ownerUserId:
      edit.ownerUserId === undefined ? current.ownerUserId : edit.ownerUserId,
    dedupKey: buildRiskDedupKey(category, title),
    resolvedAt,
    dismissedAt,
    updatedAt: now,
  };
}

export interface AlertCandidateRisk {
  id: string;
  category: RiskCategory;
  severity: RiskSeverity;
  title: string;
  confidence: number;
  status?: RiskStatus;
}

export type RiskAlertDeliveryMode = "immediate" | "digest";

export interface PostMeetingRiskAlertPayload {
  highestSeverity: RiskSeverity;
  riskCount: number;
  summary: string;
  riskIds: string[];
  dedupKey: string;
  deliveryMode: RiskAlertDeliveryMode;
}

function sortRisksByPriority<T extends AlertCandidateRisk>(risks: readonly T[]): T[] {
  return [...risks].sort((a, b) => {
    const severityDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (severityDiff !== 0) {
      return severityDiff;
    }
    const confidenceDiff = b.confidence - a.confidence;
    if (confidenceDiff !== 0) {
      return confidenceDiff;
    }
    return a.id.localeCompare(b.id);
  });
}

function formatCategoryBreakdown(risks: readonly AlertCandidateRisk[]): string {
  const counts = new Map<RiskCategory, number>();
  for (const risk of risks) {
    counts.set(risk.category, (counts.get(risk.category) ?? 0) + 1);
  }
  return RISK_CATEGORIES.filter((category) => counts.has(category))
    .map((category) => `${counts.get(category)} ${category}`)
    .join(", ");
}

export function buildRiskAlertDedupKey(
  riskIds: readonly string[],
  deliveryMode: RiskAlertDeliveryMode
): string {
  const normalizedIds = [...new Set(riskIds)].sort();
  const payload =
    deliveryMode === "digest"
      ? `digest:${normalizedIds.join(",")}`
      : normalizedIds.join(",");
  return createHash("sha256").update(payload).digest("hex");
}

export function formatRiskAlertSummary(
  risks: readonly AlertCandidateRisk[],
  meetingName: string,
  deliveryMode: RiskAlertDeliveryMode
): string {
  const safeMeetingName = meetingName.trim() || "Meeting";
  if (risks.length === 0) {
    return `All tracked risks resolved or removed in ${safeMeetingName}`;
  }
  const sorted = sortRisksByPriority(risks);
  const highestSeverity = sorted[0].severity;

  if (deliveryMode === "digest") {
    const breakdown = formatCategoryBreakdown(sorted);
    const label = sorted.length === 1 ? "risk" : "risks";
    return `Digest (${sorted.length} ${highestSeverity}-priority ${label} in ${safeMeetingName}): ${breakdown}; top: ${sorted[0].title}`;
  }

  return sorted.length === 1
    ? `${highestSeverity.toUpperCase()} risk in ${safeMeetingName}: ${sorted[0].title}`
    : `${sorted.length} ${highestSeverity}-priority risks detected in ${safeMeetingName} (top: ${sorted[0].title})`;
}

export function isDigestAlertSummary(summary: string): boolean {
  return summary.startsWith("Digest (");
}

/**
 * Evaluate newly stored risks against the user's post-meeting alert
 * preferences. Returns null when alerts are disabled or no finding clears
 * the severity, confidence, and category filters. When `preferences.digestOnly`
 * is enabled, groups matching findings into a labeled digest alert payload
 * instead of silently dropping notifications.
 */
export function evaluatePostMeetingRiskAlert(
  risks: AlertCandidateRisk[],
  preferences: RiskAlertPreferences,
  meetingName: string
): PostMeetingRiskAlertPayload | null {
  if (!preferences.enabled || !preferences.inAppEnabled) {
    return null;
  }

  const allowedCategories = new Set(preferences.categories);
  const minRank = SEVERITY_RANK[preferences.minSeverity];

  const matching = risks.filter(
    (risk) =>
      (risk.status ?? "open") === "open" &&
      SEVERITY_RANK[risk.severity] >= minRank &&
      risk.confidence >= preferences.minConfidence &&
      allowedCategories.has(risk.category)
  );

  if (matching.length === 0) {
    return null;
  }

  const sorted = sortRisksByPriority(matching);
  const highestSeverity = sorted[0].severity;
  const riskIds = sorted.map((risk) => risk.id).sort();
  const deliveryMode: RiskAlertDeliveryMode = preferences.digestOnly
    ? "digest"
    : "immediate";
  const dedupKey = buildRiskAlertDedupKey(riskIds, deliveryMode);
  const summary = formatRiskAlertSummary(sorted, meetingName, deliveryMode);

  return {
    highestSeverity,
    riskCount: sorted.length,
    summary,
    riskIds,
    dedupKey,
    deliveryMode,
  };
}

export interface StoredRiskAlertRecord {
  id: string;
  userId: string;
  meetingId: string;
  highestSeverity: RiskSeverity;
  riskCount: number;
  summary: string;
  riskIds: string[];
  acknowledgedAt: Date | null;
  dedupKey: string;
}

export interface ReconciledRiskAlertUpdate {
  id: string;
  riskIds: string[];
  riskCount: number;
  highestSeverity: RiskSeverity;
  summary: string;
  acknowledgedAt: Date | null;
  autoAcknowledged: boolean;
  dedupKey: string;
  changed: boolean;
}

/**
 * Reconcile a single stored risk alert after one or more risks have been
 * resolved, dismissed, deleted, or modified. Preserves unrelated users' alerts
 * and still-open risk IDs, auto-acknowledges alerts with zero remaining open
 * risks, and behaves idempotently on repeated runs.
 */
export function reconcileRiskAlert(
  alert: StoredRiskAlertRecord,
  options: {
    actorUserId?: string;
    closedOrDeletedRiskIds?: readonly string[];
    openRisks?: readonly AlertCandidateRisk[];
    meetingName?: string;
    digestOnly?: boolean;
    existingDedupKeys?: ReadonlySet<string>;
    now?: Date;
  }
): ReconciledRiskAlertUpdate {
  if (
    options.actorUserId !== undefined &&
    !hasRiskAccess(alert.userId, options.actorUserId)
  ) {
    return {
      id: alert.id,
      riskIds: alert.riskIds,
      riskCount: alert.riskCount,
      highestSeverity: alert.highestSeverity,
      summary: alert.summary,
      acknowledgedAt: alert.acknowledgedAt,
      autoAcknowledged: false,
      dedupKey: alert.dedupKey,
      changed: false,
    };
  }

  const closedSet = new Set(options.closedOrDeletedRiskIds ?? []);
  const openRiskMap = new Map<string, AlertCandidateRisk>();
  if (options.openRisks) {
    for (const risk of options.openRisks) {
      if ((risk.status ?? "open") === "open" && !closedSet.has(risk.id)) {
        openRiskMap.set(risk.id, risk);
      }
    }
  }

  const originalNormalized = [...new Set(alert.riskIds)].sort();
  const nextRiskIds = originalNormalized.filter((id) => {
    if (closedSet.has(id)) {
      return false;
    }
    if (options.openRisks !== undefined) {
      return openRiskMap.has(id);
    }
    return true;
  });

  const now = options.now ?? new Date();
  const deliveryMode: RiskAlertDeliveryMode =
    options.digestOnly ?? isDigestAlertSummary(alert.summary)
      ? "digest"
      : "immediate";
  const meetingLabel = options.meetingName ?? "Meeting";

  if (nextRiskIds.length === 0) {
    const resolvedAck = alert.acknowledgedAt ?? now;
    const autoAcknowledged = alert.acknowledgedAt === null;
    const zeroSummary = formatRiskAlertSummary([], meetingLabel, deliveryMode);
    const changed =
      alert.riskIds.length > 0 ||
      alert.riskCount !== 0 ||
      alert.acknowledgedAt === null;

    return {
      id: alert.id,
      riskIds: [],
      riskCount: 0,
      highestSeverity: alert.highestSeverity,
      summary: changed ? zeroSummary : alert.summary,
      acknowledgedAt: resolvedAck,
      autoAcknowledged,
      dedupKey: alert.dedupKey,
      changed,
    };
  }

  const idsEqual =
    nextRiskIds.length === originalNormalized.length &&
    nextRiskIds.every((id, idx) => id === originalNormalized[idx]);

  const remainingOpenRisks = options.openRisks
    ? nextRiskIds
        .map((id) => openRiskMap.get(id))
        .filter((risk): risk is AlertCandidateRisk => risk !== undefined)
    : [];

  const sortedRemaining =
    remainingOpenRisks.length > 0
      ? sortRisksByPriority(remainingOpenRisks)
      : [];
  const nextSeverity =
    sortedRemaining.length > 0
      ? sortedRemaining[0].severity
      : alert.highestSeverity;
  const nextSummary =
    sortedRemaining.length > 0
      ? formatRiskAlertSummary(sortedRemaining, meetingLabel, deliveryMode)
      : alert.summary;

  const changed =
    !idsEqual ||
    alert.riskCount !== nextRiskIds.length ||
    alert.highestSeverity !== nextSeverity ||
    alert.summary !== nextSummary;

  if (!changed) {
    return {
      id: alert.id,
      riskIds: alert.riskIds,
      riskCount: alert.riskCount,
      highestSeverity: alert.highestSeverity,
      summary: alert.summary,
      acknowledgedAt: alert.acknowledgedAt,
      autoAcknowledged: false,
      dedupKey: alert.dedupKey,
      changed: false,
    };
  }

  const candidateDedupKey = buildRiskAlertDedupKey(nextRiskIds, deliveryMode);
  const dedupKey =
    candidateDedupKey !== alert.dedupKey &&
    options.existingDedupKeys?.has(candidateDedupKey)
      ? alert.dedupKey
      : candidateDedupKey;

  return {
    id: alert.id,
    riskIds: nextRiskIds,
    riskCount: nextRiskIds.length,
    highestSeverity: nextSeverity,
    summary: nextSummary,
    acknowledgedAt: alert.acknowledgedAt,
    autoAcknowledged: false,
    dedupKey,
    changed: true,
  };
}

export interface ReconcileStoreDeps {
  loadMeetingAlerts: (
    userId: string,
    meetingId: string
  ) => Promise<StoredRiskAlertRecord[]>;
  loadOpenMeetingRisks: (
    userId: string,
    meetingId: string
  ) => Promise<AlertCandidateRisk[]>;
  updateAlert: (update: ReconciledRiskAlertUpdate) => Promise<void>;
}

/**
 * Reconcile all persisted alerts referencing a meeting for the owning user
 * after risks are resolved, dismissed, deleted, or modified.
 */
export async function reconcileMeetingRiskAlerts(
  deps: ReconcileStoreDeps,
  params: {
    userId: string;
    meetingId: string;
    meetingName: string;
    closedOrDeletedRiskIds?: readonly string[];
    digestOnly?: boolean;
    now?: Date;
  }
): Promise<{ updatedCount: number; autoAcknowledgedCount: number }> {
  const alerts = await deps.loadMeetingAlerts(params.userId, params.meetingId);
  if (alerts.length === 0) {
    return { updatedCount: 0, autoAcknowledgedCount: 0 };
  }

  const openRisks = await deps.loadOpenMeetingRisks(
    params.userId,
    params.meetingId
  );
  const existingDedupKeys = new Set(alerts.map((alert) => alert.dedupKey));

  let updatedCount = 0;
  let autoAcknowledgedCount = 0;

  for (const alert of alerts) {
    const result = reconcileRiskAlert(alert, {
      actorUserId: params.userId,
      closedOrDeletedRiskIds: params.closedOrDeletedRiskIds,
      openRisks,
      meetingName: params.meetingName,
      digestOnly: params.digestOnly,
      existingDedupKeys,
      now: params.now,
    });

    if (result.changed) {
      if (result.dedupKey !== alert.dedupKey) {
        existingDedupKeys.delete(alert.dedupKey);
        existingDedupKeys.add(result.dedupKey);
      }
      await deps.updateAlert(result);
      updatedCount += 1;
      if (result.autoAcknowledged) {
        autoAcknowledgedCount += 1;
      }
    }
  }

  return { updatedCount, autoAcknowledgedCount };
}

export interface PersistRiskAlertDeps {
  findLatestUnackedAlert: () => Promise<{ id: string; dedupKey: string } | null>;
  hasDedupKeyConflict: (excludeAlertId: string, dedupKey: string) => Promise<boolean>;
  updateUnackedAlert: (
    alertId: string,
    payload: PostMeetingRiskAlertPayload
  ) => Promise<boolean>;
  insertAlertIfAbsent: (payload: PostMeetingRiskAlertPayload) => Promise<boolean>;
}

/**
 * Persist a post-meeting alert idempotently across retries and concurrent
 * user acknowledgements:
 * - For digest mode with an existing unacknowledged alert whose dedupKey already
 *   matches, treats the retry as a no-op (`alertCreated: false`).
 * - Updates unacknowledged digest alerts only with an `acknowledgedAt IS NULL`
 *   guard; if a concurrent acknowledgment claimed the row (`updated === false`),
 *   falls back to inserting a fresh alert rather than overwriting.
 */
export async function persistPostMeetingRiskAlert(
  deps: PersistRiskAlertDeps,
  alertPayload: PostMeetingRiskAlertPayload | null
): Promise<{ alertCreated: boolean; action: "none" | "deduped" | "updated_digest" | "inserted" }> {
  if (!alertPayload) {
    return { alertCreated: false, action: "none" };
  }

  if (alertPayload.deliveryMode === "digest") {
    const existingUnackedAlert = await deps.findLatestUnackedAlert();
    if (existingUnackedAlert) {
      if (existingUnackedAlert.dedupKey === alertPayload.dedupKey) {
        return { alertCreated: false, action: "deduped" };
      }

      const conflicting = await deps.hasDedupKeyConflict(
        existingUnackedAlert.id,
        alertPayload.dedupKey
      );
      if (!conflicting) {
        const updated = await deps.updateUnackedAlert(
          existingUnackedAlert.id,
          alertPayload
        );
        if (updated) {
          return { alertCreated: true, action: "updated_digest" };
        }
      }
    }
  }

  const inserted = await deps.insertAlertIfAbsent(alertPayload);
  return {
    alertCreated: inserted,
    action: inserted ? "inserted" : "deduped",
  };
}

export interface RiskExtractionOutcome {
  stored: number;
  alertCreated: boolean;
  failed: boolean;
}

/**
 * Run risk extraction, transcript evidence verification, storage, and
 * post-meeting alert creation with full failure isolation: provider, parsing,
 * or persistence errors are logged via `onError` and never propagate to abort
 * or overwrite the standard meeting summary.
 */
export async function extractAndStoreRisks(options: {
  transcript: TranscriptSegment[];
  extract: () => Promise<unknown>;
  store: (risks: PreparedRisk[]) => Promise<{
    storedCount: number;
    alertCreated: boolean;
  }>;
  onError?: (error: unknown) => void;
}): Promise<RiskExtractionOutcome> {
  try {
    if (options.transcript.length === 0) {
      return { stored: 0, alertCreated: false, failed: false };
    }
    const raw = await options.extract();
    const parsed = parseRiskExtraction(raw);
    const prepared = prepareAndDedupeRisks(parsed, options.transcript);
    if (prepared.length === 0) {
      return { stored: 0, alertCreated: false, failed: false };
    }
    const result = await options.store(prepared);
    return {
      stored: result.storedCount,
      alertCreated: result.alertCreated,
      failed: false,
    };
  } catch (error) {
    options.onError?.(error);
    return { stored: 0, alertCreated: false, failed: true };
  }
}
