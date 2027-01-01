import type { StreamTranscriptItem } from "../types";

export const UNKNOWN_SPEAKER_ID = "unknown";

export interface SpeakerMetric {
  speakerId: string;
  totalDurationMs: number;
  turnCount: number;
  longestMonologueMs: number;
  percentage: number;
}

export interface SpeakerAnalyticsSummary {
  totalTalkTimeMs: number;
  totalTurns: number;
  speakers: SpeakerMetric[];
}

type TranscriptSegmentInput = Pick<
  StreamTranscriptItem,
  "speaker_id" | "start_ts" | "stop_ts"
>;

/**
 * Compute per-speaker talk duration, turn count, longest monologue, and
 * percentage share from parsed transcript segments (timestamps in ms).
 *
 * Segments with non-finite, negative, or reversed timestamps are skipped so
 * malformed timing entries cannot distort totals or produce NaN values.
 */
export function computeSpeakerAnalytics(
  segments: ReadonlyArray<TranscriptSegmentInput>
): SpeakerAnalyticsSummary {
  const bySpeaker = new Map<
    string,
    {
      totalDurationMs: number;
      turnCount: number;
      longestMonologueMs: number;
    }
  >();

  let totalTalkTimeMs = 0;
  let totalTurns = 0;

  for (const segment of segments) {
    const startMs = segment?.start_ts;
    const stopMs = segment?.stop_ts;

    if (
      typeof startMs !== "number" ||
      typeof stopMs !== "number" ||
      !Number.isFinite(startMs) ||
      !Number.isFinite(stopMs) ||
      startMs < 0 ||
      stopMs < startMs
    ) {
      continue;
    }

    const durationMs = stopMs - startMs;
    const speakerId =
      typeof segment.speaker_id === "string" &&
      segment.speaker_id.trim().length > 0
        ? segment.speaker_id.trim()
        : UNKNOWN_SPEAKER_ID;

    const existing = bySpeaker.get(speakerId);
    if (existing) {
      existing.totalDurationMs += durationMs;
      existing.turnCount += 1;
      existing.longestMonologueMs = Math.max(
        existing.longestMonologueMs,
        durationMs
      );
    } else {
      bySpeaker.set(speakerId, {
        totalDurationMs: durationMs,
        turnCount: 1,
        longestMonologueMs: durationMs,
      });
    }

    totalTalkTimeMs += durationMs;
    totalTurns += 1;
  }

  const speakers: SpeakerMetric[] = Array.from(bySpeaker.entries())
    .map(([speakerId, stats]) => ({
      speakerId,
      totalDurationMs: stats.totalDurationMs,
      turnCount: stats.turnCount,
      longestMonologueMs: stats.longestMonologueMs,
      percentage:
        totalTalkTimeMs > 0
          ? Math.round((stats.totalDurationMs / totalTalkTimeMs) * 1000) / 10
          : 0,
    }))
    .sort((a, b) => {
      if (b.totalDurationMs !== a.totalDurationMs) {
        return b.totalDurationMs - a.totalDurationMs;
      }
      if (b.turnCount !== a.turnCount) {
        return b.turnCount - a.turnCount;
      }
      return a.speakerId.localeCompare(b.speakerId);
    });

  return {
    totalTalkTimeMs,
    totalTurns,
    speakers,
  };
}

/**
 * Format a talk-time duration in milliseconds into a compact human-readable
 * label (e.g. "0s", "<1s", "45s", "3m 12s", "1h 5m").
 */
export function formatTalkDuration(ms: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
    return "0s";
  }

  if (ms < 1000) {
    return "<1s";
  }

  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }

  if (minutes > 0) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }

  return `${seconds}s`;
}
