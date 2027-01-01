import assert from "node:assert/strict";
import test from "node:test";

import { agentsInsertSchema, agentsUpdateSchema } from "../schemas";

test("agent create and update schemas default omitted voices to alloy", () => {
  const create = agentsInsertSchema.parse({
    name: "Assistant",
    instructions: "Be helpful",
  });
  const update = agentsUpdateSchema.parse({
    id: "agent-1",
    name: "Assistant",
    instructions: "Be helpful",
  });

  assert.equal(create.voice, "alloy");
  assert.equal(update.voice, "alloy");
});

test("agent create and update schemas reject unsupported voices", () => {
  const create = agentsInsertSchema.safeParse({
    name: "Assistant",
    instructions: "Be helpful",
    voice: "unsupported",
  });
  const update = agentsUpdateSchema.safeParse({
    id: "agent-1",
    name: "Assistant",
    instructions: "Be helpful",
    voice: "unsupported",
  });

  assert.equal(create.success, false);
  assert.equal(update.success, false);
});
