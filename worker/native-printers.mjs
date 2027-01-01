import { printCache } from "./print-cache.mjs";
const cache = printCache();
import { fork } from "node:child_process";

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile, rm, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const child = fileURLToPath(
  new URL("./native-printer-child.mjs", import.meta.url),
);

// The native print command never needs worker/API tokens or model credentials.
function printerEnvironment() {
  const keys = [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "LD_LIBRARY_PATH",
  ];
  return Object.fromEntries(
    keys
      .filter((key) => process.env[key] !== undefined)
      .map((key) => [key, process.env[key]]),
  );
}
export function printerCapabilities(env = process.env) {
  return env.RELAY_CODEX_WORKSPACE ? ["native_printers"] : [];
}
// Blocking utilities stay isolated. The child has no network credentials.
// Only the parent can exchange a successful preflight for one authorization.
function execute(root, config, authorize, ready) {
  return new Promise((resolve, reject) => {
    const proc = fork(child, [root, config], {
      execArgv: [],
      env: printerEnvironment(),
      silent: true,
      timeout: 240000,
    });
    // Retain the parent failure across SIGTERM. Wait for close before
    // allowing runPrinterJob to remove the child's scratch directory.
    let failure;
    function stop(message) {
      failure ??= new Error(message);
      proc.kill();
    }
    if (ready)
      ready.then(
        () => {
          if (proc.connected) proc.send("input-ready");
        },
        (err) =>
          stop(
            err?.code === "ENOSPC"
              ? "Printer workspace is out of space"
              : "Printer attachment download, verification or staging failed",
          ),
      );
    let error = "",
      result,
      requested = false;
    proc.stderr.on("data", (chunk) => {
      error = (error + chunk).slice(0, 300);
    });
    proc.stdout.resume();
    proc.on("error", reject);
    proc.on("message", async (message) => {
      if (message === "validated" && authorize && !requested) {
        requested = true;
        try {
          await authorize();
          if (proc.connected) proc.send("authorized");
        } catch (err) {
          stop(
            err?.message === "Printer job is no longer available."
              ? "Printer job is no longer available."
              : "Relay could not authorize the print job",
          );
        }
      } else if (message?.result) result = message.result;
    });
    proc.once("close", (code, signal) => {
      if (failure) reject(failure);
      else if (code === 0 && result) resolve(result);
      else
        reject(
          new Error(
            error.trim() ||
              (signal
                ? `Printer process stopped by ${signal}`
                : `Printer process exited without a receipt (code ${code})`),
          ),
        );
    });
  });
}
export async function runPrinterJob(
  job,
  request,
  download,
  { workspace = process.env.RELAY_CODEX_WORKSPACE, invoke } = {},
) {
  const start = performance.now();
  const timings = {};
  const elapsed = () => Math.round(performance.now() - start);
  const endpoint = "/api/worker/printer-jobs/" + job.id;
  const send = (data) =>
    request(endpoint, { method: "POST", body: JSON.stringify(data) });
  let begun = false,
    dir,
    jobId,
    ready;
  try {
    if (!workspace)
      throw new Error("Printer worker workspace is not configured");
    const root = await realpath(resolve(workspace));
    const scratch = join(root, ".relay");
    await mkdir(scratch, { recursive: true, mode: 0o700 });
    if ((await realpath(scratch)) !== scratch)
      throw new Error("Invalid local printer workspace");
    dir = await mkdtemp(join(scratch, "native-"));
    const input = join(dir, "input"),
      pdf = join(dir, "document.pdf"),
      config = join(dir, "job.json");
    const call =
      invoke ??
      (async (data, authorize) => {
        await writeFile(config, JSON.stringify(data), { mode: 0o600 });
        return execute(
          root,
          config,
          authorize,
          data.waitForInput ? ready : undefined,
        );
      });
    if (job.kind === "discover") {
      const devices = await call({ action: "discover" });
      await send({ action: "discovered", devices });
      return;
    }
    if (job.kind === "setup") {
      const device = await call({ action: "setup", printer: job.printer, pdf });
      await send({
        action: "setup",
        device,
        message: device.supported
          ? "Printer setup verified. Ready for a test page."
          : device.reason || "Printer setup is incomplete.",
      });
      return;
    }
    if (!["test", "print"].includes(job.kind))
      throw new Error("Unknown native printer job");
    const parallel =
      !invoke &&
      job.kind === "print" &&
      job.printer?.media === "na_letter_8.5x11in" &&
      job.printer.format === "urf-direct";
    if (job.kind === "print") {
      const f = job.file;
      if (
        !f ||
        !Number.isSafeInteger(f.byte_size) ||
        f.byte_size < 1 ||
        f.byte_size > 4 * 1024 * 1024 ||
        !/^[a-f0-9]{64}$/.test(f.sha256)
      )
        throw new Error("Invalid attachment metadata");
      const before = elapsed();
      ready = (async () => {
        const inline = job.inline_png;
        if (
          inline !== undefined &&
          (f.mime_type !== "image/png" ||
            f.byte_size > 65536 ||
            typeof inline !== "string" ||
            inline.length !== 4 * Math.ceil(f.byte_size / 3))
        )
          throw Error("Invalid print handoff");
        const bytes =
          inline === undefined
            ? await download(endpoint + "/file", f)
            : Buffer.from(inline, "base64");
        if (
          bytes.length !== f.byte_size ||
          createHash("sha256").update(bytes).digest("hex") !== f.sha256
        )
          throw new Error("Attachment checksum mismatch");
        timings.download_ms = elapsed() - before;
        await writeFile(input, bytes, { mode: 0o600 });
      })();
      if (!parallel) await ready;
      else ready.catch(() => {});
    }
    const base = { printer: job.printer, pdf };
    const resultPromise = call(
      {
        ...base,
        action: "submit",
        kind: job.kind,
        input,
        mime: job.file?.mime_type,
        ...(parallel
          ? { waitForInput: true, stable: cache.read(job.printer) }
          : {}),
      },
      async () => {
        const before = elapsed();
        let authorization;
        try {
          try {
            authorization = await send({ action: "begin" });
          } catch (error) {
            // Only the explicit RPC-unavailable response is retryable.
            // The same job must still win working -> submitting. Never
            // retry a lost response, a denial, or the physical Print-Job.
            if (
              error?.httpStatus !== 503 ||
              error.message !== "Cannot authorize submission."
            )
              throw error;
            authorization = await send({ action: "begin" });
          }
        } finally {
          timings.begin_ms = elapsed() - before;
        }
        if (authorization?.authorized !== true)
          throw new Error("Print authorization unavailable");
        begun = true;
      },
    );
    const receipt = await resultPromise;
    if (parallel) cache.save(job.printer, receipt.stable);
    const receivedId = receipt?.jobId;
    if (
      receipt?.status !== "accepted" ||
      typeof receivedId !== "string" ||
      !/^[1-9]\d{0,15}$/.test(receivedId)
    )
      throw new Error("No verified print job ID");
    jobId = receivedId;
    Object.assign(timings, receipt.timings, { worker_to_accept_ms: elapsed() });
    await send({
      action: "result",
      status: "accepted",
      job_id: jobId,
      timings,
      message: "Printer accepted job. Completion not verified.",
    });
    // Acceptance survives a crash or unavailable history. Avoid blocking the
    // next job with sleeps while the printer warms up.
    const before = elapsed();
    try {
      const result = await call({ ...base, action: "status", jobId });
      timings.history_ms = elapsed() - before;
      if (
        result.jobId === jobId &&
        ["completed", "failed"].includes(result.status)
      ) {
        const completed = result.status === "completed";
        await send({
          action: "result",
          status: completed ? "completed" : "uncertain",
          job_id: jobId,
          timings: { ...timings, worker_to_history_ms: elapsed() },
          message: completed
            ? "Printer confirmed completion."
            : "Printer reported failure or cancellation. Check output before retrying.",
        });
      }
    } catch {
      /* Preserve the durable receipt. */
    }
  } catch (error) {
    if (job.printer) cache.invalidate(job.printer);
    // Losing the HTTP receipt must never downgrade an already recorded
    // acceptance. Retry only its metadata, never the physical submission.
    if (jobId) {
      await send({
        action: "result",
        status: "accepted",
        job_id: jobId,
        timings,
        message: "Printer accepted job. Completion not verified.",
      }).catch(() => {});
      return;
    }
    const message = begun
      ? "Print submission may have occurred. Check printer history before retrying."
      : String(error.message || "Printer preflight failed").slice(0, 500);
    await send({
      action: "result",
      status: begun ? "uncertain" : "failed",
      message,
      timings,
    }).catch(() => {});
  } finally {
    console.info(
      JSON.stringify({
        event: "native_print",
        id: job.id,
        worker_ms: elapsed(),
        ...timings,
      }),
    );
    if (ready) await ready.catch(() => {});
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
