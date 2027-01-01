import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  computeSpeakerAnalytics,
  formatTalkDuration,
  UNKNOWN_SPEAKER_ID,
} from "../speaker-analytics";

describe("computeSpeakerAnalytics", () => {
  it("returns empty summary for empty transcript", () => {
    assert.deepEqual(computeSpeakerAnalytics([]), {
      totalTalkTimeMs: 0,
      totalTurns: 0,
      speakers: [],
    });
  });

  it("computes duration, turns, longest monologue, and percentage sorted descending", () => {
    const result = computeSpeakerAnalytics([
      { speaker_id: "alice", start_ts: 0, stop_ts: 30_000 },
      { speaker_id: "bob", start_ts: 30_000, stop_ts: 40_000 },
      { speaker_id: "alice", start_ts: 40_000, stop_ts: 90_000 },
      { speaker_id: "bob", start_ts: 90_000, stop_ts: 100_000 },
    ]);

    assert.equal(result.totalTalkTimeMs, 100_000);
    assert.equal(result.totalTurns, 4);
    assert.deepEqual(result.speakers, [
      {
        speakerId: "alice",
        totalDurationMs: 80_000,
        turnCount: 2,
        longestMonologueMs: 50_000,
        percentage: 80,
      },
      {
        speakerId: "bob",
        totalDurationMs: 20_000,
        turnCount: 2,
        longestMonologueMs: 10_000,
        percentage: 20,
      },
    ]);
  });

  it("rounds percentages to one decimal place", () => {
    const result = computeSpeakerAnalytics([
      { speaker_id: "s1", start_ts: 0, stop_ts: 1_000 },
      { speaker_id: "s2", start_ts: 1_000, stop_ts: 2_000 },
      { speaker_id: "s3", start_ts: 2_000, stop_ts: 3_000 },
    ]);

    assert.equal(result.totalTalkTimeMs, 3_000);
    for (const speaker of result.speakers) {
      assert.equal(speaker.percentage, 33.3);
    }
  });

  it("skips segments with invalid, negative, or reversed timestamps", () => {
    const result = computeSpeakerAnalytics([
      { speaker_id: "alice", start_ts: 1_000, stop_ts: 6_000 },
      { speaker_id: "bob", start_ts: 10_000, stop_ts: 5_000 },
      { speaker_id: "carol", start_ts: -500, stop_ts: 1_000 },
      { speaker_id: "dave", start_ts: Number.NaN, stop_ts: 2_000 },
      { speaker_id: "eve", start_ts: 0, stop_ts: Number.POSITIVE_INFINITY },
    ]);

    assert.equal(result.totalTalkTimeMs, 5_000);
    assert.equal(result.totalTurns, 1);
    assert.deepEqual(
      result.speakers.map((s) => s.speakerId),
      ["alice"]
    );
  });

  it("handles zero-duration valid segments without dividing by zero", () => {
    const result = computeSpeakerAnalytics([
      { speaker_id: "alice", start_ts: 1_000, stop_ts: 1_000 },
    ]);

    assert.deepEqual(result, {
      totalTalkTimeMs: 0,
      totalTurns: 1,
      speakers: [
        {
          speakerId: "alice",
          totalDurationMs: 0,
          turnCount: 1,
          longestMonologueMs: 0,
          percentage: 0,
        },
      ],
    });
  });

  it("groups missing or blank speaker IDs under unknown", () => {
    const result = computeSpeakerAnalytics([
      { speaker_id: "", start_ts: 0, stop_ts: 2_000 },
      { speaker_id: "   ", start_ts: 2_000, stop_ts: 5_000 },
      { speaker_id: " alice ", start_ts: 5_000, stop_ts: 6_000 },
    ]);

    assert.deepEqual(result.speakers, [
      {
        speakerId: UNKNOWN_SPEAKER_ID,
        totalDurationMs: 5_000,
        turnCount: 2,
        longestMonologueMs: 3_000,
        percentage: 83.3,
      },
      {
        speakerId: "alice",
        totalDurationMs: 1_000,
        turnCount: 1,
        longestMonologueMs: 1_000,
        percentage: 16.7,
      },
    ]);
  });

  it("breaks ties by turn count descending, then speakerId ascending", () => {
    const result = computeSpeakerAnalytics([
      { speaker_id: "zoe", start_ts: 0, stop_ts: 2_000 },
      { speaker_id: "zoe", start_ts: 2_000, stop_ts: 4_000 },
      { speaker_id: "amy", start_ts: 4_000, stop_ts: 6_000 },
      { speaker_id: "amy", start_ts: 6_000, stop_ts: 8_000 },
      { speaker_id: "ben", start_ts: 8_000, stop_ts: 12_000 },
    ]);

    assert.deepEqual(
      result.speakers.map((s) => s.speakerId),
      ["amy", "zoe", "ben"]
    );
  });
});

describe("formatTalkDuration", () => {
  it("formats durations cleanly across units", () => {
    assert.equal(formatTalkDuration(0), "0s");
    assert.equal(formatTalkDuration(-100), "0s");
    assert.equal(formatTalkDuration(Number.NaN), "0s");
    assert.equal(formatTalkDuration(450), "<1s");
    assert.equal(formatTalkDuration(12_400), "12s");
    assert.equal(formatTalkDuration(60_000), "1m");
    assert.equal(formatTalkDuration(95_000), "1m 35s");
    assert.equal(formatTalkDuration(3_600_000), "1h");
    assert.equal(formatTalkDuration(3_900_000), "1h 5m");
  });
});
