const activities = new Map([
  ["command_execution", ["command", "commandDone"]],
  ["file_change", ["edit", "editDone"]],
  ["mcp_tool_call", ["tool", "toolDone"]],
  ["web_search", ["search", "searchDone"]],
]);

// Only fixed categories leave the worker. Never forward CLI text or arguments.
export function activityReader(report) {
  let partial = "";
  return (chunk) => {
    const lines = chunk.split("\n");
    for (const [i, line] of lines.entries()) {
      if (i) {
        if (partial) {
          let event;
          try {
            event = JSON.parse(partial);
          } catch {
            /* Ignore non-events. */
          }
          if (event?.type === "turn.started") report("working");
          const type = event?.item?.type;
          const activity = activities.get(type);
          if (activity && event.type === "item.started") report(activity[0]);
          if (activity && event.type === "item.completed") report(activity[1]);
        }
        partial = "";
      }
      // Discard oversized tool output through its next newline.
      if (partial !== null)
        partial = partial.length + line.length > 65536 ? null : partial + line;
    }
  };
}

// Coalesce bursts, keep requests ordered and never delay the final response.
export function progressReporter(send) {
  let latest,
    timer,
    busy = false,
    stopped = false,
    step = 0;
  async function flush() {
    timer = undefined;
    if (!latest || stopped) return;
    busy = true;
    const progress = latest;
    latest = undefined;
    try {
      await send(progress);
    } catch {
      /* Regular heartbeats remain independent. */
    }
    busy = false;
    if (!stopped) timer = setTimeout(flush, 1500);
  }
  return {
    report(activity) {
      latest = { activity, step: ++step };
      if (!busy && !timer) void flush();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
