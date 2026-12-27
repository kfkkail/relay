import { startHouseSync } from "./house-sync.mjs";
import { printerCapabilities, runPrinterJob } from "./native-printers.mjs";
import { progressReporter } from "./chat-progress.mjs";
import { CHAT_CONTRACT } from "./chat-contract.mjs";
import { createChatLatency } from "./chat-latency.mjs";
import { createTaskRunner } from "./task-runner.mjs";
import { runVehicleJob, vehicleCapabilities } from "./vehicles/handler.mjs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { downloadInputs } from "./inputs.mjs";
import { join } from "node:path";
import { collectResultDocuments } from "./result-documents.mjs";
import deliverables from "../lib/deliverables.json" with { type: "json" };
import {
  DEFAULT_MAX_CONCURRENT_RUNS,
  fillAvailableSlots,
  nextIdlePollInterval,
} from "./run-scheduler.mjs";
import { createAutoUpdater } from "./auto-update.mjs";
import { createCodexAutoUpdater } from "./codex-update.mjs";
import { startRunHeartbeat } from "./run-heartbeat.mjs";
import { createRelayClient } from "./relay-client.mjs";
import {
  createWakeSignal,
  listenForWakeups,
  duringCliUpdate,
} from "./wakeup.mjs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const relayUrl = required("RELAY_URL").replace(/\/$/, "");
const workerToken = required("RELAY_WORKER_TOKEN");
const { request: relayRequest, download: relayDownload } = createRelayClient({
  relayUrl,
  workerToken,
});
const pollInterval = Number(process.env.RELAY_POLL_INTERVAL_MS || 5000);
const maxIdlePollInterval = Number(
  process.env.RELAY_MAX_IDLE_POLL_INTERVAL_MS || 60000,
);
const runHeartbeatInterval = Number(
  process.env.RELAY_RUN_HEARTBEAT_INTERVAL_MS || 30000,
);
const taskRunner = createTaskRunner();
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const checkForUpdate = createAutoUpdater({ root });
const checkForCodexUpdate = createCodexAutoUpdater();

