import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { getAskAiHistory } from "../ask-ai-history";

describe("getAskAiHistory (#262)", () => {
  const history = Array.from({ length: 6 }, (_, index) => ({
    id: String(index),
    text: `Message ${index}`,
  }));
  const current = { id: "current", text: "What did we decide?" };

  it("keeps the five preceding messages in order without the current question", () => {
    assert.deepEqual(getAskAiHistory([...history, current], current.id), history.slice(1));
  });

  it("keeps an earlier identical question and excludes later messages", () => {
    const earlier = { ...current, id: "earlier" };
    assert.deepEqual(getAskAiHistory([earlier, current, ...history], current.id), [earlier]);
  });

  it("keeps the latest five messages when the current ID is absent", () => {
    assert.deepEqual(getAskAiHistory(history, current.id), history.slice(1));
  });

  it("skips blank and missing text without wasting history slots", () => {
    const messages = [...history, { id: "blank", text: "  " }, { id: "file" }, current];
    assert.deepEqual(getAskAiHistory(messages, current.id), history.slice(1));
  });

  it("returns no history for a first question or an empty channel", () => {
    assert.deepEqual(getAskAiHistory([current], current.id), []);
    assert.deepEqual(getAskAiHistory([], current.id), []);
  });
});
