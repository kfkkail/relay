import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";

const { admin } = vi.hoisted(() => ({ admin: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: admin }));
import { POST } from "./route";

const owner = randomUUID();
const requestId = randomUUID();
const token = "a".repeat(64);
const hash = (value: Buffer | string) =>
  createHash("sha256").update(value).digest("hex");
let png: Buffer;
let db: ReturnType<typeof mockDb>;
function mockDb() {
  const calls = {
    from: vi.fn((table: string) => (table === "printer_jobs" ? jobs : uploads)),
    rpc: vi.fn(async () => ({ data: requestId, error: null })),
    storage: {
      from: vi.fn(() => ({ upload: vi.fn(async () => ({ error: null })) })),
    },
  };
  const jobs = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
  };
  let metadata: Record<string, unknown>;
  const uploads = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    upsert: vi.fn(async (value: Record<string, unknown>) => {
      metadata = value;
      return { error: null };
    }),
    maybeSingle: vi.fn(async () => ({
      data: {
        ...metadata,
        ready: false,
        expires_at: new Date(Date.now() + 60000).toISOString(),
      },
      error: null,
    })),
  };
  return { ...calls, jobs, uploads };
}
function request(overrides: Record<string, string> = {}, body = png) {
  return new Request("https://relay.test/api/site-bridge/print", {
    method: "POST",
    body: new Uint8Array(body),
    headers: {
      authorization: "Bearer " + token,
      "content-type": "image/png",
      "content-length": String(body.length),
      "x-file-name": "page.png",
      "x-content-sha256": hash(body),
      "x-request-id": requestId,
      "x-printer-alias": "Office",
      ...overrides,
    },
  });
}
beforeEach(async () => {
  vi.stubEnv("RELAY_SITE_BRIDGE_OWNER_ID", owner);
  vi.stubEnv("RELAY_SITE_BRIDGE_TOKEN_SHA256", hash(token));
  png = await sharp({
    create: { width: 4, height: 4, channels: 3, background: "white" },
  })
    .png()
    .toBuffer();
  db = mockDb();
  admin.mockReturnValue(db);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
it("validates actual bytes, stores one private attachment and queues a native alias job", async () => {
  expect((await POST(request())).status).toBe(200);
  expect(db.uploads.upsert).toHaveBeenCalledWith(
    expect.objectContaining({
      id: requestId,
      user_id: owner,
      sha256: hash(png),
    }),
    { onConflict: "id", ignoreDuplicates: true },
  );
  expect(db.rpc).toHaveBeenCalledWith("queue_printer_job_by_alias", {
    p_owner: owner,
    p_id: requestId,
    p_kind: "print",
    p_alias: "Office",
    p_file: requestId,
  });
});
it("rejects credentials, bad digest and invalid alias before storage", async () => {
  expect((await POST(request({ authorization: "" }))).status).toBe(401);
  expect(
    (await POST(request({ "x-content-sha256": "0".repeat(64) }))).status,
  ).toBe(422);
  expect(
    (await POST(request({ "x-printer-alias": "ipp://wrong" }))).status,
  ).toBe(400);
  expect(admin).not.toHaveBeenCalled();
});
it("recovers a known job after a lost response without re-upload or new job ID", async () => {
  db.jobs.maybeSingle.mockResolvedValue({
    data: {
      kind: "print",
      file: {
        id: requestId,
        file_name: "page.png",
        mime_type: "image/png",
        byte_size: png.length,
        sha256: hash(png),
      },
    },
    error: null,
  });
  expect((await POST(request())).status).toBe(200);
  expect(db.uploads.upsert).not.toHaveBeenCalled();
  expect(db.rpc).toHaveBeenCalledTimes(1);
  expect((await POST(request({ "x-file-name": "different.png" }))).status).toBe(
    409,
  );
  expect(db.rpc).toHaveBeenCalledTimes(1);
});
