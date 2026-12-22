import { spawn } from "node:child_process";
import { activityReader } from "./chat-progress.mjs";

const itemTypes = new Map([
  ["agentMessage", "agent_message"],
  ["commandExecution", "command_execution"],
  ["fileChange", "file_change"],
  ["mcpToolCall", "mcp_tool_call"],
  ["webSearch", "web_search"],
]);

const SETUP_COOLDOWN_MS = 60_000;

// One server per worker. Concurrent chats use exec so a timeout can safely
// terminate the entire server without interrupting another run.
export function createWarmCodex(launch = spawn, now = () => performance.now()) {
  let server;
  let busy = false;
  let retryAt = 0;
  function discard() {
    server?.stop();
    server = undefined;
  }
  function close() {
    discard();
    retryAt = 0;
  }
  async function run(options) {
    if (busy) {
      options.metrics.warmSkipped = "busy";
      return null;
    }
    if (now() < retryAt) {
      options.metrics.warmSkipped = "cooldown";
      return null;
    }
    busy = true;
    const {
      command,
      cwd,
      env,
      timeoutMs,
      model,
      roots,
      effort,
      fast,
      prompt,
      onActivity,
      metrics,
    } = options;
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const consume = activityReader(onActivity);
    let submitted = false;
    let timer;
    // Only fixed codes enter latency logs; RPC errors, stderr and paths may
    // contain secrets or task content.
    let stage = "launch";
    let timedOut = false;
    try {
      const key = JSON.stringify([command, cwd, roots]);
      if (server?.dead || server?.key !== key) discard();
      metrics.reused = Boolean(server);
      server ??= connect(launch, command, cwd, env, key);
      const client = server;
      timer = setTimeout(
        () => {
          timedOut = true;
          client.stop();
        },
        Math.min(15000, timeoutMs),
      );
      if (!metrics.reused) {
        stage = "initialize";
        await client.request("initialize", {
          clientInfo: { name: "relay", version: "1" },
        });
        client.send({ method: "initialized" });
      }
      metrics.readyMs = elapsed();
      stage = "thread-start";
      const result = await client.request("thread/start", {
        cwd,
        model,
        ephemeral: true,
        sandbox: "workspace-write",
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        serviceTier: fast ? "fast" : undefined,
        config: {
          "sandbox_workspace_write.writable_roots": roots,
          ...(effort ? { model_reasoning_effort: effort } : {}),
        },
      });
      stage = "thread-config";
      const {
        thread: { id: threadId },
        sandbox,
        reasoningEffort,
        serviceTier,
      } = result;
      metrics.threadMs = elapsed() - metrics.readyMs;
      if (
        !threadId ||
        result.cwd !== cwd ||
        sandbox.type !== "workspaceWrite" ||
        !sandbox.networkAccess ||
        sandbox.writableRoots.some(
          (path) => !roots.includes(path) && path !== cwd,
        ) ||
        roots.some((path) => !sandbox.writableRoots.includes(path)) ||
        result.approvalPolicy !== "on-request" ||
        result.approvalsReviewer !== "auto_review" ||
        (model && model !== result.model) ||
        (effort && effort !== reasoningEffort) ||
        (fast && !["fast", "priority"].includes(serviceTier))
      ) {
        throw new Error("Unexpected Codex thread configuration.");
      }
      metrics.effectiveEffort = [
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
      ].includes(reasoningEffort)
        ? reasoningEffort
        : "default";
      metrics.fast = ["fast", "priority"].includes(serviceTier);
      clearTimeout(timer);
      if (elapsed() >= timeoutMs) {
        timedOut = true;
        throw new Error("Setup timed out.");
      }
      timer = setTimeout(() => {
        timedOut = true;
        client.stop();
      }, timeoutMs - elapsed());
      let reply;
      const completed = new Promise((resolve) => {
        client.notify = ({ method, params }) => {
          if (params?.threadId !== threadId) return;
          if (method === "turn/started") onActivity("working");
          if (method === "item/agentMessage/delta")
            metrics.firstTextMs ??= elapsed();
          if (method === "item/completed" || method === "item/started") {
            const { type, phase, text } = params.item;
            const mapped = itemTypes.get(type);
            if (!mapped) return;
            if (
              type === "agentMessage" &&
              method === "item/completed" &&
              (!phase || phase === "final_answer")
            )
              reply = text;
            consume(
              JSON.stringify({
                type: method.replace("/", "."),
                item: { type: mapped, phase, text },
              }) + "\n",
            );
          }
          if (method === "turn/completed") resolve(params.turn.status);
        };
      });
      // From this point even a lost acknowledgement may mean tools have run.
      submitted = true;
      metrics.transport = "app-server";
      stage = "turn-start";
      await client.request("turn/start", {
        threadId,
        input: [{ type: "text", text: prompt, text_elements: [] }],
      });
      stage = "turn-completion";
      const status = await client.wait(completed);
      client.notify = undefined;
      metrics.turnMs = elapsed() - metrics.readyMs - metrics.threadMs;
      stage = "turn-result";
      if (
        status !== "completed" ||
        typeof reply !== "string" ||
        !reply.trim() ||
        reply.length > 200000
      )
        throw new Error("Invalid turn result.");
      // Cleanup failure must not discard or replay a completed reply.
      clearTimeout(timer);
      timer = setTimeout(
        () => client.stop(),
        Math.min(1500, Math.max(1, timeoutMs - elapsed())),
      );
      try {
        const result = await client.request("thread/unsubscribe", { threadId });
        if (result.status !== "unsubscribed") {
          metrics.warmCleanupFailed = true;
          discard();
        }
      } catch {
        metrics.warmCleanupFailed = true;
        discard();
      }
      return reply.trim();
    } catch {
      discard();
      if (submitted) {
        metrics.warmFailureReason = timedOut ? "turn-timeout" : stage;
        throw new Error(
          "Codex app server turn failed or timed out. Check task effects before retrying.",
        );
      }
      retryAt = now() + SETUP_COOLDOWN_MS;
      metrics.fallbackReason = timedOut ? "setup-timeout" : stage;
      metrics.fallbackMs = elapsed();
      return null;
    } finally {
      clearTimeout(timer);
      busy = false;
    }
  }
  return { run, close };
}

