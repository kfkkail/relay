import { expect, it, vi } from "vitest";
import {
  startChatTiming,
  noteChatFinished,
  takeChatTiming,
} from "./chat-latency";

it("measures a submitted turn once across refreshes using separate clocks", () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(10);
  try {
    startChatTiming("turn");
    noteChatFinished("other");
    expect(
      takeChatTiming([{ id: "turn", runs: [{ status: "working" }] }]),
    ).toBeUndefined();
    clock.mockReturnValue(180);
    expect(
      takeChatTiming([
        {
          id: "turn",
          runs: [{ status: "working", result_markdown: "answer" }],
        },
      ]),
    ).toBeUndefined();
    clock.mockReturnValue(200);
    noteChatFinished("turn");
    clock.mockReturnValue(240);
    const turns = [
      {
        id: "turn",
        runs: [
          {
            id: "run",
            status: "completed",
            queued_at: "2026-12-21T00:00:00Z",
            started_at: "2026-12-21T00:00:00.020Z",
            finished_at: "2026-12-21T00:00:00.170Z",
          },
        ],
      },
    ];
    expect(takeChatTiming(turns)).toEqual({
      runId: "run",
      queueMs: 20,
      executionMs: 150,
      notificationToRenderMs: 40,
      sendToFirstAnswerMs: 170,
      sendToRenderMs: 230,
    });
    expect(takeChatTiming(turns)).toBeUndefined();
    startChatTiming("turn");
    const retry = takeChatTiming(turns);
    expect(retry?.notificationToRenderMs).toBeUndefined();
    expect(retry?.sendToFirstAnswerMs).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});
