import labels from "./chat-activity.json";

export type Progress = {
  activity: keyof typeof labels;
  step: number;
  message?: string;
};

export function readProgress(input: unknown): Progress | null {
  if (!input || typeof input !== "object") return null;
  const { activity, step, message } = input as Progress;
  if (
    typeof activity !== "string" ||
    !Object.hasOwn(labels, activity) ||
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
