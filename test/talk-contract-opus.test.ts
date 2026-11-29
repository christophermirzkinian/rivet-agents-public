// @vitest-environment happy-dom
import { expect, test } from "vitest";

import { speechLines } from "../web/src/talk/opus/index.js";
import { talkContract } from "./talk-contract.js";

talkContract("opus", { built: true });

test("speech counts finished lines, so a mask that rewrites said lines repeats none and the next line is said", () => {
  expect(speechLines("Hi.\nPart", false)).toEqual(["Hi."]);
  expect(speechLines("Hi.\n\nPart", true)).toEqual(["Hi.", "Part"]);
  const before = speechLines(`Plan:\n  - key ${"x".repeat(30)}\n  - two\n`, false);
  const after = speechLines("Plan:\n- key [redacted]\n- two\nNext part.\n", false);
  // Three said; the masked row's new line is the fourth, and only it is new.
  expect(after.slice(before.length)).toEqual(["Next part."]);
});
