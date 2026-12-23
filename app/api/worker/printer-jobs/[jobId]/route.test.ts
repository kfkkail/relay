import { beforeEach, expect, it, vi } from "vitest";
const { db } = vi.hoisted(() => {
  const db = {
    from: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn(),
  };
  return { db };
});
vi.mock("@/lib/worker-auth", () => ({
  requireWorker: async () => ({
    supabase: db,
    worker: { id: "worker", user_id: "owner" },
  }),
}));
import { POST } from "./route";
const id = "12345678-1234-4234-8234-123456789abc";
const result = (status: string, jobId = "42") =>
  POST(
    new Request("https://relay.test", {
      method: "POST",
      body: JSON.stringify({
        action: "result",
        status,
        job_id: jobId,
        message: "status",
        timings: { accepted_ms: 250 },
      }),
    }),
    { params: Promise.resolve({ jobId: id }) },
  );
beforeEach(() => vi.clearAllMocks());
it("publishes acceptance before completion and only permits a matching follow-up receipt", async () => {
  db.maybeSingle
    .mockResolvedValueOnce({
      data: { id, kind: "print", status: "submitting" },
      error: null,
    })
    .mockResolvedValueOnce({ data: { id }, error: null });
  expect((await result("accepted")).status).toBe(200);
  expect(db.update).toHaveBeenCalledWith(
    expect.objectContaining({
      status: "accepted",
      result: {
        message: "status",
        job_id: "42",
        timings: { accepted_ms: 250 },
      },
    }),
  );
  expect(db.eq).toHaveBeenCalledWith("user_id", "owner");
  expect(db.eq).toHaveBeenCalledWith("worker_id", "worker");
  db.maybeSingle.mockResolvedValueOnce({
    data: { id, kind: "print", status: "accepted", result: { job_id: "42" } },
    error: null,
  });
  expect((await result("completed", "43")).status).toBe(409);
  db.maybeSingle
    .mockResolvedValueOnce({
      data: { id, kind: "print", status: "accepted", result: { job_id: "42" } },
      error: null,
    })
    .mockResolvedValueOnce({ data: { id }, error: null });
  expect((await result("completed")).status).toBe(200);
  expect(db.update).toHaveBeenLastCalledWith(
    expect.objectContaining({ status: "completed" }),
  );
});
