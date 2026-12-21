// Keep timing independent of message contents, including on error paths.
export function createChatLatency(
  runId,
  { now = () => performance.now(), log = console.log } = {},
) {
  const claimedAt = now();
  let runnerStart;
  let runnerEnd;
  let finished = false;

  function endRunner() {
    if (runnerStart !== undefined) runnerEnd ??= now();
  }

  return {
    startRunner() {
      runnerStart = now();
    },
    endRunner,
    finish(outcome) {
      if (finished) return;
      finished = true;
      const end = now();
      log("Chat latency", {
        runId,
        outcome,
        totalMs: Math.round(end - claimedAt),
        ...(runnerStart !== undefined && runnerEnd !== undefined
          ? { runnerMs: Math.round(runnerEnd - runnerStart) }
          : {}),
        ...(outcome === "completed" && runnerEnd !== undefined
          ? { publishMs: Math.round(end - runnerEnd) }
          : {}),
      });
    },
  };
}
