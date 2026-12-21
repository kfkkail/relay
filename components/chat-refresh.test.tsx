// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Chat } from "./chat";

const mocks = vi.hoisted(() => {
  const callbacks = new Map<string, () => void>();
  let status: (value: string) => void = () => {};
  const channel = {
    on: vi.fn(
      (_type: string, filter: { event: string }, callback: () => void) => {
        callbacks.set(filter.event, callback);
        return channel;
      },
    ),
    subscribe: vi.fn((callback: (value: string) => void) => {
      status = callback;
      return channel;
    }),
  };
  const client = { channel: vi.fn(() => channel), removeChannel: vi.fn() };
  return {
    client,
    callbacks,
    emit: (event: string) => callbacks.get(event)?.(),
    status: (value: string) => status(value),
    router: { push: vi.fn(), replace: vi.fn() },
  };
});

vi.mock("next/navigation", () => ({ useRouter: () => mocks.router }));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => mocks.client,
}));
vi.mock("@/components/relay-header", () => ({ RelayHeader: () => null }));

const conversation = { id: "conversation", title: "Test conversation" };
const turn = {
  id: "turn",
  chat_message: "Please prepare a report",
  runs: [{ id: "run", status: "working", result_markdown: null, error: null }],
};
const completed = {
  ...turn,
  runs: [
    {
      ...turn.runs[0],
      status: "completed",
      result_markdown: "The report is ready.",
      result_documents: [
        {
          id: "doc",
          display_filename: "report.pdf",
          mime_type: "application/pdf",
          byte_size: 1024,
        },
      ],
    },
  ],
};

let snapshot: unknown;
let container: HTMLElement;
let root: Root;
const fetchChat = vi.fn(async () => ({
  ok: true,
  json: async () => ({ conversations: [conversation], turns: [snapshot] }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchChat);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  snapshot = turn;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  mocks.callbacks.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount() {
  await act(async () => {
    root.render(
      <Chat initialId={conversation.id} userEmail="test@example.com" />,
    );
  });
  expect(
    container.querySelector('[aria-label="Reply pending"]'),
  ).not.toBeNull();
}

function expectCompleted() {
  expect(container.textContent).toContain("The report is ready.");
  expect(
    container.querySelector('a[href="/tasks/turn/documents/doc"]'),
  ).not.toBeNull();
  expect(container.querySelector('[aria-label="Reply pending"]')).toBeNull();
}

it("renders the terminal reply and its document on the finished broadcast", async () => {
  await mount();
  snapshot = completed;
  await act(async () => mocks.emit("finished"));
  expectCompleted();
  expect(fetchChat).toHaveBeenLastCalledWith(
    "/api/chat?id=conversation",
    expect.objectContaining({ cache: "no-store" }),
  );
});

it("recovers a completion missed before subscription or during reconnect", async () => {
  await mount();
  await act(async () => mocks.status("SUBSCRIBED"));
  snapshot = completed;
  await act(async () => mocks.status("CHANNEL_ERROR"));
  await act(async () => mocks.status("SUBSCRIBED"));
  expectCompleted();
});

it("recovers a missed notification through the working poll", async () => {
  await mount();
  snapshot = completed;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expectCompleted();
});

it("polls idle conversations more slowly and refreshes on focus", async () => {
  snapshot = completed;
  await act(async () => {
    root.render(
      <Chat initialId={conversation.id} userEmail="test@example.com" />,
    );
  });
  expectCompleted();
  fetchChat.mockClear();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(fetchChat).not.toHaveBeenCalled();
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(fetchChat).toHaveBeenCalledOnce();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(25000);
  });
  expect(fetchChat).toHaveBeenCalledTimes(2);
});

it("subscribes while queued and keeps the same channel when the worker starts", async () => {
  snapshot = { ...turn, runs: [{ ...turn.runs[0], status: "queued" }] };
  await mount();
  expect(mocks.client.channel).toHaveBeenCalledTimes(1);
  snapshot = turn;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });
  expect(mocks.client.channel).toHaveBeenCalledTimes(1);
  snapshot = completed;
  await act(async () => mocks.emit("finished"));
  expectCompleted();
});

it.each(["failed", "cancelled"])(
  "renders a %s status on completion",
  async (status) => {
    await mount();
    snapshot = {
      ...turn,
      runs: [{ ...turn.runs[0], status, error: "Worker error" }],
    };
    await act(async () => mocks.emit("finished"));
    expect(container.textContent).toContain(
      status === "failed" ? "Reply failed: Worker error." : "Reply cancelled.",
    );
    expect(container.querySelector('[aria-label="Reply pending"]')).toBeNull();
  },
);
