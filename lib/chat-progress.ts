import labels from "./chat-activity.json";

export type Progress = { activity: keyof typeof labels; step: number };

export function readProgress(input: unknown): Progress | null {
  if (!input || typeof input !== "object") return null;
  const { activity, step } = input as Progress;
  if (
    typeof activity !== "string" ||
    !Object.hasOwn(labels, activity) ||
    !Number.isSafeInteger(step) ||
    step < 1
  )
    return null;
  return { activity, step };
}
