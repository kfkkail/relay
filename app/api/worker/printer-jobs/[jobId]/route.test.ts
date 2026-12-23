import { it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { POST } from "./route";
import { requireWorker } from "@/lib/worker-auth";
vi.mock("@/lib/worker-auth", () => ({ requireWorker: vi.fn() }));

it("persists acceptance immediately and matches the printer receipt on history updates", async () => {
  const jobId = randomUUID();
  const job = {
    id: jobId,
    kind: "print",
    status: "submitting",
    created_at: "2026-01-01T00:00:00Z",
    started_at: "2026-01-01T00:00:01Z",
    result: null,
  };
  const db = {
    from: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: async () => ({ data: job }),
    update: vi.fn().mockReturnThis(),
  };
  db.update.mockImplementation((values) => {
    Object.assign(job, values);
    return db;
  });
  vi.mocked(requireWorker).mockResolvedValue({
    worker: { id: randomUUID(), user_id: randomUUID() },
    supabase: db,
  } as unknown as Awaited<ReturnType<typeof requireWorker>>);
  const report = (status: string, job_id = "17") =>
    POST(
      new Request("https://example.test", {
        method: "POST",
        body: JSON.stringify({
          action: "result",
          message: "fixture",
          status,
          job_id,
          timings: { submit_ms: 23 },
        }),
      }),
      { params: Promise.resolve({ jobId }) },
    );
  expect((await report("accepted")).status).toBe(200);
  expect(job.result).toMatchObject({
    accepted_at: expect.any(String),
    timings: { queue_ms: 1000, submit_ms: 23 },
  });
  expect((await report("completed", "18")).status).toBe(409);
  expect((await report("completed")).status).toBe(200);
  expect((await report("accepted")).status).toBe(409);
});
