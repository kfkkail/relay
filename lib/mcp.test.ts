import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { generateKeyPair, SignJWT } from "jose";
import { GET } from "../app/.well-known/oauth-protected-resource/api/mcp/route";
import { POST } from "../app/api/mcp/route";
import { createAdminClient } from "./supabase/admin";

const pair = await generateKeyPair("ES256");
vi.mock("jose", async (importOriginal) => ({
  ...(await importOriginal<typeof import("jose")>()),
  createRemoteJWKSet: () => async () => pair.publicKey,
}));
vi.mock("./supabase/admin", () => ({ createAdminClient: vi.fn() }));
const origin = "https://relay.example";
const resource = origin + "/api/mcp";
const issuer = "https://auth.example";
const owner = "a169c593-04be-4d2f-81ca-390658212770";
const query = {
  from: vi.fn().mockReturnThis(),
  select: vi.fn().mockReturnThis(),
  eq: vi.fn().mockReturnThis(),
  is: vi.fn().mockReturnThis(),
  neq: vi.fn().mockReturnThis(),
  order: vi.fn().mockReturnThis(),
  limit: vi.fn().mockResolvedValue({ data: [], error: null }),
};
beforeEach(() => {
  vi.stubEnv("RELAY_MCP_ORIGIN", origin);
  vi.stubEnv("RELAY_MCP_ISSUER", issuer);
  vi.stubEnv("RELAY_MCP_JWKS_URL", issuer + "/keys");
  vi.stubEnv("RELAY_MCP_OWNER_ID", owner);
  vi.stubEnv("RELAY_MCP_SUBJECT", "alice");
  vi.mocked(createAdminClient).mockReturnValue(
    query as unknown as ReturnType<typeof createAdminClient>,
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
function token(overrides = {}, signingKey = pair.privateKey) {
  return new SignJWT({
    iss: issuer,
    sub: "alice",
    aud: resource,
    scope: "relay.read",
    exp: Math.floor(Date.now() / 1000) + 60,
    ...overrides,
  })
    .setProtectedHeader({ alg: "ES256" })
    .sign(signingKey);
}
function post(
  jwt = "",
  method = "tools/list",
  params = {},
  requestOrigin?: string,
) {
  return POST(
    new Request(resource, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(jwt ? { authorization: "Bearer " + jwt } : {}),
        ...(requestOrigin ? { origin: requestOrigin } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
}
it("discloses only discovery metadata and fails closed without configuration", async () => {
  expect(await GET().json()).toEqual({
    resource,
    authorization_servers: [issuer],
    scopes_supported: ["relay.read"],
    bearer_methods_supported: ["header"],
  });
  const response = await post();
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toBe(
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp", scope="relay.read"`,
  );
  expect(response.headers.get("cache-control")).toBe("no-store");
  vi.stubEnv("RELAY_MCP_OWNER_ID", "");
  expect(GET().status).toBe(404);
  expect((await post()).status).toBe(404);
});
it("requires the intended issuer, owner, audience, expiry and signature", async () => {
  for (const claims of [
    { iss: "other" },
    { aud: "other" },
    { sub: "bob" },
    { exp: 1 },
    { exp: undefined },
  ]) {
    const response = await post(await token(claims));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      'error="invalid_token"',
    );
  }
  const otherPair = await generateKeyPair("ES256");
  const forged = await post(await token({}, otherPair.privateKey));
  expect(forged.status).toBe(401);
  expect(forged.headers.get("www-authenticate")).toContain(
    'error="invalid_token"',
  );
  expect(createAdminClient).not.toHaveBeenCalled();
});
it("returns insufficient_scope for a valid token lacking relay.read", async () => {
  for (const claims of [
    { scope: "relay.readmore" },
    { scope: undefined },
    { scope: ["relay.read"] },
  ]) {
    const response = await post(await token(claims), "tools/call", {
      name: "get_tasks",
      arguments: {},
    });
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp", scope="relay.read", error="insufficient_scope"`,
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  expect(createAdminClient).not.toHaveBeenCalled();
});
it("rejects an untrusted Origin before reading data", async () => {
  const jwt = await token();
  expect(
    (
      await post(
        jwt,
        "tools/call",
        { name: "get_tasks", arguments: {} },
        "https://untrusted.example",
      )
    ).status,
  ).toBe(403);
  expect(createAdminClient).not.toHaveBeenCalled();
});
it("initializes MCP and accepts ChatGPT's origin with a valid read token", async () => {
  const jwt = await token({ scope: "openid relay.read" });
  const response = await post(
    jwt,
    "initialize",
    {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    },
    "https://chatgpt.com",
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect((await response.json()).result).toMatchObject({
    serverInfo: { name: "relay", version: "1.0.0" },
    capabilities: { tools: expect.any(Object) },
  });
  expect(createAdminClient).not.toHaveBeenCalled();
});
it("advertises only reads and rejects writes and owner overrides", async () => {
  const jwt = await token();
  const { result } = await (await post(jwt)).json();
  expect(result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
    "get_actions",
    "get_tasks",
    "get_worker_status",
  ]);
  for (const tool of result.tools)
    expect(tool.annotations.readOnlyHint).toBe(true);
  for (const params of [
    { name: "create_task" },
    { name: "get_tasks", arguments: { owner: "bob" } },
  ]) {
    const body = await (await post(jwt, "tools/call", params)).json();
    expect(body.error || body.result?.isError).toBeTruthy();
  }
  expect(createAdminClient).not.toHaveBeenCalled();
});
it.each([
  ["get_tasks", "tasks", "id,title,status,updated_at", "conversation_id"],
  [
    "get_actions",
    "owner_actions",
    "id,title,status,due_at,snoozed_until",
    "status",
  ],
  ["get_worker_status", "workers", "name,last_seen_at", "revoked_at"],
])("bounds and scopes %s", async (name, table, fields, column) => {
  const response = await post(await token(), "tools/call", {
    name,
    arguments: {},
  });
  expect((await response.json()).result.content[0].text).toBe("[]");
  expect(query.from).toHaveBeenCalledWith(table);
  expect(query.select).toHaveBeenCalledWith(fields);
  expect(query.eq).toHaveBeenCalledWith("user_id", owner);
  if (column === "status")
    expect(query.neq).toHaveBeenCalledWith(column, "done");
  else expect(query.is).toHaveBeenCalledWith(column, null);
  expect(query.limit).toHaveBeenCalledWith(20);
});
