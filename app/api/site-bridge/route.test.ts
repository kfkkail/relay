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
    maybeSingle: vi.fn(),
    rpc: vi.fn(),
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
    db.limit.mockResolvedValue({ data: [], error: null });
    vi.stubEnv("RELAY_SITE_BRIDGE_OWNER_ID", owner);
    vi.stubEnv(
      "RELAY_SITE_BRIDGE_TOKEN_SHA256",
      createHash("sha256").update(token).digest("hex"),
    );
  });
  afterEach(() => vi.unstubAllEnvs());

  it("defaults to Office with three registrations and no local file", async () => {
    const printers = ["Labels", "Office", "Pictures"].map((alias) => ({
      alias,
      device: {
        model: "Example",
        supported: true,
        media: "na_letter_8.5x11in",
      },
    }));
    db.order.mockResolvedValueOnce({ data: printers, error: null });
    const response = await POST(request({ tool: "get_printers" }));
    expect((await response.json()).data).toMatchObject(
      printers.map(({ alias }) => ({ alias })),
    );
    expect(db.from).toHaveBeenCalledExactlyOnceWith("printers");
    expect(db.eq).toHaveBeenCalledWith("user_id", owner);
    expect(db.eq).toHaveBeenCalledWith("enabled", true);
    const request_id = crypto.randomUUID();
    db.rpc.mockResolvedValueOnce({ data: request_id });
    const job = {
      tool: "print_document",
      request_id,
      attachment_id: crypto.randomUUID(),
      mode: "monochrome",
    };
    expect((await POST(request(job))).status).toBe(200);
    expect(db.rpc).toHaveBeenCalledExactlyOnceWith(
      "queue_alias_print",
      expect.objectContaining({
        p_alias: "Office",
        p_settings: expect.objectContaining({ media: "na_letter_8.5x11in" }),
      }),
    );
  });
  it("never converts registry errors to an empty list", async () => {
    db.order.mockResolvedValueOnce({
      data: null,
      error: { message: "offline" },
    });
    expect((await POST(request({ tool: "get_printers" }))).status).toBe(503);
  });
  it("rejects invalid targets and preserves explicit aliases without fallback", async () => {
    const job = {
      tool: "print_document",
      request_id: crypto.randomUUID(),
      attachment_id: crypto.randomUUID(),
      mode: "monochrome",
    };
    for (const extra of [
      { printer_alias: "" },
      { media: "roll_current_62x0mm" },
    ])
      expect((await POST(request({ ...job, ...extra }))).status).toBe(400);
    db.rpc.mockResolvedValueOnce({
      error: { message: "Invalid printer request" },
    });
    expect(
      (await POST(request({ ...job, printer_alias: "Labels" }))).status,
    ).toBe(400);
    expect(db.rpc).toHaveBeenCalledExactlyOnceWith(
      "queue_alias_print",
      expect.objectContaining({ p_alias: "Labels" }),
    );
  });
  it("rejects print tasks before creating any work", async () => {
    const job = {
      tool: "submit_task",
      request_id: crypto.randomUUID(),
      title: "Coloring page",
      instructions: "Please print the attached PDF",
      deliverable: "investigation",
    };
    expect((await POST(request(job))).status).toBe(400);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it("routes staged alias jobs directly without task creation", async () => {
    const request_id = crypto.randomUUID(),
      attachment_id = crypto.randomUUID();
    const job = {
      tool: "print_document",
      request_id,
      attachment_id,
      printer_alias: "Office",
      mode: "monochrome",
      dpi: 300,
    };
    db.rpc.mockResolvedValueOnce({ data: request_id });
    expect(
      (await POST(request({ ...job, printer_id: crypto.randomUUID() }))).status,
    ).toBe(400);
    expect((await POST(request(job))).status).toBe(200);
    expect(db.rpc).toHaveBeenCalledExactlyOnceWith(
      "queue_alias_print",
      expect.objectContaining({
        p_owner: owner,
        p_id: request_id,
        p_alias: "Office",
        p_file: attachment_id,
        p_inline: false,
      }),
    );
  });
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

  it("rejects unsupported writes and caller-supplied owner IDs", async () => {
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

  it.each([
    ["print_document", "print"],
    ["print_photo", "photo"],
  ])(
    "queues %s by staged attachment and registered printer ID",
    async (tool, kind) => {
      const id = "12345678-1234-1234-1234-123456789abd";
      db.rpc.mockResolvedValue({ data: id, error: null });
      const body = {
        tool,
        request_id: id,
        printer_id: owner,
        attachment_id: owner,
      };
      expect(
        (await POST(request({ ...body, uri: "ipp://example.org" }))).status,
      ).toBe(400);
      expect(createAdminClient).not.toHaveBeenCalled();
      const response = await POST(request(body));
      expect(response.status).toBe(200);
      expect(db.rpc).toHaveBeenCalledWith("queue_printer_job", {
        p_owner: owner,
        p_id: id,
        p_kind: kind,
        p_printer: owner,
        p_file: owner,
        p_worker: null,
      });
      expect(await response.json()).toEqual({
        data: [{ job_id: id, submitted: true }],
      });
    },
  );
  it("submits with server-selected owner and idempotency key", async () => {
    const id = "12345678-1234-1234-1234-123456789abd";
    db.rpc.mockResolvedValue({ data: id, error: null });
    const result = await POST(
      request({
        tool: "submit_task",
        request_id: id,
        title: " Test ",
        instructions: " Reply OK ",
        deliverable: "investigation",
      }),
    );
    expect(result.status).toBe(200);
    expect(db.rpc).toHaveBeenCalledWith("submit_site_bridge_task", {
      p_owner: owner,
      p_task_id: id,
      p_title: "Test",
      p_instructions: "Reply OK",
      p_deliverable: "investigation",
    });
    expect(await result.json()).toEqual({
      data: [{ task_id: id, submitted: true }],
    });
  });
  it("passes ordered attachment IDs to the atomic submission", async () => {
    const id = "12345678-1234-1234-1234-123456789abd";
    db.rpc.mockResolvedValue({ data: id, error: null });
    const response = await POST(
      request({
        tool: "submit_task",
        request_id: id,
        title: "Task",
        instructions: "Reply OK",
        deliverable: "investigation",
        attachment_ids: [owner],
      }),
    );
    expect(response.status).toBe(200);
    expect(db.rpc).toHaveBeenCalledWith(
      "submit_site_bridge_task",
      expect.objectContaining({
        p_owner: owner,
        p_task_id: id,
        p_files: [owner],
      }),
    );
  });
  it("rejects malformed and conflicting submissions before accessing the database", async () => {
    const valid = {
      tool: "submit_task",
      request_id: owner,
      title: "Test",
      instructions: "Reply OK",
      deliverable: "investigation",
    };
    for (const body of [
      { ...valid, attachment_ids: [owner, owner.toUpperCase()] },
      { ...valid, attachment_ids: ["https://example.com/file"] },
      { ...valid, attachment_ids: null },
      { ...valid, owner: "other" },
      { ...valid, request_id: "bad" },
      { ...valid, instructions: " " },
      { ...valid, title: "a".repeat(161) },
      { ...valid, deliverable: "invalid" },
      { ...valid, instructions: "Create a pull request" },
    ]) {
      expect((await POST(request(body))).status).toBe(400);
    }
    expect(createAdminClient).not.toHaveBeenCalled();
  });
  it("does not expose another owner's task", async () => {
    db.maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    expect(
      (await POST(request({ tool: "get_task_result", task_id: owner }))).status,
    ).toBe(404);
    expect(db.eq).toHaveBeenCalledWith("user_id", owner);
    expect(db.from).not.toHaveBeenCalledWith("runs");
  });
  it("returns bounded result pages and separately scopes latest run", async () => {
    db.maybeSingle
      .mockResolvedValueOnce({
        data: {
          id: owner,
          title: "Test",
          status: "waiting",
          deliverable: "investigation",
          accepted_result: null,
          accepted_run_id: null,
        },
        error: null,
      })
      .mockResolvedValueOnce({
        data: {
          id: owner,
          status: "completed",
          attempt: 1,
          result_markdown: "a".repeat(12005),
          result_documents: [],
        },
        error: null,
      });
    db.limit.mockReturnValueOnce(db);
    const response = await POST(
      request({ tool: "get_task_result", task_id: owner }),
    );
    expect(response.status).toBe(200);
    const result = (await response.json()).data[0];
    expect(result.result_text).toHaveLength(12000);
    expect(result.next_offset).toBe(12000);
    expect(result.latest_run.status).toBe("completed");
    expect(
      db.eq.mock.calls.filter((c) => c[0] === "user_id" && c[1] === owner),
    ).toHaveLength(2);
  });
});
