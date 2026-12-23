import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/worker-auth", () => ({
  requireWorker: async () => ({
    supabase: { rpc: mocks.rpc },
    worker: { id: "worker" },
  }),
}));
import { POST } from "../app/api/worker/runs/claim/route";
beforeEach(() => {
  vi.clearAllMocks();
  mocks.rpc.mockResolvedValue({ data: [], error: null });
});
it("does not send conversation work to legacy workers", async () => {
  const response = await POST(
    new Request("https://relay.example/api/worker/runs/claim", {
      method: "POST",
    }),
  );
  expect(response.status).toBe(204);
  expect(mocks.rpc).toHaveBeenCalledWith("claim_agent_run", {
    p_site_files: false,
    p_worker_id: "worker",
    p_include_chat: false,
  });
});
it("selects conversational policy from server metadata for capable workers", async () => {
  mocks.rpc.mockResolvedValue({
    data: [
      {
        run_id: "run",
        task_id: "task",
        conversation_id: "conversation",
        deliverable: "investigation",
      },
    ],
    error: null,
  });
  const response = await POST(
    new Request("https://relay.example/api/worker/runs/claim", {
      method: "POST",
      body: JSON.stringify({ chat: true, capabilities: ["site_files"] }),
    }),
  );
  expect(mocks.rpc).toHaveBeenCalledWith("claim_agent_run", {
    p_site_files: true,
    p_worker_id: "worker",
    p_include_chat: true,
  });
  expect((await response.json()).task.conversation).toBe(true);
});

it("prioritizes the vehicle handler when worker advertises vehicle support", async () => {
  mocks.rpc.mockResolvedValueOnce({
    data: { run: { id: "vehicle-run", job_kind: "vehicle_search" } },
    error: null,
  });
  const response = await POST(
    new Request("https://relay.example/api/worker/runs/claim", {
      method: "POST",
      body: JSON.stringify({
        capabilities: ["vehicle_search", "vehicle_enrichment"],
        chat: true,
      }),
    }),
  );
  expect(response.status).toBe(200);
  expect(mocks.rpc).toHaveBeenCalledTimes(1);
  expect(mocks.rpc).toHaveBeenCalledWith("claim_vehicle_run", {
    p_worker_id: "worker",
    p_enrichment: true,
  });
  expect((await response.json()).run.job_kind).toBe("vehicle_search");
});
it("falls back to chat-capable agent claim when no vehicle job is queued", async () => {
  mocks.rpc
    .mockResolvedValueOnce({ data: null, error: null })
    .mockResolvedValueOnce({ data: [], error: null });
  const response = await POST(
    new Request("https://relay.example/api/worker/runs/claim", {
      method: "POST",
      body: JSON.stringify({ capabilities: ["vehicle_search"], chat: true }),
    }),
  );
  expect(response.status).toBe(204);
  expect(mocks.rpc).toHaveBeenNthCalledWith(1, "claim_vehicle_run", {
    p_worker_id: "worker",
    p_enrichment: false,
  });
  expect(mocks.rpc).toHaveBeenNthCalledWith(2, "claim_agent_run", {
    p_site_files: false,
    p_worker_id: "worker",
    p_include_chat: true,
  });
});

it("returns native print jobs without an agent task to capable workers only", async () => {
  mocks.rpc.mockResolvedValueOnce({
    data: { id: "printer-job", kind: "print" },
    error: null,
  });
  const response = await POST(
    new Request("https://relay.example/api/worker/runs/claim", {
      method: "POST",
      body: JSON.stringify({ capabilities: ["native_printers"] }),
    }),
  );
  expect(response.status).toBe(200);
  expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("claim_printer_job", {
    p_worker: "worker",
  });
  expect(await response.json()).toEqual({
    run: { id: "printer-job", attempt: 1, job_kind: "native_printer" },
    printerJob: { id: "printer-job", kind: "print" },
  });
});

it("never claims an agent run for a dedicated priority print slot", async () => {
  mocks.rpc.mockResolvedValueOnce({ data: null, error: null });
  const response = await POST(
    new Request("https://relay.example/api/worker/runs/claim", {
      method: "POST",
      body: JSON.stringify({
        capabilities: ["native_printers"],
        native_only: true,
      }),
    }),
  );
  expect(response.status).toBe(204);
  expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("claim_printer_job", {
    p_worker: "worker",
  });
});

it("negotiates a one-time PNG handoff and never retries an ambiguous claim", async () => {
  const post = () =>
    POST(
      new Request("https://relay.example/api/worker/runs/claim", {
        method: "POST",
        body: JSON.stringify({
          capabilities: ["native_printers", "print_handoff_v1"],
          native_only: true,
        }),
      }),
    );
  mocks.rpc.mockResolvedValueOnce({
    data: { id: "job", kind: "print", inline_png: "YQ==" },
    error: null,
  });
  const r = await post();
  expect((await r.json()).printerJob.inline_png).toBe("YQ==");
  expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("claim_print_handoff", {
    p_worker: "worker",
  });
  mocks.rpc
    .mockResolvedValueOnce({ error: { code: "PGRST202" } })
    .mockResolvedValueOnce({ data: null, error: null });
  expect((await post()).status).toBe(204);
  expect(mocks.rpc).toHaveBeenLastCalledWith("claim_printer_job", {
    p_worker: "worker",
  });
  mocks.rpc.mockResolvedValueOnce({ error: new Error("timeout") });
  expect((await post()).status).toBeGreaterThanOrEqual(400);
  expect(mocks.rpc).toHaveBeenCalledTimes(4);
});
