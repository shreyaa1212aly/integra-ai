import assert from "node:assert/strict";
import test from "node:test";

import {
  AGENT_INSTRUCTIONS_MAX_LENGTH,
  AGENT_NAME_MAX_LENGTH,
  agentsInsertSchema,
  agentsUpdateSchema,
} from "@/modules/agents/schemas";
import {
  MEETING_NAME_MAX_LENGTH,
  meetingsInsertSchema,
  meetingsUpdateSchema,
} from "@/modules/meetings/schemas";
import { agentUpdateFields, meetingUpdateFields } from "../update-fields";

const agent = {
  id: "a",
  name: "Guide",
  instructions: "Listen.\n  Then respond.",
};
const meeting = { id: "m", name: "Team  sync", agentId: "a" };

for (const [action, agents, meetings] of [
  ["create", agentsInsertSchema, meetingsInsertSchema],
  ["update", agentsUpdateSchema, meetingsUpdateSchema],
] as const) {
  test(`${action} rejects blank required text`, () => {
    for (const blank of ["", "   ", "\n\t\u00a0"]) {
      assert.equal(agents.safeParse({ ...agent, name: blank }).success, false);
      assert.equal(
        agents.safeParse({ ...agent, instructions: blank }).success,
        false,
      );
      assert.equal(
        meetings.safeParse({ ...meeting, name: blank }).success,
        false,
      );
    }
  });

  test(`${action} preserves internal formatting and already valid text`, () => {
    assert.deepEqual(
      agents.parse({
        ...agent,
        name: "  Guide ",
        instructions: `\n${agent.instructions}  `,
      }),
      agents.parse(agent),
    );
    assert.deepEqual(
      meetings.parse({
        ...meeting,
        name: " Team  sync\t",
        agenda: "  A\n  B ",
      }),
      meetings.parse({ ...meeting, agenda: "A\n  B" }),
    );
  });

  test(`${action} validates agenda length after trimming`, () => {
    const limit = "a".repeat(4000);
    assert.equal(
      meetings.parse({ ...meeting, agenda: ` ${limit}\n` }).agenda,
      limit,
    );
    assert.equal(
      meetings.safeParse({ ...meeting, agenda: limit + "a" }).success,
      false,
    );
  });

  test(`${action} validates agent and meeting text limits after trimming`, () => {
    const agentNameLimit = "a".repeat(AGENT_NAME_MAX_LENGTH);
    assert.equal(
      agents.parse({ ...agent, name: ` ${agentNameLimit}\n` }).name,
      agentNameLimit,
    );
    const overAgentName = agents.safeParse({
      ...agent,
      name: agentNameLimit + "a",
    });
    assert.equal(overAgentName.success, false);
    assert.equal(
      overAgentName.error.issues[0]?.message,
      "Name must be 100 characters or fewer",
    );

    const instructionsLimit = "a".repeat(AGENT_INSTRUCTIONS_MAX_LENGTH);
    assert.equal(
      agents.parse({ ...agent, instructions: ` ${instructionsLimit}\n` })
        .instructions,
      instructionsLimit,
    );
    const overInstructions = agents.safeParse({
      ...agent,
      instructions: instructionsLimit + "a",
    });
    assert.equal(overInstructions.success, false);
    assert.equal(
      overInstructions.error.issues[0]?.message,
      "Instructions must be 4,000 characters or fewer",
    );

    const meetingNameLimit = "a".repeat(MEETING_NAME_MAX_LENGTH);
    assert.equal(
      meetings.parse({ ...meeting, name: ` ${meetingNameLimit}\n` }).name,
      meetingNameLimit,
    );
    const overMeetingName = meetings.safeParse({
      ...meeting,
      name: meetingNameLimit + "a",
    });
    assert.equal(overMeetingName.success, false);
    assert.equal(
      overMeetingName.error.issues[0]?.message,
      "Name must be 200 characters or fewer",
    );
  });
}

test("meeting update distinguishes omitted agendas from explicit clears", () => {
  const fields = (agenda?: string | null) =>
    meetingUpdateFields(
      meetingsUpdateSchema.parse({ ...meeting, agenda }),
      false,
    );

  assert.equal("agenda" in fields(), false);
  assert.equal(fields(null).agenda, null);
  assert.equal(fields(" \t ").agenda, null);
  assert.equal(fields("  Review  ").agenda, "Review");
});

test("agent update writes trimmed text and preserves voice", () => {
  const input = agentsUpdateSchema.parse({
    ...agent,
    name: " Guide ",
    instructions: " Help ",
    voice: "echo",
  });
  const now = new Date();
  assert.deepEqual(agentUpdateFields(input, now), {
    name: "Guide",
    instructions: "Help",
    voice: "echo",
    updatedAt: now,
  });
});