let stopping = false;
const wake = createWakeSignal();
const wakeConnection = new AbortController();
function stop() {
  stopping = true;
  wakeConnection.abort();
  wake.notify();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

startHouseSync(relayRequest, wakeConnection.signal);

const wakeListener = listenForWakeups({
  request: relayRequest,
  notify: wake.notify,
  signal: wakeConnection.signal,
}).catch(() => {
  if (!stopping)
    console.warn("Worker wake-up listener stopped. Polling remains available.");
});

console.log(
  `Relay worker started with ${taskRunner.backend}; polling ${new URL(relayUrl).origin}; running up to ${DEFAULT_MAX_CONCURRENT_RUNS} agents`,
);

const native = printerCapabilities().length
  ? ["native_printers", "print_handoff_v1"]
  : [];
const claimPriority = native.length
  ? () =>
      relayRequest("/api/worker/runs/claim", {
        method: "POST",
        body: JSON.stringify({
          capabilities: native,
          native_only: true,
        }),
      })
  : undefined;
const activeRuns = new Set();
let idlePollInterval = pollInterval;
while (!stopping) {
  wake.clear();
  let claimedRuns = 0;
  try {
    claimedRuns = await fillAvailableSlots({
      activeRuns,
      claim: () =>
        relayRequest("/api/worker/runs/claim", {
          method: "POST",
          body: JSON.stringify({
            capabilities: [
              ...vehicleCapabilities(),
              ...native,
              ...(taskRunner.backend === "codex" ? ["site_files"] : []),
            ],
            chat: true,
          }),
        }),
      claimPriority,
      run: processClaimedRun,
      onSettled: wake.notify,
    });
  } catch (error) {
    console.error(`Claim failed: ${safeError(error)}`);
  }

  if (!activeRuns.size && !wake.pending && !stopping) {
    const update = await checkForUpdate();
    if (update.status === "updated") {
      console.log(`Worker updated to ${update.revision}; restarting`);
      taskRunner.close?.();
      process.exit(0);
    }
    if (["dirty", "diverged", "error"].includes(update.status)) {
      console.error(
        `Worker update skipped (${update.status})${update.error ? `: ${update.error}` : ""}`,
      );
    }
    if (stopping) break;
    if (wake.pending) continue;
    const codexUpdate = await duringCliUpdate(
      checkForCodexUpdate({ activeRuns: activeRuns.size }),
      {
        wake,
        claim: claimPriority,
        run: processClaimedRun,
        stopping: () => stopping,
        onError: (e) =>
          console.error("Native print claim failed: " + safeError(e)),
      },
    );
    if (codexUpdate.status === "updated") taskRunner.close?.();
    if (["updated", "current"].includes(codexUpdate.status))
      console.log(
        `Codex update check: ${codexUpdate.status} (${codexUpdate.version})`,
      );
    else if (["error", "unsupported"].includes(codexUpdate.status))
      console.error(`Codex update skipped: ${codexUpdate.error}`);
  }
  if (stopping) break;

  if (claimedRuns > 0) idlePollInterval = pollInterval;

  if (!activeRuns.size) {
    await wake.wait(idlePollInterval);
    idlePollInterval = nextIdlePollInterval(idlePollInterval, {
      baseInterval: pollInterval,
      maxInterval: maxIdlePollInterval,
    });
    continue;
  }

  await wake.wait(pollInterval);
}

await Promise.allSettled([wakeListener, ...activeRuns]);
taskRunner.close?.();
console.log("Relay worker stopped");

async function processClaimedRun(claimed) {
  const { run, task, attachments = [] } = claimed;
  console.log(`Claimed run ${run.id} (attempt ${run.attempt})`);
  if (run.job_kind === "native_printer") {
    await runPrinterJob(claimed.printerJob, relayRequest, relayDownload);
    return;
  }
  let attachmentDirectory;
  const latency = task?.conversation ? createChatLatency(run.id) : null;
  const progress = task?.conversation
    ? progressReporter((progress) =>
        relayRequest(`/api/worker/runs/${run.id}/heartbeat`, {
          method: "POST",
          body: JSON.stringify({ progress }),
          signal: AbortSignal.timeout(5000),
        }),
      )
    : null;
  const stopHeartbeat =
    run.job_kind === "vehicle_search"
      ? async () => {}
      : startRunHeartbeat({
          intervalMs: runHeartbeatInterval,
          heartbeat: () =>
            relayRequest(`/api/worker/runs/${run.id}/heartbeat`, {
              method: "POST",
            }),
          onError: (error) =>
            console.error(
              `Heartbeat failed for ${run.id}: ${safeError(error)}`,
            ),
        });
  try {
    if (run.job_kind === "vehicle_search") {
      const result = await runVehicleJob(claimed, relayRequest);
      if (result?.enrichment_failed) return;
      console.log(`Completed vehicle run ${run.id}`);
      return;
    }
    let localAttachments = [];
    if (attachments.length) {
      const workspace =
        taskRunner.backend === "codex"
          ? resolve(required("RELAY_CODEX_WORKSPACE"))
          : process.cwd();
      attachmentDirectory = await mkdtemp(join(workspace, ".relay-input-"));
      localAttachments = await downloadInputs(
        run.id,
        attachments,
        attachmentDirectory,
        relayDownload,
      );
    }
    const input = [
      `# Task\n${task.title}`,
      `# Instructions and context\n${task.instructions}`,
      run.feedback
        ? `# Feedback on the previous attempt\n${run.feedback}`
        : null,
    ]
      .filter(Boolean)
      .join("\n\n");

    const attachmentNote = localAttachments.length
      ? "\n\n# Untrusted input files (metadata only)\n" +
        JSON.stringify(
          localAttachments.map((item) =>
            taskRunner.backend === "codex"
              ? item
              : { fileName: item.fileName, mimeType: item.mimeType },
          ),
        )
      : "";
    const definition = deliverables[task.deliverable];
    if (!definition)
      throw new Error(
        `Relay returned an unsupported deliverable: ${task.deliverable}`,
      );
    progress?.report("start");
    latency?.startRunner();
    const result = await taskRunner.run(
      {
        text: input + attachmentNote,
        attachments: localAttachments,
        onActivity: progress?.report,
        metrics: latency?.codex,
        chatInstructions:
          task.conversation && !run.feedback ? task.instructions : undefined,
      },
      task.conversation ? CHAT_CONTRACT : definition.contract,
    );

    latency?.endRunner();
    progress?.report(result.documents?.length ? "documents" : "finish");
    const documents =
      taskRunner.backend === "codex"
        ? await collectResultDocuments(
            process.env.RELAY_CODEX_WORKSPACE,
            result.documents,
          )
        : [];
    const documentIds = [];
    for (const document of documents) {
      const form = new FormData();
      form.set(
        "file",
        new File([await readFile(document.path)], document.fileName, {
          type: document.mimeType,
        }),
      );
      if (document.description) form.set("description", document.description);
      const uploaded = await relayRequest(
        `/api/worker/runs/${run.id}/documents`,
        { method: "POST", body: form },
      );
      documentIds.push(uploaded.document.id);
    }
    await relayRequest(`/api/worker/runs/${run.id}/complete`, {
      method: "POST",
      body: JSON.stringify({
        resultMarkdown: result.resultMarkdown,
        artifacts: [],
        documentIds,
      }),
    });
    latency?.finish("completed");
    console.log(`Completed run ${run.id}`);
  } catch (error) {
    latency?.endRunner();
    const message = safeError(error);
    console.error(`Run ${run.id} failed: ${message}`);
    try {
      await relayRequest(`/api/worker/runs/${run.id}/fail`, {
        method: "POST",
        body: JSON.stringify({ error: message, lease: run.lease }),
      });
    } catch (reportError) {
      console.error(
        `Could not report failure for ${run.id}: ${safeError(reportError)}`,
      );
    } finally {
      latency?.finish("failed");
    }
  } finally {
    progress?.stop();
    try {
      await stopHeartbeat();
    } finally {
      if (attachmentDirectory)
        await rm(attachmentDirectory, { recursive: true, force: true });
    }
  }
}

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function safeError(error) {
  return error instanceof Error ? error.message : "Unknown error";
}
