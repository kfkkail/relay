import type { createClient } from "@/lib/supabase/client";

export function chatPollInterval({
  queued,
  active,
}: {
  queued: boolean;
  active: boolean;
}) {
  return queued ? 1500 : active ? 5000 : 30000;
}

// A forced refresh must not wait behind a poll that may contain stale data.
export function watchChatRefresh({
  interval,
  load,
}: {
  interval: number;
  load: (signal: AbortSignal) => Promise<void>;
}) {
  let current: AbortController | undefined;
  let stopped = false;

  function refresh(force = true) {
    if (stopped || (current && !force)) return;
    current?.abort();
    const controller = new AbortController();
    current = controller;
    void load(controller.signal).finally(() => {
      if (current === controller) current = undefined;
    });
  }

  refresh();
  const timer = setInterval(() => refresh(false), interval);
  return {
    refresh: () => refresh(),
    stop() {
      stopped = true;
      clearInterval(timer);
      current?.abort();
    },
  };
}

export function subscribeToChatRun(
  client: ReturnType<typeof createClient>,
  runId: string,
  callbacks: {
    onProgress: (payload: unknown) => void;
    onFinished: () => void;
    onSubscribed: () => void;
  },
) {
  let disposed = false;
  const channel = client
    .channel(`chat-progress:${runId}`, { config: { private: true } })
    .on("broadcast", { event: "progress" }, ({ payload }) => {
      if (!disposed) callbacks.onProgress(payload);
    })
    .on("broadcast", { event: "finished" }, () => {
      if (!disposed) callbacks.onFinished();
    })
    .subscribe((status) => {
      if (!disposed && status === "SUBSCRIBED") callbacks.onSubscribed();
    });

  return () => {
    disposed = true;
    void client.removeChannel(channel);
  };
}
