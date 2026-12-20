import { expect, it, vi } from "vitest";
import { activityReader, progressReporter } from "./chat-progress.mjs";

it("reads split events without leaking raw tool data", () => {
  const output = [];
  const read = activityReader((label) => output.push(label));
  read('{"type":"turn.started"}\n');
  read('{"type":"item.started","item":{"type":"mcp_');
  read(
    'tool_call","arguments":"secret"}}\ninvalid\n{"type":"item.completed","item":{"type":"file_change"}}\n',
  );
  expect(output).toEqual(["working", "tool", "editDone"]);
});

it("coalesces activity, recovers from failed sends and cancels pending updates", async () => {
  vi.useFakeTimers();
  try {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    const reporter = progressReporter(send);
    reporter.report("start");
    reporter.report("command");
    reporter.report("commandDone");
    await vi.advanceTimersByTimeAsync(1500);
    reporter.report("finish");
    reporter.stop();
    await vi.advanceTimersByTimeAsync(3000);
    expect(send.mock.calls).toEqual([
      [{ activity: "start", step: 1 }],
      [{ activity: "commandDone", step: 3 }],
    ]);
  } finally {
    vi.useRealTimers();
  }
});