function connect(launch, command, cwd, env, key) {
  const child = launch(
    command,
    [
      "app-server",
      "--stdio",
      "-c",
      "sandbox_workspace_write.network_access=true",
      "-c",
      'web_search="disabled"',
      "-c",
      'plugins."google-calendar@openai-curated".enabled=true',
    ],
    { cwd, env, stdio: ["pipe", "pipe", "ignore"] },
  );
  let sequence = 0;
  let pending;
  let disconnect;
  const failure = new Error("Codex app server disconnected.");
  const client = {
    key,
    dead: false,
    stop() {
      if (client.dead) return;
      client.dead = true;
      child.kill("SIGKILL");
      disconnect?.(failure);
    },
    send(message) {
      child.stdin.write(JSON.stringify(message) + "\n");
    },
    wait(promise) {
      // Only one RPC or turn completion is awaited at a time.
      return new Promise((resolve, reject) => {
        disconnect = reject;
        promise.then(resolve, reject);
        if (client.dead) reject(failure);
      });
    },
    request(method, params) {
      const id = ++sequence;
      if (client.dead) return Promise.reject(failure);
      return client.wait(
        new Promise((resolve, reject) => {
          pending = { id, resolve, reject };
          client.send({ id, method, params });
        }),
      );
    },
  };
  child.on("error", client.stop);
  child.on("exit", client.stop);
  child.stdin.on("error", client.stop);
  child.stdout.on("error", client.stop);
  child.stdout.on("end", client.stop);
  let partial = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    try {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop();
      if (partial.length > 8_000_000) return client.stop();
      for (const line of lines) {
        const message = JSON.parse(line);
        if (message.method && message.id != null) {
          client.send({
            id: message.id,
            error: { code: -32601, message: "Unsupported request" },
          });
        } else if (message.method) client.notify?.(message);
        else if (pending && message.id === pending.id) {
          if (message.error) pending.reject(new Error("Codex request failed."));
          else pending.resolve(message.result);
          pending = undefined;
        }
      }
    } catch {
      client.stop();
    }
  });
  return client;
}
