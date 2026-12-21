import { expect, it, vi } from "vitest";
import { createChatLatency } from "./chat-latency.mjs";

function setup() {
  let time = 0;
  const log = vi.fn();
  const timing = createChatLatency("run", { now: () => time, log });
  return {
    timing,
    log,
    at: (value) => {
      time = value;
    },
  };
}

it("measures successful runner and publication separately", () => {
  const { timing, log, at } = setup();
  at(10);
  timing.startRunner();
  at(90);
  timing.endRunner();
  at(120);
  timing.finish("completed");
  expect(log).toHaveBeenCalledWith("Chat latency", {
    runId: "run",
    outcome: "completed",
    totalMs: 120,
    runnerMs: 80,
    publishMs: 30,
  });
});

it("captures elapsed backend time on failures without logging the error", () => {
  const { timing, log, at } = setup();
  at(10);
  timing.startRunner();
  at(60);
  timing.endRunner();
  at(100);
  timing.finish("failed");
  timing.finish("failed");
  expect(log).toHaveBeenCalledExactlyOnceWith("Chat latency", {
    runId: "run",
    outcome: "failed",
    totalMs: 100,
    runnerMs: 50,
  });
});

it("reports failure before backend startup without fabricating a runner duration", () => {
  const { timing, log, at } = setup();
  at(25);
  timing.endRunner();
  timing.finish("failed");
  expect(log).toHaveBeenCalledWith("Chat latency", {
    runId: "run",
    outcome: "failed",
    totalMs: 25,
  });
});

it("preserves runner timing when document publication fails", () => {
  const { timing, log, at } = setup();
  timing.startRunner();
  at(40);
  timing.endRunner();
  at(90);
  timing.endRunner();
  timing.finish("failed");
  expect(log).toHaveBeenCalledWith("Chat latency", {
    runId: "run",
    outcome: "failed",
    totalMs: 90,
    runnerMs: 40,
  });
});
