import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { POST as upload } from "./attachments/route";
import { GET as cleanup } from "./cleanup/route";
import { GET as serve } from "../worker/runs/[runId]/files/[attachmentId]/route";
import { digest, maxBytes } from "../../../lib/site-files";
import { downloadInputs } from "../../../worker/inputs.mjs";
import { createRelayClient } from "../../../worker/relay-client.mjs";

const { admin } = vi.hoisted(() => ({ admin: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: admin }));
const token = "c".repeat(64),
  owner = randomUUID(),
  run = randomUUID(),
  task = randomUUID();
const origin = "https://relay.test";
const worker = { id: randomUUID(), user_id: owner };
const storage = new Map();
let db;
beforeEach(() => {
  vi.stubEnv("RELAY_SITE_BRIDGE_OWNER_ID", owner);
  vi.stubEnv("RELAY_SITE_BRIDGE_TOKEN_SHA256", digest(token));
  vi.stubEnv("CRON_SECRET", "test-secret");
  db = {
    storage: {
      from: () => ({
        upload: async (id, bytes, { contentType }) => {
          storage.set(id, new Blob([bytes], { type: contentType }));
          return {};
        },
        download: async (id) => ({ data: storage.get(id) }),
        remove: vi.fn(),
      }),
    },
    rpc: vi.fn(),
    insert: vi.fn().mockResolvedValue({}),
    single: async () => ({ data: { expires_at: "later" } }),
    maybeSingle: vi.fn(),
  };
  for (const key of [
    "from",
    "update",
    "delete",
    "in",
    "eq",
    "gt",
    "is",
    "select",
  ])
    db[key] = vi.fn().mockReturnThis();
  admin.mockReturnValue(db);
});
afterEach(() => {
  storage.clear();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
function post(bytes, type, extra = {}) {
  return upload(
    new Request(origin, {
      method: "POST",
      body: bytes,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": type,
        "Content-Length": String(bytes.length),
        "X-Request-Id": task,
        "X-File-Name": "../../hello world.exe",
        "X-Content-Sha256": digest(bytes),
        ...extra,
      },
    }),
  );
}
it("rejects bad credentials, oversized bodies, digest mismatch and mislabeled bytes before storage", async () => {
  const bad = Buffer.from("not an image");
  for (const [headers, status] of [
    [{ Authorization: "" }, 401],
    [{ "Content-Length": String(maxBytes + 1) }, 413],
    [{ "Content-Length": "1" }, 413],
    [{ "X-Content-Sha256": "0".repeat(64) }, 422],
    [{}, 422],
  ]) {
    expect((await post(bad, "image/png", headers)).status).toBe(status);
  }
  expect((await post(bad, "application/pdf")).status).toBe(422);
  expect((await post(bad, "text/html")).status).toBe(400);
  expect(admin).not.toHaveBeenCalled();
});

function pdf() {
  let text = "%PDF-1.4\n";
  let xref = "xref\n0 4\n0000000000 65535 f \n";
  for (const [i, body] of [
    "<</Type /Catalog /Pages 2 0 R>>",
    "<</Type /Pages /Count 1 /Kids [3 0 R]>>",
    "<</Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources <<>>>>",
  ].entries()) {
    xref += String(text.length).padStart(10, "0") + " 00000 n \n";
    text += i + 1 + " 0 obj\n" + body + "\nendobj\n";
  }
  return Buffer.from(
    text +
      xref +
      "trailer\n<</Size 4 /Root 1 0 R>>\nstartxref\n" +
      text.length +
      "\n%%EOF\n",
  );
}

const client = createRelayClient({
  relayUrl: origin,
  workerToken: "relay_fixture",
  fetchImpl: (url, init) =>
    serve(new Request(url, init), {
      params: Promise.resolve({
        runId: run,
        attachmentId: url.split("/").pop(),
      }),
    }),
});
it("preserves original PNG and PDF bytes through private storage, worker API and disk", async () => {
  const png = await sharp({
    create: { width: 5, height: 5, channels: 3, background: "red" },
  })
    .png()
    .toBuffer();
  const dir = await mkdtemp(join(process.cwd(), ".relay-input-"));
  try {
    for (const [bytes, type] of [
      [png, "image/png"],
      [pdf(), "application/pdf"],
    ]) {
      const response = await post(bytes, type);
      expect(response.status).toBe(201);
      const {
        data: [file],
      } = await response.json();
      expect(file.file_name).toMatch(/^hello_world\.(png|pdf)$/);
      expect(db.insert).toHaveBeenCalledWith({
        ...fileWithoutExpiry(file),
        request_id: task,
        user_id: owner,
      });
      db.maybeSingle
        .mockResolvedValueOnce({ data: worker })
        .mockResolvedValueOnce({ data: { task_id: task } })
        .mockResolvedValueOnce({ data: { ids: [file.id] } })
        .mockResolvedValueOnce({ data: file });
      const [input] = await downloadInputs(
        run,
        [{ ...file, source: "site" }],
        dir,
        client.download,
      );
      expect(await readFile(input.path)).toEqual(bytes);
      expect(db.eq).toHaveBeenCalledWith("worker_id", worker.id);
      expect(db.eq).toHaveBeenCalledWith("status", "working");
      expect(db.eq).toHaveBeenCalledWith("user_id", owner);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
function fileWithoutExpiry(file) {
  const copy = { ...file };
  delete copy.expires_at;
  return copy;
}
it("denies revoked, unassigned, unrelated and expired downloads", async () => {
  for (const rows of [
    [null],
    [worker, null],
    [worker, { task_id: task }, { ids: [] }],
    [worker, { task_id: task }, { ids: [task] }, null],
  ]) {
    for (const data of rows) db.maybeSingle.mockResolvedValueOnce({ data });
    await expect(
      client.download("/" + task, { mime_type: "application/pdf" }),
    ).rejects.toThrow(/401|404|410/);
  }
});
it("retains deletion records until private storage confirms removal", async () => {
  const get = (key) =>
    cleanup(
      new Request(origin, { headers: { Authorization: "Bearer " + key } }),
    );
  expect((await get(token)).status).toBe(401);
  const remove = vi
    .fn()
    .mockResolvedValueOnce({ error: new Error("secret") })
    .mockResolvedValueOnce({});
  db.storage.from = () => ({ remove });
  db.rpc.mockResolvedValue({ data: [task] });
  expect((await get("test-secret")).status).toBe(503);
  expect(db.delete).not.toHaveBeenCalled();
  expect((await get("test-secret")).status).toBe(200);
  expect(remove).toHaveBeenCalledTimes(2);
  expect(db.in).toHaveBeenCalledWith("id", [task]);
});

it("fails before writing on traversal, tampering or oversized downloads", async () => {
  const file = {
    id: randomUUID(),
    file_name: "x.pdf",
    source: "site",
    mime_type: "application/pdf",
    sha256: "0".repeat(64),
    byte_size: 3,
  };
  const download = vi.fn(async () => Buffer.from("abc"));
  await expect(
    downloadInputs(run, [{ ...file, id: "../escape" }], ".", download),
  ).rejects.toThrow("metadata");
  expect(download).not.toHaveBeenCalled();
  await expect(downloadInputs(run, [file], ".", download)).rejects.toThrow(
    "integrity",
  );
  const oversized = createRelayClient({
    relayUrl: origin,
    workerToken: "relay_fixture",
    fetchImpl: async () =>
      new Response("abcd", { headers: { "content-type": file.mime_type } }),
  });
  await expect(
    downloadInputs(run, [file], ".", oversized.download),
  ).rejects.toThrow("exceeds");
});

it("queues only authenticated explicit monochrome uploads using the bound owner", async () => {
  const { POST } = await import("./print/route");
  const bytes = pdf();
  const settings = {
    printer_alias: "Office",
    mode: "monochrome",
    media: "na_letter_8.5x11in",
  };
  const submit = (options, auth = "Bearer " + token) =>
    POST(
      new Request(origin, {
        method: "POST",
        body: bytes,
        headers: {
          authorization: auth,
          "content-type": "application/pdf",
          "content-length": String(bytes.length),
          "x-request-id": task,
          "x-file-name": "page.pdf",
          "x-content-sha256": digest(bytes),
          "x-print-settings": JSON.stringify(options),
        },
      }),
    );
  expect((await submit(settings, "")).status).toBe(401);
  for (const extra of [
    { mode: "color" },
    { owner },
    { copies: 2 },
    { printer_alias: "" },
    { uri: "ipp://example" },
    { dpi: 900 },
  ]) {
    expect((await submit({ ...settings, ...extra })).status).toBe(400);
  }
  expect(admin).not.toHaveBeenCalled();
  db.rpc.mockResolvedValue({ data: task });
  expect((await submit(settings)).status).toBe(202);
  expect(db.rpc).toHaveBeenCalledWith(
    "queue_alias_print",
    expect.objectContaining({
      p_owner: owner,
      p_id: task,
      p_alias: "Office",
      p_inline: true,
      p_file: [...storage.keys()][0],
    }),
  );
});

it("queues compact Letter PNGs in one call, falling back only for an absent RPC", async () => {
  const { POST } = await import("./print/route");
  const bytes = await sharp({
    create: { width: 512, height: 512, channels: 3, background: "#808080" },
  })
    .png({ compressionLevel: 0 })
    .toBuffer();
  const settings = {
    printer_alias: "Office",
    mode: "monochrome",
    media: "na_letter_8.5x11in",
  };
  const submit = (hash) =>
    POST(
      new Request(origin, {
        method: "POST",
        body: bytes,
        headers: {
          authorization: "Bearer " + token,
          "content-type": "image/png",
          "content-length": String(bytes.length),
          "x-request-id": task,
          "x-file-name": "page.png",
          "x-content-sha256": hash,
          "x-print-settings": JSON.stringify(settings),
        },
      }),
    );
  db.rpc.mockResolvedValue({ data: task });
  expect((await submit("0".repeat(64))).status).toBe(422);
  expect(storage.size).toBe(0);
  expect((await submit(digest(bytes))).status).toBe(202);
  expect(storage.size).toBe(0);
  expect(db.insert).not.toHaveBeenCalled();
  expect(db.rpc).toHaveBeenCalledTimes(1);
  const [rpc, args] = db.rpc.mock.calls[0];
  expect(rpc).toBe("queue_direct_png");
  const compact = Buffer.from(args.p_png, "base64");
  expect(compact.length).toBeLessThan(bytes.length);
  expect(args.p_sha).toBe(digest(compact));
  db.rpc.mockResolvedValueOnce({
    error: { code: "timeout", message: "uncertain" },
  });
  expect((await submit(digest(bytes))).status).toBe(503);
  expect(storage.size).toBe(0);
  db.rpc.mockResolvedValueOnce({ error: { code: "PGRST202" } });
  expect((await submit(digest(bytes))).status).toBe(202);
  expect(storage.size).toBe(1);
  expect(db.rpc.mock.calls.at(-1)[0]).toBe("queue_alias_print");
});

it("serves verified database bytes to legacy workers only for matching file metadata", async () => {
  const { GET } = await import("../worker/printer-jobs/[jobId]/file/route");
  const bytes = Buffer.from("sample");
  const file = {
    id: randomUUID(),
    mime_type: "image/png",
    sha256: digest(bytes),
    byte_size: bytes.length,
  };
  const fetchFile = (payload) => {
    db.maybeSingle
      .mockResolvedValueOnce({ data: worker })
      .mockResolvedValueOnce({ data: { file } })
      .mockResolvedValueOnce({ data: file })
      .mockResolvedValueOnce({ data: { payload } });
    return GET(
      new Request(origin, {
        headers: { authorization: "Bearer relay_fixture" },
      }),
      { params: Promise.resolve({ jobId: task }) },
    );
  };
  expect((await fetchFile("\\x0000")).status).toBe(422);
  const response = await fetchFile("\\x" + bytes.toString("hex"));
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
});
