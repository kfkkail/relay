import type { TaskFilter } from "./routing";
import type { TaskStatus } from "./types";
import { statusLabel } from "./domain";

export function matchesTaskFilter(status: TaskStatus, filter: TaskFilter) {
  return filter === "active"
    ? status !== "done"
    : (status === "inbox" ? "ready" : status) === filter;
}

export function taskFilterLabel(filter: TaskFilter) {
  return filter === "active" ? "Active" : statusLabel(filter);
}

// Poll even when the current dashboard has no queued jobs: external submissions
// do not change local state until the next successful read.
export function watchTaskRefresh(load: (signal: AbortSignal) => Promise<void>) {
  let pending: AbortController | undefined;
  let stopped = false;
  function refresh(force = false) {
    if (stopped || document.visibilityState === "hidden" || (pending && !force))
      return;
    pending?.abort();
    const current = new AbortController();
    pending = current;
    void load(current.signal).finally(() => {
      if (pending === current) pending = undefined;
    });
  }
  const onFocus = () => refresh(true);
  refresh();
  const timer = window.setInterval(refresh, 4000);
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onFocus);
  return () => {
    stopped = true;
    pending?.abort();
    window.clearInterval(timer);
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onFocus);
  };
}
