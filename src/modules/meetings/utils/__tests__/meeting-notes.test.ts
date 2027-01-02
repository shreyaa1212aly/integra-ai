import assert from "node:assert/strict";
import test from "node:test";

import {
  formatNoteTimestamp,
  sortMeetingNotes,
} from "../meeting-notes";

test("meeting notes sort by timestamp and keep untimed notes last", () => {
  const base = new Date("2026-01-01T00:00:00Z");
  const sorted = sortMeetingNotes([
    {
      id: "untimed",
      timestampMs: null,
      createdAt: new Date(base.getTime()),
    },
    {
      id: "later",
      timestampMs: 252000,
      createdAt: new Date(base.getTime() + 1000),
    },
    {
      id: "earlier",
      timestampMs: 12000,
      createdAt: new Date(base.getTime() + 2000),
    },
  ]);

  assert.deepEqual(
    sorted.map((note) => note.id),
    ["earlier", "later", "untimed"]
  );
});

test("meeting note timestamps format as minutes or hours", () => {
  assert.equal(formatNoteTimestamp(252000), "4:12");
  assert.equal(formatNoteTimestamp(3723000), "1:02:03");
  assert.equal(formatNoteTimestamp(null), null);
});
