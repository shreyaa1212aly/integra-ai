import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { containsPattern } from "../like-pattern";

describe("containsPattern", () => {
  it("wraps plain text in wildcards", () => {
    assert.equal(containsPattern("weekly sync"), "%weekly sync%");
  });

  it("escapes a percent sign", () => {
    assert.equal(containsPattern("50%"), "%50\\%%");
  });

  it("escapes an underscore", () => {
    assert.equal(containsPattern("q_1"), "%q\\_1%");
  });

  it("escapes a backslash", () => {
    assert.equal(containsPattern("a\\b"), "%a\\\\b%");
  });

  it("escapes every special character, not only the first", () => {
    assert.equal(containsPattern("%_%"), "%\\%\\_\\%%");
  });
});
