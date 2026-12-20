import { expect, it } from "vitest";
import { readProgress } from "./chat-progress";

it("keeps short public updates and falls back for invalid messages", () => {
  const progress = { activity: "working", step: 2 };
  const update = { ...progress, message: "Cool, looking at this message…" };
  expect(readProgress(update)).toEqual(update);
  for (const message of ["a".repeat(161), "two\nlines", {}, " "])
    expect(readProgress({ ...progress, message })).toEqual(progress);
});
