export const DEFAULT_MAX_CONCURRENT_RUNS = 5;

export async function fillAvailableSlots({
  activeRuns,
  claim,
  run,
  onSettled,
  maxConcurrency = DEFAULT_MAX_CONCURRENT_RUNS,
  claimPriority,
}) {
  let claimedRuns = 0;
  function launch(claimed) {
    claimedRuns += 1;
    let activeRun;
    activeRun = Promise.resolve()
      .then(() => run(claimed))
      .finally(() => {
        activeRuns.delete(activeRun);
        onSettled?.();
      });
    activeRuns.add(activeRun);
  }
  while (activeRuns.size < maxConcurrency) {
    const claimed = await claim();
    if (!claimed) break;
    launch(claimed);
  }
  if (activeRuns.size === maxConcurrency && claimPriority) {
    const priority = await claimPriority();
    if (priority) launch(priority);
  }
  return claimedRuns;
}

export function nextIdlePollInterval(
  currentInterval,
  { baseInterval, maxInterval },
) {
  return Math.min(maxInterval, Math.max(baseInterval, currentInterval * 2));
}
