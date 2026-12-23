// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { matchesTaskFilter, watchTaskRefresh } from "./task-refresh";

afterEach(() => vi.useRealTimers());

it("shows bridge submissions through queued, working and review states in the default view", () => {
  for (const status of ["ready", "working", "waiting"] as const)
    expect(matchesTaskFilter(status, "active")).toBe(true);
  expect(matchesTaskFilter("done", "active")).toBe(false);
  expect(matchesTaskFilter("working", "ready")).toBe(false);
});

it("polls a previously idle dashboard, refreshes on focus, and stops on disposal", async () => {
  vi.useFakeTimers();
  const load = vi.fn(async (_signal: AbortSignal) => {});
  const stop = watchTaskRefresh(load);
  expect(load).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(4000);
  expect(load).toHaveBeenCalledTimes(2);
  window.dispatchEvent(new Event("focus"));
  expect(load).toHaveBeenCalledTimes(3);
  stop();
  expect(load.mock.calls[2][0].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(8000);
  expect(load).toHaveBeenCalledTimes(3);
});
