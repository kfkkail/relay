import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile, rm, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const child = fileURLToPath(
  new URL("./native-printer-child.mjs", import.meta.url),
);
const execute = promisify(execFile);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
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
export async function runPrinterJob(
  job,
  request,
  download,
  {
    workspace = process.env.RELAY_CODEX_WORKSPACE,
    invoke,
    wait = delay,
    now = () => performance.now(),
    log = console.log,
  } = {},
) {
  const endpoint = "/api/worker/printer-jobs/" + job.id;
  const send = (data) =>
    request(endpoint, { method: "POST", body: JSON.stringify(data) });
  let begun = false,
    dir,
    jobId;
  const started = now();
  const timings = {};
  let outcome = "failed";
  const measure = async (name, operation) => {
    const start = now();
    try {
      return await operation();
    } finally {
      timings[name] = Math.round(now() - start);
    }
  };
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
      spool = join(dir, "spool"),
      config = join(dir, "job.json");
    const call =
      invoke ??
      (async (data) => {
        await writeFile(config, JSON.stringify(data), { mode: 0o600 });
        try {
          const { stdout } = await execute(
            process.execPath,
            [child, root, config],
            {
              timeout: 240000,
              maxBuffer: 256 * 1024,
              env: printerEnvironment(),
            },
          );
          return JSON.parse(stdout);
        } catch (error) {
          throw new Error(
            String(error.stderr || "Printer utility failed or timed out")
              .trim()
              .slice(0, 300),
          );
        }
      });
    if (job.kind === "discover") {
      const devices = await call({ action: "discover" });
      await send({ action: "discovered", devices });
      outcome = "completed";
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
      outcome = "completed";
      return;
    }
    if (!["test", "print"].includes(job.kind))
      throw new Error("Unknown native printer job");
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
      const bytes = await measure("download_ms", () =>
        download(endpoint + "/file", f),
      );
      if (
        bytes.length !== f.byte_size ||
        createHash("sha256").update(bytes).digest("hex") !== f.sha256
      )
        throw new Error("Attachment checksum mismatch");
      await writeFile(input, bytes, { mode: 0o600 });
    }
    const base = { printer: job.printer, pdf, spool };
    const preflight = await measure("prepare_ms", () =>
      call({
        ...base,
        action: "prepare",
        kind: job.kind,
        input,
        mime: job.file?.mime_type,
      }),
    );
    if (
      preflight?.status !== "validated" ||
      !/^[a-f0-9]{64}$/.test(preflight.fingerprint ?? "")
    )
      throw new Error("Printer preflight not verified");
    // If the response is lost, never print. The server may already be submitting.
    const authorization = await measure("authorize_ms", () =>
      send({ action: "begin" }),
    );
    if (authorization?.authorized !== true)
      throw new Error("Print authorization unavailable");
    begun = true;
    const receipt = await measure("submit_ms", () =>
      call({ ...base, action: "print", fingerprint: preflight.fingerprint }),
    );
    const receivedId = receipt?.jobId;
    if (
      receipt?.status !== "accepted" ||
      typeof receivedId !== "string" ||
      !/^[1-9]\d{0,15}$/.test(receivedId)
    )
      throw new Error("No verified print job ID");
    jobId = receivedId;
    outcome = "accepted";
    timings.accepted_ms = Math.round(now() - started);
    // Publish receipt before spending time polling physical completion.
    await send({
      action: "result",
      status: "accepted",
      job_id: jobId,
      message: "Printer accepted job; completion not verified.",
      timings,
    });
    let status = "accepted";
    const checkStarted = now();
    for (let i = 0; i < 3; i++) {
      try {
        const result = await call({ ...base, action: "status", jobId });
        if (result.jobId === jobId && result.status === "completed") {
          status = "completed";
          break;
        }
        if (result.jobId === jobId && result.status === "failed") {
          status = "uncertain";
          break;
        }
      } catch {
        /* acceptance is durable; history may not be available */
      }
      if (i < 2) await wait(3000);
    }
    timings.completion_check_ms = Math.round(now() - checkStarted);
    outcome = status;
    if (status !== "accepted")
      await send({
        action: "result",
        status,
        job_id: jobId,
        message:
          status === "completed"
            ? "Printer confirmed completion."
            : "Printer reported a failed or canceled job; check physical output before retrying.",
        timings,
      });
  } catch (error) {
    outcome = jobId ? "accepted" : begun ? "uncertain" : "failed";
    // A completion request can be lost after a successful print. Do not re-submit.
    const message = jobId
      ? "Printer accepted job; completion not verified."
      : begun
        ? "Print submission may have occurred. Check printer history before retrying."
        : String(error.message || "Printer preflight failed").slice(0, 500);
    await send({
      action: "result",
      status: jobId ? "accepted" : begun ? "uncertain" : "failed",
      message,
      timings,
      ...(jobId ? { job_id: jobId } : {}),
    }).catch(() => {});
  } finally {
    log("Printer latency", {
      jobId: job.id,
      outcome,
      ...timings,
      total_ms: Math.round(now() - started),
    });
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
