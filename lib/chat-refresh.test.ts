import { afterEach, expect, it, vi } from "vitest";
import {
  chatPollInterval,
  subscribeToChatRun,
  watchChatRefresh,
} from "./chat-refresh";

function realtime() {
  const events = new Map<string, () => void>();
  let status: (status: string) => void = () => {};
  const channel = {
    on: vi.fn(
      (_type: string, filter: { event: string }, callback: () => void) => {
        events.set(filter.event, callback);
        return channel;
      },
    ),
    subscribe: vi.fn((callback: (value: string) => void) => {
      status = callback;
      return channel;
    }),
  };
  const client = {
    channel: vi.fn(() => channel),
    removeChannel: vi.fn(),
  };

  return {
    client: client as unknown as Parameters<typeof subscribeToChatRun>[0],
    channel: client.channel,
    removeChannel: client.removeChannel,
    emit: (event: string) => events.get(event)?.(),
    status: (value: string) => status(value),
  };
}

function setup() {
  vi.useFakeTimers();
  const rt = realtime();
  const queued = { status: "queued" };
  const completed = {
    status: "completed",
    result_markdown: "Done",
    result_documents: [{ id: "document" }],
  };
  let snapshot: typeof queued | typeof completed = queued;
  const render = vi.fn();
  const load = vi.fn(async (signal: AbortSignal) => {
    const response = snapshot;
    await Promise.resolve();
    if (!signal.aborted) render(response);
  });
  const watcher = watchChatRefresh({
    interval: chatPollInterval({ queued: true, active: true }),
    load,
  });
  const finish = vi.fn(() => watcher.refresh());
  const unsubscribe = subscribeToChatRun(rt.client, "run-id", {
    onProgress: vi.fn(),
    onFinished: finish,
    onSubscribed: watcher.refresh,
  });
  return {
    rt,
    completed,
    render,
    load,
    finish,
    complete: () => {
      snapshot = completed;
    },
    stop: () => {
      unsubscribe();
      watcher.stop();
    },
  };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

it("refreshes immediately when a private finished event arrives", async () => {
  const chat = setup();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(chat.rt.channel).toHaveBeenCalledWith("chat-progress:run-id", {
      config: { private: true },
    });
    chat.complete();
    chat.rt.emit("finished");
    await vi.advanceTimersByTimeAsync(0);
    expect(chat.finish).toHaveBeenCalledOnce();
    expect(chat.render).toHaveBeenLastCalledWith(chat.completed);
    expect(chat.load).toHaveBeenCalledTimes(2);
  } finally {
    chat.stop();
  }
});

it("refreshes on join and rejoin, recovering missed completions", async () => {
  const chat = setup();
  try {
    chat.complete();
    chat.rt.status("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(0);
    expect(chat.render).toHaveBeenLastCalledWith(chat.completed);
    chat.rt.status("CHANNEL_ERROR");
    chat.rt.status("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(0);
    expect(chat.load).toHaveBeenCalledTimes(3);
  } finally {
    chat.stop();
  }
});

it("keeps polling when realtime is unavailable and cleans up on exit", async () => {
  const chat = setup();
  try {
    await vi.advanceTimersByTimeAsync(0);
    chat.complete();
    chat.rt.status("CHANNEL_ERROR");
    await vi.advanceTimersByTimeAsync(1499);
    expect(chat.render).not.toHaveBeenCalledWith(chat.completed);
    await vi.advanceTimersByTimeAsync(1);
    expect(chat.render).toHaveBeenLastCalledWith(chat.completed);
  } finally {
    chat.stop();
  }
  chat.rt.status("SUBSCRIBED");
  chat.rt.emit("finished");
  await vi.advanceTimersByTimeAsync(60000);
  expect(chat.load).toHaveBeenCalledTimes(2);
  expect(chat.rt.removeChannel).toHaveBeenCalledOnce();
});

it("aborts an in-flight stale poll for an immediate refresh", async () => {
  vi.useFakeTimers();
  const requests: {
    signal: AbortSignal;
    resolve: (value: string) => void;
  }[] = [];
  const render = vi.fn();
  const watcher = watchChatRefresh({
    interval: 5000,
    async load(signal) {
      const value = await new Promise<string>((resolve) =>
        requests.push({ signal, resolve }),
      );
      if (!signal.aborted) render(value);
    },
  });
  try {
    watcher.refresh();
    expect(requests[0].signal.aborted).toBe(true);
    requests[1].resolve("terminal");
    requests[0].resolve("working");
    await vi.advanceTimersByTimeAsync(0);
    expect(render.mock.calls).toEqual([["terminal"]]);
  } finally {
    watcher.stop();
  }
});

it("uses slower idle polling but supports an immediate refresh", async () => {
  vi.useFakeTimers();
  expect(chatPollInterval({ queued: false, active: true })).toBe(5000);
  const interval = chatPollInterval({ queued: false, active: false });
  expect(interval).toBe(30000);
  const load = vi.fn(async () => {});
  const watcher = watchChatRefresh({ interval, load });
  try {
    await vi.advanceTimersByTimeAsync(29999);
    expect(load).toHaveBeenCalledOnce();
    watcher.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(3);
  } finally {
    watcher.stop();
  }
});
