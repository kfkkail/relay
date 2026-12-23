import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

const { db, createAdminClient } = vi.hoisted(() => {
  const db = {
    from: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    neq: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue({ data: [], error: null }),
  };
  return { db, createAdminClient: vi.fn(() => db) };
});

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient }));

const owner = "12345678-1234-1234-1234-123456789abc";
const token = "a".repeat(64);

function request(body: unknown, bearer = token) {
  return new Request("https://relay.example/api/site-bridge", {
    method: "POST",
    headers: { authorization: "Bearer " + bearer },
    body: JSON.stringify(body),
  });
}

describe("Site bridge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("RELAY_SITE_BRIDGE_OWNER_ID", owner);
    vi.stubEnv(
      "RELAY_SITE_BRIDGE_TOKEN_SHA256",
      createHash("sha256").update(token).digest("hex"),
    );
  });
  afterEach(() => vi.unstubAllEnvs());

  it("fails closed with no configuration", async () => {
    vi.stubEnv("RELAY_SITE_BRIDGE_OWNER_ID", "");
    expect((await POST(request({ tool: "get_tasks" }))).status).toBe(404);
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("rejects an invalid credential", async () => {
    expect(
      (await POST(request({ tool: "get_tasks" }, "b".repeat(64)))).status,
    ).toBe(401);
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("rejects writes and caller-supplied owner IDs", async () => {
    for (const body of [
      { tool: "create_task" },
      { tool: "get_tasks", owner: "other" },
    ]) {
      expect((await POST(request(body))).status).toBe(400);
    }
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it.each([
    ["get_tasks", "tasks"],
    ["get_actions", "owner_actions"],
    ["get_worker_status", "workers"],
  ])("scopes %s to the configured owner", async (tool, table) => {
    const response = await POST(request({ tool }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ data: [] });
    expect(db.from).toHaveBeenCalledWith(table);
    expect(db.eq).toHaveBeenCalledWith("user_id", owner);
    expect(db.limit).toHaveBeenCalledWith(20);
  });
});
