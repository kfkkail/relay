import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { createWarmCodex } from "./warm-codex.mjs";

function setup(fault, now) {
  const requests = [];
  let count = 0;
  const launch = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      kill: vi.fn(),
    });
    const emit = (message) =>
      child.stdout.write(JSON.stringify(message) + "\n");
    child.stdin.on("data", (bytes) => {
      const { id, method, params } = JSON.parse(bytes);
      requests.push({ method, params });
      if (!id) return;
      const respond = (result) => emit({ id, result });
      if (method === "thread/start") {
        if (fault === "setup-hang") return;
        if (fault === "setup-error")
          return emit({ id, error: { message: "private token or path" } });
        respond({
          ...params,
          thread: { id: String(++count) },
          sandbox: {
            type: "workspaceWrite",
            networkAccess: true,
            writableRoots: fault === "roots" ? ["/unexpected"] : [],
          },
          reasoningEffort: params.config.model_reasoning_effort,
          serviceTier: params.serviceTier && "priority",
        });
      } else if (method === "turn/start") {
        if (fault === "exit" && count === 1) return child.emit("exit", 1);
        respond({});
        if (fault === "hang") return;
        const threadId = params.threadId;
        const message = (threadId, phase, text) =>
          emit({
            method: "item/completed",
            params: { threadId, item: { type: "agentMessage", phase, text } },
          });
        message(threadId, "commentary", "RELAY_PROGRESS: Checking");
        message(threadId, "final_answer", "reply " + threadId);
        message("stale", "final_answer", "wrong");
        emit({
          method: "turn/completed",
          params: { threadId, turn: { status: "completed" } },
        });
      } else respond({ status: "unsubscribed" });
    });
    return child;
  });
  const client = createWarmCodex(launch, now);
  const options = {
    cwd: process.cwd(),
    roots: [],
    timeoutMs: 1000,
    effort: "low",
    fast: true,
    prompt: "private",
    onActivity: vi.fn(),
    metrics: {},
  };
  return { client, requests, launch, options };
}

it("requests Fast without overriding the default reasoning effort", async () => {
  const { client, requests, options } = setup();
  expect(await client.run({ ...options, effort: undefined })).toBe("reply 1");
  const { params } = requests.find((r) => r.method === "thread/start");
  expect(params.serviceTier).toBe("fast");
  expect(params.config).not.toHaveProperty("model_reasoning_effort");
  expect(options.metrics.fast).toBe(true);
  client.close();
});

it("reuses the process with isolated ephemeral threads and reports the negotiated settings", async () => {
  const { client, requests, launch, options } = setup();
  const first = client.run(options);
  expect(await client.run({ ...options, metrics: {} })).toBeNull();
  expect(await first).toBe("reply 1");
  expect(options.metrics).toMatchObject({
    fast: true,
    effectiveEffort: "low",
    reused: false,
  });
  expect(options.onActivity).toHaveBeenCalledWith("working", "Checking");
  const metrics = {};
  expect(
    await client.run({ ...options, effort: "high", fast: false, metrics }),
  ).toBe("reply 2");
  expect(metrics).toMatchObject({
    fast: false,
    effectiveEffort: "high",
    reused: true,
  });
  expect(JSON.stringify(metrics)).not.toContain("private");
  expect(launch).toHaveBeenCalledTimes(1);
  expect(
    requests
      .filter((r) => r.method === "thread/start")
      .map((r) => r.params.ephemeral),
  ).toEqual([true, true]);
  expect(
    requests
      .filter((r) => r.method === "thread/unsubscribe")
      .map((r) => r.params.threadId),
  ).toEqual(["1", "2"]);
  client.close();
  expect(launch.mock.results[0].value.kill).toHaveBeenCalled();
});
it("restarts the server when rolling back the tool suggestion override", async () => {
  const { client, launch, options } = setup();
  await client.run(options);
  const args = launch.mock.calls[0][1];
  expect(args).toContain("features.tool_suggest=false");
  expect(args).toContain(
    'plugins."google-calendar@openai-curated".enabled=true',
  );
  await client.run({
    ...options,
    env: { RELAY_CODEX_TOOL_SUGGEST: "on" },
    metrics: {},
  });
  expect(launch.mock.results[0].value.kill).toHaveBeenCalled();
  expect(launch.mock.calls[1][1].join(" ")).not.toContain(
    "features.tool_suggest",
  );
  client.close();
});

it("allows fallback before submission if sandbox roots differ", async () => {
  const { client, requests, options } = setup("roots");
  expect(await client.run(options)).toBeNull();
  expect(options.metrics.fallbackReason).toBe("thread-config");
  expect(requests.some((r) => r.method === "turn/start")).toBe(false);
});
it("backs off after setup failure and logs only fixed diagnostic codes", async () => {
  let time = 0;
  const { client, launch, options } = setup("setup-error", () => time);
  expect(await client.run(options)).toBeNull();
  expect(options.metrics.fallbackReason).toBe("thread-start");
  expect(JSON.stringify(options.metrics)).not.toContain(
    "private token or path",
  );
  time = 59_999;
  const skipped = {};
  expect(await client.run({ ...options, metrics: skipped })).toBeNull();
  expect(skipped).toEqual({ warmSkipped: "cooldown" });
  expect(launch).toHaveBeenCalledTimes(1);
  time = 60_000;
  expect(await client.run({ ...options, metrics: {} })).toBeNull();
  expect(launch).toHaveBeenCalledTimes(2);
  client.close();
  expect(await client.run({ ...options, metrics: {} })).toBeNull();
  expect(launch).toHaveBeenCalledTimes(3);
});
it("distinguishes a setup timeout from a failed RPC", async () => {
  const { client, options } = setup("setup-hang");
  expect(await client.run({ ...options, timeoutMs: 20 })).toBeNull();
  expect(options.metrics.fallbackReason).toBe("setup-timeout");
});
it("never replays a lost turn and restarts on the next chat", async () => {
  const { client, launch, options } = setup("exit");
  await expect(client.run(options)).rejects.toThrow("Check task effects");
  expect(options.metrics.warmFailureReason).toBe("turn-start");
  expect(launch).toHaveBeenCalledTimes(1);
  expect(await client.run({ ...options, metrics: {} })).toBe("reply 2");
  expect(launch).toHaveBeenCalledTimes(2);
  client.close();
});
it("terminates a hung turn", async () => {
  const { client, launch, options } = setup("hang");
  await expect(client.run(options)).rejects.toThrow("timed out");
  expect(options.metrics.warmFailureReason).toBe("turn-timeout");
  expect(launch.mock.results[0].value.kill).toHaveBeenCalled();
});
