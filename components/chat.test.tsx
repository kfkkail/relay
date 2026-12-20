import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { LiveActivity } from "./chat";

const run = { status: "working", result_markdown: null, error: null };
it("shows only dots before narration, including for status-only workers", () => {
  for (const activity of [
    undefined,
    "start",
    "command",
    "writing",
    "finish",
  ] as const) {
    const chat_progress = activity && { activity, step: 1 };
    const html = renderToStaticMarkup(
      <LiveActivity run={{ ...run, chat_progress }} />,
    );
    expect(html).toContain('aria-label="Reply pending"');
    expect(html.replace(/<[^>]+>/g, "")).toBe("");
  }
});

it("replaces the dots with the saved public message", () => {
  const message = "Checking the latest email…";
  const chat_progress = { activity: "working" as const, step: 2, message };
  const html = renderToStaticMarkup(
    <LiveActivity run={{ ...run, chat_progress }} />,
  );
  expect(html).toBe(`<span>${message}</span>`);
});
