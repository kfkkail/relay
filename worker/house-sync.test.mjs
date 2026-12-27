import { beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { syncHouse } from "./house-sync.mjs";
import { POST } from "../app/api/worker/house/route";
import { houseAsset, currentHouse, houseEntry } from "../lib/house";
import { createRelayClient } from "./relay-client.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const files = new Map();
let owner;
vi.mock("../lib/house-assets.json", () => ({
  default: {
    viewer: "test",
    files: ["designs/open-roof-link/index.html"],
    chunkBytes: 8,
    integrity: {
      "designs/open-roof-link/index.html": createHash("sha256")
        .update("html")
        .digest("hex"),
    },
  },
}));
vi.mock("../lib/worker-auth", () => ({
  requireWorker: async () => ({
    worker: { user_id: "owner" },
    supabase: {
      auth: {
        admin: {
          getUserById: async () => ({
            data: { user: { identities: [{ provider: "github", id: owner }] } },
          }),
        },
      },
    },
  }),
}));
vi.mock("../lib/supabase/admin", () => ({
  createAdminClient: () => ({
    storage: {
      from: () => ({
        upload: async (key, value) => {
          files.set(key, new Blob([value]));
          return { error: null };
        },
        download: async (key) => ({ data: files.get(key) }),
        list: async (prefix) => ({
          data: [...files.keys()]
            .filter((key) => key.startsWith(prefix + "/"))
            .map((key) => ({ name: key.split("/")[1] })),
        }),
      }),
    },
  }),
}));
const { request } = createRelayClient({
  relayUrl: "https://relay.test",
  workerToken: "relay_test",
  fetchImpl: (url, init) => POST(new Request(url, init)),
});
const model = Buffer.from("a multi-part model");
function source(revision = "R16", bytes = model) {
  const asset = `models/House-Baseline-${revision}.glb`;
  return vi.fn(async (path) => {
    if (path === "house/current.json")
      return Buffer.from(
        JSON.stringify({ revision, asset, sha256: sha(bytes) }),
      );
    if (path === asset) return bytes;
    if (path === houseEntry) return Buffer.from("html");
    throw new Error("unexpected source");
  });
}
beforeEach(() => {
  owner = "100381";
  files.clear();
});
it("serves a complete version from storage and skips unchanged uploads", async () => {
  const read = source();
  expect(await syncHouse(request, undefined, read)).toBe(true);
  const version = await currentHouse();
  read.mockClear();
  expect(await syncHouse(request, undefined, read)).toBe(false);
  expect(read).toHaveBeenCalledTimes(1);
  const response = await houseAsset(version, "models/House-Baseline-R16.glb");
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(model);
  expect((await houseAsset(version, "../secret")).status).toBe(404);
  expect(await (await houseAsset(version, houseEntry)).text()).toBe("html");
});
it("keeps an open viewer consistent across promotions and reuses static assets", async () => {
  await syncHouse(request, undefined, source());
  const old = await currentHouse();
  const read = source("R17", Buffer.from("new"));
  await syncHouse(request, undefined, read);
  expect(read).toHaveBeenCalledTimes(2);
  expect(
    await (await houseAsset(old, "house/current.json")).json(),
  ).toMatchObject({ revision: "R16" });
  expect(
    await (await houseAsset(await currentHouse(), "house/current.json")).json(),
  ).toMatchObject({ revision: "R17" });
});
it("does not activate a partial upload", async () => {
  await syncHouse(request, undefined, source());
  const old = await currentHouse();
  const drop = (path, init) =>
    Buffer.isBuffer(init.body) ? { id: sha(init.body) } : request(path, init);
  await expect(
    syncHouse(drop, undefined, source("R17", Buffer.from("missing"))),
  ).rejects.toThrow("Incomplete");
  expect(await currentHouse()).toBe(old);
});
it("rejects corrupt models before uploading", async () => {
  const read = source();
  await expect(
    syncHouse(request, undefined, (path) =>
      path.endsWith(".glb") ? Buffer.from("wrong") : read(path),
    ),
  ).rejects.toThrow("checksum");
  expect(files.size).toBe(0);
});
it("blocks another account's worker before reading private files", async () => {
  owner = "2";
  const read = source();
  await expect(syncHouse(request, undefined, read)).rejects.toThrow(
    "unavailable",
  );
  expect(read).not.toHaveBeenCalled();
});
