// The new-chat route remounts Chat when it receives a conversation ID.
// Keep a single sample per tab across that navigation, without persisting text.
let sample:
  | { messageId: string; sent: number; notified?: number; firstAnswer?: number }
  | undefined;

export function startChatTiming(messageId: string) {
  sample = { messageId, sent: performance.now() };
}

export function noteChatFinished(messageId: string) {
  if (sample?.messageId === messageId) sample.notified ??= performance.now();
}

type TimedRun = {
  id?: string;
  status: string;
  result_markdown?: string | null;
  queued_at?: string;
  started_at?: string | null;
  finished_at?: string | null;
};

export function takeChatTiming(turns: { id: string; runs: TimedRun[] }[]) {
  const current = sample;
  if (!current) return;
  const run = turns.find((turn) => turn.id === current.messageId)?.runs[0];
  if (run?.result_markdown) current.firstAnswer ??= performance.now();
  if (!run || !["completed", "failed", "cancelled"].includes(run.status))
    return;
  sample = undefined;
  const now = performance.now();
  return {
    runId: run.id,
    queueMs:
      run.started_at && run.queued_at
        ? Date.parse(run.started_at) - Date.parse(run.queued_at)
        : undefined,
    executionMs:
      run.finished_at && run.started_at
        ? Date.parse(run.finished_at) - Date.parse(run.started_at)
        : undefined,
    notificationToRenderMs:
      current.notified === undefined
        ? undefined
        : Math.round(now - current.notified),
    sendToFirstAnswerMs:
      current.firstAnswer === undefined
        ? undefined
        : Math.round(current.firstAnswer - current.sent),
    sendToRenderMs: Math.round(now - current.sent),
  };
}
