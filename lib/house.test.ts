import { afterEach, expect, it, vi } from "vitest";
import { canViewHouse, houseAsset, houseEntry } from "./house";
import type { User } from "@supabase/supabase-js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
it("requires the owner's verified GitHub identity", () => {
  const account = (provider: string, id: string) =>
    ({ identities: [{ provider, id }] }) as User;
  expect(canViewHouse(null)).toBe(false);
  expect(canViewHouse(account("google", "100381"))).toBe(false);
  expect(canViewHouse(account("github", "1"))).toBe(false);
  expect(canViewHouse(account("github", "100381"))).toBe(true);
});
function setup() {
  vi.stubEnv("RELAY_HOUSE_REPOSITORY", "example/private");
  vi.stubEnv("RELAY_HOUSE_TOKEN", "test-secret");
  const remote = vi.fn();
  vi.stubGlobal("fetch", remote);
  return remote;
}
it("rejects other repository files and missing credentials before fetching", async () => {
  const remote = setup();
  for (const path of ["../README.md", "house/../.env", "models/other.glb"])
    expect((await houseAsset(path)).status).toBe(404);
  vi.stubEnv("RELAY_HOUSE_TOKEN", "");
  expect((await houseAsset(houseEntry)).status).toBe(404);
  expect(remote).not.toHaveBeenCalled();
});
it("streams private models unchanged without forwarding upstream headers", async () => {
  const remote = setup();
  const bytes = new Uint8Array([0, 255, 1, 2]);
  remote.mockResolvedValue(
    new Response(bytes, { headers: { "X-Private": "internal" } }),
  );
  const result = await houseAsset("models/House-Baseline-R16.glb");
  expect(new Uint8Array(await result.arrayBuffer())).toEqual(bytes);
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(result.headers.get("content-type")).toBe("model/gltf-binary");
  expect(result.headers.has("X-Private")).toBe(false);
  expect(remote.mock.calls[0][0]).toMatch(/glb\?ref=[a-f0-9]{40}$/);
});
it("does not relay upstream error details", async () => {
  setup().mockResolvedValue(new Response("private error", { status: 403 }));
  const response = await houseAsset(houseEntry);
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("private error");
});
