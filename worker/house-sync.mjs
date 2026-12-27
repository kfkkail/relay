import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import assets from "../lib/house-assets.json" with { type: "json" };

const run = promisify(execFile);
const route = "/api/worker/house";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function github(path, ref, signal) {
  const { stdout } = await run(
    "gh",
    [
      "api",
      "--hostname",
      "github.com",
      "-H",
      "Accept: application/vnd.github.raw+json",
      `repos/kfkkail/ashford-lane/contents/${path}?ref=${ref}`,
    ],
    {
      encoding: "buffer",
      maxBuffer: 100 * 1024 * 1024,
      timeout: 120000,
      signal,
      env: {
        ...process.env,
        PATH: process.env.RELAY_COMMAND_PATH || process.env.PATH,
        GH_PROMPT_DISABLED: "1",
      },
    },
  );
  return stdout;
}

export async function syncHouse(request, signal, read = github) {
  const send = (body) =>
    request(route, { method: "POST", signal, body: JSON.stringify(body) });
  const { current, manifest } = await send({ action: "status" });
  const model = JSON.parse(await read("house/current.json", "main", signal));
  if (
    !/^R[0-9]+$/.test(model.revision) ||
    model.asset !== `models/House-Baseline-${model.revision}.glb` ||
    !/^[a-f0-9]{64}$/.test(model.sha256)
  )
    throw new Error("Invalid house reference");
  const reuse = manifest?.viewer === assets.viewer;
  if (
    reuse &&
    manifest.model.sha256 === model.sha256 &&
    manifest.model.asset === model.asset
  )
    return false;
  const parts = {};
  async function upload(path, bytes) {
    const ids = [];
    for (let i = 0; i < bytes.length; i += assets.chunkBytes) {
      const body = bytes.subarray(i, i + assets.chunkBytes);
      const { id } = await request(route, {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/octet-stream" },
        body,
      });
      if (id !== sha(body)) throw new Error("House part mismatch");
      ids.push(id);
    }
    parts[path] = ids;
  }
  const bytes = await read(model.asset, "main", signal);
  if (sha(bytes) !== model.sha256) throw new Error("House checksum mismatch");
  await upload(model.asset, bytes);
  for (const file of assets.files) {
    if (reuse) {
      parts[file] = manifest.parts[file];
      continue;
    }
    const data = await read(file, assets.viewer, signal);
    if (assets.integrity[file] && sha(data) !== assets.integrity[file])
      throw new Error("Viewer checksum mismatch");
    await upload(file, data);
  }
  await send({
    action: "publish",
    previous: current,
    manifest: { viewer: assets.viewer, model, parts },
  });
  return true;
}

// Independent of task and printer slots. Only schedule after each attempt settles.
export function startHouseSync(request, signal) {
  let timer;
  async function tick() {
    try {
      if (await syncHouse(request, signal)) console.log("House viewer synced");
    } catch (error) {
      if (!signal.aborted)
        console.warn(
          "House sync unavailable. Check worker access, gh auth and private storage.",
          error.code ?? "",
        );
    } finally {
      if (!signal.aborted)
        timer = setTimeout(tick, 24 * 60 * 60 * 1000).unref();
    }
  }
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  void tick();
}
