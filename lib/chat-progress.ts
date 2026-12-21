// Keep accepting activity codes from workers that send status-only heartbeats.
const activities = [
  "start",
  "working",
  "writing",
  "command",
  "edit",
  "tool",
  "search",
  "commandDone",
  "editDone",
  "toolDone",
  "searchDone",
  "documents",
  "finish",
] as const;

export type Progress = {
  activity: (typeof activities)[number];
  step: number;
  message?: string;
};

export function readProgress(input: unknown): Progress | null {
  if (!input || typeof input !== "object") return null;
  const { activity, step, message } = input as Progress;
  if (
    typeof activity !== "string" ||
    !activities.includes(activity) ||
    !Number.isSafeInteger(step) ||
    step < 1
  )
    return null;
  if (
    activity === "working" &&
    typeof message === "string" &&
    /^[^\p{Cc}\p{Zl}\p{Zp}]{1,160}$/u.test(message) &&
    message.trim()
  )
    return { activity, step, message: message.trim() };
  return { activity, step };
}
