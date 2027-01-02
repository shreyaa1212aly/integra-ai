import { describe, it } from "node:test";
import assert from "node:assert";

import {
  MEETING_NOTE_CONTENT_MAX_LENGTH,
  MEETING_NAME_MAX_LENGTH,
  meetingNoteCreateSchema,
  meetingNoteUpdateSchema,
  meetingsInsertSchema,
  meetingsUpdateSchema,
} from "../schemas";

describe("meeting name validation", () => {
  const meeting = { agentId: "agent-123" };

  it("accepts meeting names up to 200 characters for create and update", () => {
    const name = "a".repeat(MEETING_NAME_MAX_LENGTH);

    assert.strictEqual(
      meetingsInsertSchema.safeParse({ ...meeting, name }).success,
      true
    );
    assert.strictEqual(
      meetingsUpdateSchema.safeParse({
        ...meeting,
        id: "meeting-123",
        name,
      }).success,
      true
    );
  });

  it("rejects meeting names longer than 200 characters for create and update", () => {
    const name = "a".repeat(MEETING_NAME_MAX_LENGTH + 1);

    const insertResult = meetingsInsertSchema.safeParse({ ...meeting, name });
    assert.strictEqual(insertResult.success, false);
    assert.strictEqual(
      insertResult.error.issues[0]?.message,
      "Name must be 200 characters or fewer"
    );

    const updateResult = meetingsUpdateSchema.safeParse({
      ...meeting,
      id: "meeting-123",
      name,
    });
    assert.strictEqual(updateResult.success, false);
    assert.strictEqual(
      updateResult.error.issues[0]?.message,
      "Name must be 200 characters or fewer"
    );
  });
});

describe("meeting agenda validation", () => {
  const meeting = { name: "Planning meeting", agentId: "agent-123" };

  it("accepts omitted and null agendas for existing clients", () => {
    assert.strictEqual(meetingsInsertSchema.safeParse(meeting).success, true);
    assert.strictEqual(
      meetingsInsertSchema.safeParse({ ...meeting, agenda: null }).success,
      true
    );
    assert.strictEqual(
      meetingsUpdateSchema.safeParse({ ...meeting, id: "meeting-123" }).success,
      true
    );
  });

  it("accepts agendas up to 4,000 characters for create and update", () => {
    const agenda = "a".repeat(4_000);

    assert.strictEqual(
      meetingsInsertSchema.safeParse({ ...meeting, agenda }).success,
      true
    );
    assert.strictEqual(
      meetingsUpdateSchema.safeParse({
        ...meeting,
        id: "meeting-123",
        agenda,
      }).success,
      true
    );
  });

  it("rejects agendas longer than 4,000 characters for create and update", () => {
    const agenda = "a".repeat(4_001);

    assert.strictEqual(
      meetingsInsertSchema.safeParse({ ...meeting, agenda }).success,
      false
    );
    assert.strictEqual(
      meetingsUpdateSchema.safeParse({
        ...meeting,
        id: "meeting-123",
        agenda,
      }).success,
      false
    );
  });
});

describe("meeting scheduled time validation", () => {
  const meeting = { name: "Planning meeting", agentId: "agent-123" };

  it("accepts omitted and null scheduled times for backward compatibility", () => {
    assert.strictEqual(meetingsInsertSchema.safeParse(meeting).success, true);
    assert.strictEqual(
      meetingsInsertSchema.safeParse({ ...meeting, scheduledAt: null }).success,
      true
    );
    assert.strictEqual(
      meetingsUpdateSchema.safeParse({
        ...meeting,
        id: "meeting-123",
        scheduledAt: null,
      }).success,
      true
    );
    assert.strictEqual(
      meetingsUpdateSchema.safeParse({ ...meeting, id: "meeting-123" }).success,
      true
    );
  });

  it("accepts ISO timestamps and rejects invalid scheduled times", () => {
    assert.strictEqual(
      meetingsInsertSchema.safeParse({
        ...meeting,
        scheduledAt: "2026-10-31T23:45:00.000Z",
      }).success,
      true
    );
    assert.strictEqual(
      meetingsInsertSchema.safeParse({
        ...meeting,
        scheduledAt: "2026-10-31T23:45:00+05:30",
      }).success,
      true
    );
    assert.strictEqual(
      meetingsUpdateSchema.safeParse({
        ...meeting,
        id: "meeting-123",
        scheduledAt: "not-a-date",
      }).success,
      false
    );
    assert.strictEqual(
      meetingsInsertSchema.safeParse({
        ...meeting,
        scheduledAt: "2026-02-31T23:45:00.000Z",
      }).success,
      false
    );
    assert.strictEqual(
      meetingsInsertSchema.safeParse({
        ...meeting,
        scheduledAt: "0000-01-01T23:45:00.000Z",
      }).success,
      false
    );
  });
});

describe("meeting note validation", () => {
  it("trims and accepts non-empty note content up to 2,000 characters", () => {
    const content = "  Great architecture analogy  ";
    const create = meetingNoteCreateSchema.parse({
      meetingId: "meeting-123",
      timestampMs: 252000,
      content,
    });
    const update = meetingNoteUpdateSchema.parse({
      id: "note-123",
      meetingId: "meeting-123",
      content: "a".repeat(MEETING_NOTE_CONTENT_MAX_LENGTH),
    });

    assert.strictEqual(create.content, "Great architecture analogy");
    assert.strictEqual(update.content.length, MEETING_NOTE_CONTENT_MAX_LENGTH);
  });

  it("rejects empty and overlong note content", () => {
    assert.strictEqual(
      meetingNoteCreateSchema.safeParse({
        meetingId: "meeting-123",
        content: "   ",
      }).success,
      false
    );
    assert.strictEqual(
      meetingNoteUpdateSchema.safeParse({
        id: "note-123",
        meetingId: "meeting-123",
        content: "a".repeat(MEETING_NOTE_CONTENT_MAX_LENGTH + 1),
      }).success,
      false
    );
  });

  it("rejects negative timestamps", () => {
    assert.strictEqual(
      meetingNoteCreateSchema.safeParse({
        meetingId: "meeting-123",
        timestampMs: -1,
        content: "A note",
      }).success,
      false
    );
  });
});
