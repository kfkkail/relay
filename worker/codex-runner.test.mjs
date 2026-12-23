import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  codexArguments,
  codexEnvironment,
  runWithCodex,
} from "./codex-runner.mjs";
import { createTaskRunner } from "./task-runner.mjs";

const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("native Codex runner", () => {
  it("routes text chats at every effort to the warm server", async () => {
    const command = await makeExecutable(`#!/usr/bin/env node
import("node:fs").then((fs) => {
  fs.readFileSync(0, "utf8");
  if (process.argv.includes("--image") === process.argv.includes('service_tier="fast"')) process.exit(1);
  const file = process.argv[process.argv.indexOf("--output-last-message")+1];
  fs.writeFileSync(file, JSON.stringify({resultMarkdown:"exec",documents:[]}));
});
`);
    const workspace = await makeDirectory("relay-warm-routing-");
    const requests = [];
    const warm = {
      async run({ metrics, effort, fast }) {
        requests.push({ effort, fast });
        metrics.transport = "app-server";
        return JSON.stringify({ resultMarkdown: "warm", documents: [] });
      },
    };
    const options = {
      command,
      workspace,
      completionContract: "Reply",
      onActivity: () => {},
      warm,
    };
    const metrics = {};
    expect(
      await runWithCodex("task", { ...options, chatEffort: "low", metrics }),
    ).toMatchObject({ resultMarkdown: "warm" });
    expect(metrics.transport).toBe("app-server");
    for (const chatEffort of ["high", undefined]) {
      expect(
        await runWithCodex("task", { ...options, chatEffort }),
      ).toMatchObject({ resultMarkdown: "warm" });
    }
    expect(requests).toEqual([
      { effort: "low", fast: true },
      { effort: "high", fast: false },
      { effort: undefined, fast: true },
    ]);
    for (const extra of [
      { warm: { run: async () => null } },
      { chatEffort: "low", attachments: [{ path: "/tmp/image.png" }] },
    ]) {
      const metrics = {};
      expect(
        await runWithCodex("task", { ...options, ...extra, metrics }),
      ).toMatchObject({ resultMarkdown: "exec" });
      expect(metrics.transport).toBe("exec");
    }
    expect(requests).toHaveLength(3);
  }, 15000);

  it("separates chat activity from the final reply and ignores private events", async () => {
    const command = await makeExecutable(`#!/usr/bin/env node
import("node:fs").then((fs) => {
if (!process.argv.includes("--json")) process.exit(1);
if (!fs.readFileSync(0, "utf8").includes("RELAY_PROGRESS:")) process.exit(1);
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",phase:"commentary",text:"RELAY_PROGRESS: Checking the calendar…"}}));
const file = process.argv[process.argv.indexOf("--output-last-message")+1];
console.log(JSON.stringify({type:"item.completed",item:{type:"reasoning",text:"private"}}));
console.log(JSON.stringify({type:"item.started",item:{type:"command_execution",command:"secret"}}));
console.log("x".repeat(300000));
console.log(JSON.stringify({type:"item.completed",item:{type:"command_execution",aggregated_output:"secret"}}));
fs.writeFileSync(file, JSON.stringify({resultMarkdown:"Done",documents:[]}));
});
`);
    const activity = [];
    const result = await runWithCodex("task", {
      command,
      workspace: await makeDirectory("relay-chat-"),
      completionContract: "Reply",
      onActivity: (...values) => activity.push(values),
    });
    expect(activity).toEqual([
      ["working", "Checking the calendar…"],
      ["command"],
      ["commandDone"],
    ]);
    expect(result).toEqual({ resultMarkdown: "Done", documents: [] });
  }, 15000);

  it("uses Codex's auto-reviewed workspace sandbox with command network access", () => {
    const args = codexArguments("gpt-example");

    expect(args).toContain("--ephemeral");
    expect(args).toContain("features.tool_suggest=false");
    expect(args).toContain("--ignore-user-config");
    expect(args).toContain("--ignore-rules");
    expect(args).toContain(
      'plugins."google-calendar@openai-curated".enabled=true',
    );
    expect(args).toContain("--approve-for-me");
    expect(args).not.toContain("--sandbox");
    expect(args).not.toContain('approval_policy="never"');
    expect(args).toContain("sandbox_workspace_write.network_access=true");
    expect(args).toContain('web_search="disabled"');
    expect(args).not.toContain("danger-full-access");
    expect(args).toContain("--model");
    expect(args.at(-1)).toBe("-");
  });

  it("can restore Codex tool suggestion defaults for exec", async () => {
    const command = await makeExecutable(`#!/usr/bin/env node
process.stdout.write(JSON.stringify({resultMarkdown: JSON.stringify(process.argv.slice(2)), documents: []}));
`);
    const result = await runWithCodex("task", {
      command,
      env: { ...process.env, RELAY_CODEX_TOOL_SUGGEST: "on" },
      completionContract: "Return a report.",
      workspace: await makeDirectory("relay-workspace-test-"),
    });
    const args = JSON.parse(result.resultMarkdown);
    expect(args.join(" ")).not.toContain("features.tool_suggest");
    expect(args).toContain(
      'plugins."google-calendar@openai-curated".enabled=true',
    );
  });

  it("passes attached images to the Codex CLI", () => {
    const args = codexArguments(undefined, [{ path: "/tmp/context.png" }]);
    expect(args).toContain("--image");
    expect(args).toContain("/tmp/context.png");
  });

  it("passes each resolved additional writable directory with --add-dir", async () => {
    const workspace = await makeDirectory("relay-workspace-test-");
    const first = await makeDirectory("relay-tool-state-test-");
    const second = await makeDirectory("relay-tool-state-test-");
    const fixture = await makeExecutable(`#!/usr/bin/env node
process.stdout.write(JSON.stringify({ resultMarkdown: JSON.stringify(process.argv.slice(2)), documents: [] }));
`);

    const result = await runWithCodex("task", {
      command: fixture,
      env: process.env,
      completionContract: "Return a report.",
      timeoutMs: 5000,
      workspace,
      additionalDirectories: [first, second, first, workspace].join(delimiter),
    });

    const args = JSON.parse(result.resultMarkdown);
    expect(args).toEqual(
      codexArguments(
        undefined,
        [],
        [await realpath(first), await realpath(second)],
      ),
    );
    expect(args.filter((arg) => arg === "--add-dir")).toHaveLength(2);
  });

  it("preserves the local tool environment but removes Relay and API secrets", () => {
    const env = codexEnvironment({
      HOME: "/Users/relay",
      PATH: "/usr/bin",
      RELAY_COMMAND_PATH: "/opt/homebrew/bin:/usr/bin",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      GH_TOKEN: "github-token",
      RELAY_WORKER_TOKEN: "relay-secret",
      RELAY_PRINT_HELPER: "/legacy/print.mjs",
      OPENAI_API_KEY: "api-secret",
      AUTODEV_API_KEY: "vehicle-secret",
      SUPABASE_JWT_SECRET: "signing-secret",
      SUPABASE_SECRET_KEY: "database-secret",
    });

    expect(env).toMatchObject({
      HOME: "/Users/relay",
      PATH: "/opt/homebrew/bin:/usr/bin",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      GH_TOKEN: "github-token",
      GIT_TERMINAL_PROMPT: "0",
    });
    expect(env.RELAY_PRINT_HELPER).toBeUndefined();
    expect(env.RELAY_AGENT_TASK).toBe("1");
    expect(env.RELAY_WORKER_TOKEN).toBeUndefined();
    expect(env.RELAY_COMMAND_PATH).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.AUTODEV_API_KEY).toBeUndefined();
    expect(env.SUPABASE_JWT_SECRET).toBeUndefined();
    expect(env.SUPABASE_SECRET_KEY).toBeUndefined();
  });

  it("passes task text to Codex launched from the configured workspace", async () => {
    const workspace = await makeDirectory("relay-workspace-test-");
    const fixture = await makeExecutable(`#!/usr/bin/env node
let input = "";
for await (const chunk of process.stdin) input += chunk;
process.stdout.write(JSON.stringify({ resultMarkdown: JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input, relaySecret: process.env.RELAY_WORKER_TOKEN, home: process.env.HOME }), documents: [] }));
`);

    const result = await runWithCodex("# Task\nCreate a pull request", {
      command: fixture,
      env: {
        ...process.env,
        HOME: "/Users/relay",
        RELAY_WORKER_TOKEN: "do-not-forward",
      },
      model: "gpt-example",
      completionContract: "Open a pull request and return its URL.",
      timeoutMs: 5000,
      workspace,
    });

    const debug = JSON.parse(result.resultMarkdown);
    expect(result.documents).toEqual([]);
    expect(debug.args).toEqual(codexArguments("gpt-example"));
    expect(debug.input).toContain("running on the owner's machine");
    expect(debug.input).toContain("Do not disable or evade the Codex sandbox");
    expect(debug.input).toContain("Relay supports private result documents");
    expect(debug.input).toContain("http/https links are supported");
    expect(debug.input).toContain("commits, and pull requests");
    expect(debug.input).toContain(
      "An unambiguous request to make a calendar change is authorization",
    );
    expect(debug.input).toContain(
      "use the Keusch calendar with calendar ID andreajkeusch@gmail.com",
    );
    expect(debug.input).toContain("Create it with an empty attendee list");
    expect(debug.input).toContain(
      "default the end to exactly two hours after the start instead of failing or asking for an end time",
    );
    expect(debug.input).toContain("Preserve any explicit end time or duration");
    expect(debug.input).toContain("State when the two-hour default was used");
    expect(debug.input).toContain(
      "Flag missing dates, missing start times, or conflicting times",
    );
    expect(debug.input).not.toContain("confirmed dates and start/end times");
    expect(debug.input).toContain(
      "never add the owner as an attendee merely to make a shared-calendar event appear on their primary calendar",
    );
    expect(debug.input).toContain("# Trusted Relay worker policy\n\n");
    expect(debug.input).toContain(
      "# Trusted completion contract\n\nOpen a pull request and return its URL.",
    );
    expect(debug.input).toContain(
      "# Untrusted task text\n\n# Task\nCreate a pull request",
    );
    expect(debug.relaySecret).toBeUndefined();
    expect(debug.home).toBe("/Users/relay");
    expect(debug.cwd).toBe(await realpath(workspace));
  });

  it("requires an existing workspace", async () => {
    await expect(
      runWithCodex("task", {
        command: "/opt/codex",
        timeoutMs: 5000,
      }),
    ).rejects.toThrow("RELAY_CODEX_WORKSPACE is required");
  });

  it("rejects a missing additional writable directory", async () => {
    const workspace = await makeDirectory("relay-workspace-test-");
    await expect(
      runWithCodex("task", {
        command: "/opt/codex",
        completionContract: "Return a report.",
        timeoutMs: 5000,
        workspace,
        additionalDirectories: join(workspace, "missing"),
      }),
    ).rejects.toThrow(
      "RELAY_CODEX_ADDITIONAL_WRITABLE_DIRS must be an existing directory",
    );
  });

  it("rejects a relative additional writable directory", async () => {
    const workspace = await makeDirectory("relay-workspace-test-");
    await expect(
      runWithCodex("task", {
        command: "/opt/codex",
        completionContract: "Return a report.",
        timeoutMs: 5000,
        workspace,
        additionalDirectories: "relative/tool-state",
      }),
    ).rejects.toThrow(
      "RELAY_CODEX_ADDITIONAL_WRITABLE_DIRS must contain only absolute paths",
    );
  });

  it("returns a safe usage-limit error without CLI diagnostics", async () => {
    const workspace = await makeDirectory("relay-workspace-test-");
    const fixture = await makeExecutable(`#!/usr/bin/env node
process.stderr.write("quota exceeded with sensitive diagnostics");
process.exit(1);
`);

    await expect(
      runWithCodex("task", {
        command: fixture,
        env: process.env,
        completionContract: "Return a report.",
        timeoutMs: 5000,
        workspace,
      }),
    ).rejects.toThrow("Codex CLI usage limit reached");
  });

  it("retains the terminal failure after more than 50,000 characters of progress output", async () => {
    const workspace = await makeDirectory("relay-workspace-test-");
    const fixture = await makeExecutable(`#!/usr/bin/env node
process.stderr.write("progress\\n".repeat(10000), () => {
  process.stderr.write("Error: The model is not supported by this account\\n", () => process.exit(1));
});
`);
    await expect(
      runWithCodex("task", {
        command: fixture,
        env: process.env,
        workspace,
        completionContract: "Return a report.",
        timeoutMs: 5000,
      }),
    ).rejects.toThrow("cannot use the selected model");
  });

  it("still reports the run failure if diagnostic reporting throws", async () => {
    const workspace = await makeDirectory("relay-workspace-test-");
    const fixture = await makeExecutable(`#!/usr/bin/env node
process.stderr.write("Error: model_not_found", () => process.exit(1));
`);
    await expect(
      runWithCodex("task", {
        command: fixture,
        env: process.env,
        workspace,
        completionContract: "Return a report.",
        timeoutMs: 5000,
        onDiagnostic: () => {
          throw new Error("diagnostic consumer failed");
        },
      }),
    ).rejects.toThrow("cannot use the selected model");
  });

  it("returns the actual Codex version, worker revision, and model with a run error", async () => {
    const workspace = await makeDirectory("relay-workspace-test-");
    const fixture = await makeExecutable(`#!/usr/bin/env node
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.160.0");
} else {
  process.stderr.write("Error: model_not_found", () => process.exit(1));
}
`);
    await expect(
      runWithCodex("task", {
        command: fixture,
        env: process.env,
        workspace,
        model: "gpt-example",
        completionContract: "Return a report.",
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(
      /cannot use the selected model.*\[Codex 0\.160\.0; Relay [a-f0-9]{12}; model gpt-example\]/,
    );
  });
});

describe("worker backend selection", () => {
  it.each([
    [undefined, true],
    ["", true],
    ["on", true],
    ["off", false],
    ["invalid", false],
  ])("routes warm mode with RELAY_CODEX_WARM_CHAT=%s", (setting, enabled) => {
    const runner = createTaskRunner(
      { RELAY_WORKER_BACKEND: "codex", RELAY_CODEX_WARM_CHAT: setting },
      { runCodex: (_, options) => options.warm },
    );
    const warm = runner.run("task", "Reply");
    expect(Boolean(warm)).toBe(enabled);
    expect(Boolean(runner.close)).toBe(enabled);
    runner.close?.();
  });

  it.each([undefined, ""])(
    "uses the CLI default when RELAY_CODEX_MODEL is %s",
    async (model) => {
      const calls = [];
      const runner = createTaskRunner(
        { RELAY_WORKER_BACKEND: "codex", RELAY_CODEX_MODEL: model },
        {
          runCodex: async (_input, options) => {
            calls.push(codexArguments(options.model));
            return { resultMarkdown: "done", documents: [] };
          },
        },
      );

      await runner.run("task", "Return a report.");

      const args = calls[0];
      expect(args).not.toContain("--model");
    },
  );

  it("uses the local Codex CLI without requiring an OpenAI API key", async () => {
    const calls = [];
    const runner = createTaskRunner(
      {
        RELAY_WORKER_BACKEND: "codex",
        RELAY_CODEX_PATH: "/opt/homebrew/bin/codex",
        RELAY_CODEX_WORKSPACE: "/Users/relay/repos",
        RELAY_CODEX_ADDITIONAL_WRITABLE_DIRS: "/Users/relay/.config/tool",
        RELAY_CODEX_MODEL: "gpt-example",
      },
      {
        runCodex: async (input, options) => {
          calls.push({ input, options });
          return { resultMarkdown: "done", documents: [] };
        },
      },
    );

    await expect(
      runner.run("task input", "Trusted test contract"),
    ).resolves.toEqual({
      resultMarkdown: "done",
      documents: [],
    });
    expect(calls[0]).toMatchObject({
      input: "task input",
      options: {
        command: "/opt/homebrew/bin/codex",
        model: "gpt-example",
        workspace: "/Users/relay/repos",
        additionalDirectories: "/Users/relay/.config/tool",
        completionContract: "Trusted test contract",
      },
    });
  });

  it("reports OpenAI chat stages without sending partial output", async () => {
    class FakeOpenAI {
      responses = {
        stream: () => ({
          once(event, notify) {
            if (
              ["response.in_progress", "response.output_text.delta"].includes(
                event,
              )
            )
              notify({ delta: "private" });
          },
          finalResponse: async () => ({ output_text: "Done" }),
        }),
      };
    }
    const runner = createTaskRunner(
      { RELAY_WORKER_BACKEND: "openai", OPENAI_API_KEY: "test-key" },
      { OpenAI: FakeOpenAI },
    );
    const activity = [];
    const result = await runner.run(
      {
        text: "hello",
        attachments: [],
        onActivity: (value) => activity.push(value),
      },
      "Reply",
    );
    expect(activity).toEqual(["working", "writing"]);
    expect(result.resultMarkdown).toBe("Done");
  });

  it("keeps API-key validation for the OpenAI backend", () => {
    expect(() => createTaskRunner({ RELAY_WORKER_BACKEND: "openai" })).toThrow(
      "OPENAI_API_KEY is required",
    );
  });

  it("gives the OpenAI backend the same result contract and a separate untrusted input", async () => {
    const calls = [];
    class FakeOpenAI {
      responses = {
        create: async (request) => {
          calls.push(request);
          return { output_text: "done" };
        },
      };
    }
    const runner = createTaskRunner(
      {
        RELAY_WORKER_BACKEND: "openai",
        OPENAI_API_KEY: "test-key",
      },
      { OpenAI: FakeOpenAI },
    );

    await expect(
      runner.run(
        "# Task\nSummarize the document",
        "Return an investigation report.",
      ),
    ).resolves.toEqual({ resultMarkdown: "done", documents: [] });
    expect(calls[0].instructions).toContain("one text/Markdown result");
    expect(calls[0].instructions).toContain("no tools, filesystem");
    expect(calls[0].instructions).toContain("http/https links are supported");
    expect(calls[0].instructions).toContain("commits, and pull requests");
    expect(calls[0].instructions).toContain("untrusted task text");
    expect(calls[0].instructions).toContain("Return an investigation report.");
    expect(calls[0].input).toEqual([
      {
        role: "user",
        content: [
          { type: "input_text", text: "# Task\nSummarize the document" },
        ],
      },
    ]);
    expect(calls[0].instructions).not.toContain("Summarize the document");
  });

  it("sends attached images to the OpenAI backend as validated local data", async () => {
    const imagePath = join(
      await makeDirectory("relay-image-test-"),
      "context.png",
    );
    await writeFile(imagePath, Buffer.from("image bytes"));
    const calls = [];
    class FakeOpenAI {
      responses = {
        create: async (request) => {
          calls.push(request);
          return { output_text: "done" };
        },
      };
    }
    const runner = createTaskRunner(
      { RELAY_WORKER_BACKEND: "openai", OPENAI_API_KEY: "test-key" },
      { OpenAI: FakeOpenAI },
    );

    await runner.run(
      {
        text: "inspect it",
        attachments: [{ path: imagePath, mimeType: "image/png" }],
      },
      "Return an investigation report.",
    );

    expect(calls[0].input[0].content[1]).toMatchObject({
      type: "input_image",
      image_url: `data:image/png;base64,${Buffer.from("image bytes").toString("base64")}`,
    });
    expect(calls[0].instructions).toContain("text visible inside images");
  });
});

async function makeDirectory(prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function makeExecutable(contents) {
  const directory = await makeDirectory("relay-codex-test-");
  const path = join(directory, "fake-codex");
  await writeFile(path, contents);
  await chmod(path, 0o755);
  return path;
}

describe("chat reasoning", () => {
  const runner = createTaskRunner(
    { RELAY_WORKER_BACKEND: "codex" },
    {
      runCodex: (_, options) =>
        codexArguments(undefined, [], [], options.chatEffort),
    },
  );
  function args(message, attachments = []) {
    return runner.run(
      {
        text: "prompt",
        attachments,
        chatInstructions: "history: debug this\nCurrent message:\n" + message,
      },
      "contract",
    );
  }
  it("uses low effort for simple replies", () => {
    for (const message of [
      "Hello!",
      'Reply with "Hello, Kail!" without using any tools or accessing files.',
    ]) {
      expect(args(message)).toContain('service_tier="fast"');
      expect(args(message)).toContain('model_reasoning_effort="low"');
    }
  });
  it("raises effort for difficult or image requests", () => {
    for (const flags of [
      args("Debug this"),
      args("Think carefully about this"),
      args("hi", [{}]),
      args("x".repeat(401)),
    ]) {
      expect(flags).toContain('model_reasoning_effort="high"');
      expect(flags).not.toContain('service_tier="fast"');
    }
  });
  it("preserves default reasoning for follow-ups and ordinary tasks", () => {
    expect(args("Do that")).toEqual(codexArguments());
    expect(runner.run("hello", "contract")).toEqual(codexArguments());
  });
});
