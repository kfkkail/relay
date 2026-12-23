import { z } from "zod";
import { apiErrorResponse, ApiError } from "@/lib/http";
import { requireWorker } from "@/lib/worker-auth";
import { deviceSchema, printerId } from "@/lib/printers";
const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("begin") }).strict(),
  z
    .object({
      action: z.literal("discovered"),
      devices: z.array(deviceSchema).max(32),
    })
    .strict(),
  z
    .object({
      action: z.literal("setup"),
      device: deviceSchema,
      message: z.string().max(500),
    })
    .strict(),
  z
    .object({
      action: z.literal("result"),
      status: z.enum(["accepted", "completed", "failed", "uncertain"]),
      message: z.string().max(500),
      timings: z
        .partialRecord(
          z.enum([
            "download_ms",
            "begin_ms",
            "conversion_ms",
            "capabilities_ms",
            "pdf_validation_ms",
            "render_ms",
            "validate_job_ms",
            "recheck_ms",
            "submit_ms",
            "worker_to_accept_ms",
            "history_ms",
            "worker_to_history_ms",
          ]),
          z.number().int().nonnegative().max(3600000),
        )
        .optional(),
      job_id: z
        .string()
        .regex(/^[1-9][0-9]{0,15}$/)
        .optional(),
    })
    .strict(),
]);
export async function POST(
  request: Request,
  { params }: { params: Promise<{ jobId: string }> },
) {
  try {
    const { supabase: db, worker } = await requireWorker(request);
    const { jobId } = await params;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!printerId.safeParse(jobId).success || !parsed.success)
      throw new ApiError("Invalid printer result.", 400);
    const body = parsed.data;
    if (body.action === "begin") {
      const { data, error } = await db.rpc("begin_printer_submission", {
        p_worker: worker.id,
        p_job: jobId,
      });
      if (error) throw new ApiError("Cannot authorize submission.", 503);
      if (data !== true)
        throw new ApiError("Printer job is no longer available.", 409);
      return Response.json({ authorized: true });
    }
    if (body.action === "setup") {
      const { data, error } = await db.rpc("finish_printer_setup", {
        p_worker: worker.id,
        p_job: jobId,
        p_device: body.device,
        p_message: body.message,
      });
      if (error) throw new ApiError("Could not save printer setup.", 503);
      if (data !== true)
        throw new ApiError("Printer setup no longer available.", 409);
      return Response.json({ recorded: true });
    }
    const { data: job, error: readError } = await db
      .from("printer_jobs")
      .select("id,kind,status,result,created_at,started_at")
      .eq("id", jobId)
      .eq("worker_id", worker.id)
      .eq("user_id", worker.user_id)
      .maybeSingle();
    if (readError) throw new ApiError("Printer job unavailable.", 503);
    if (!job) throw new ApiError("Printer job not found.", 404);
    let status: string, result: object;
    if (body.action === "discovered") {
      if (job.kind !== "discover" || job.status !== "working")
        throw new ApiError("Invalid discovery state.", 409);
      status = "completed";
      result = { devices: body.devices };
    } else {
      status = body.status;
      const history =
        job.status === "accepted" &&
        body.job_id &&
        job.result?.job_id === body.job_id &&
        (status === "completed" || status === "uncertain");

      if (
        (status === "accepted" || status === "completed") &&
        (!["test", "print"].includes(job.kind) ||
          (!history && job.status !== "submitting") ||
          !body.job_id)
      )
        throw new ApiError("Invalid submission result.", 409);
      if (job.status === "submitting" && status === "failed")
        status = "uncertain";
      if (!history && !["working", "submitting"].includes(job.status))
        throw new ApiError("Printer job already finalized.", 409);
      const timings = {
        ...body.timings,
        queue_ms: Date.parse(job.started_at) - Date.parse(job.created_at),
      };
      result = {
        message: body.message,
        job_id: body.job_id ?? null,
        timings,
        accepted_at: history
          ? job.result.accepted_at
          : status === "accepted"
            ? new Date().toISOString()
            : null,
      };
      console.info(
        JSON.stringify({
          event: "printer_result",
          id: job.id,
          status,
          ...timings,
        }),
      );
    }
    const { data, error } = await db
      .from("printer_jobs")
      .update({ status, result, finished_at: new Date().toISOString() })
      .eq("id", job.id)
      .eq("worker_id", worker.id)
      .eq("user_id", worker.user_id)
      .eq("status", job.status)
      .select("id")
      .maybeSingle();
    if (error) throw new ApiError("Could not record printer result.", 503);
    if (!data) throw new ApiError("Printer job already finalized.", 409);
    return Response.json({ recorded: true });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
