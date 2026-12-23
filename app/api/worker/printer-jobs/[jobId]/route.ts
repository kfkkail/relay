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
        .object({
          download_ms: z.number().int().nonnegative().optional(),
          prepare_ms: z.number().int().nonnegative().optional(),
          authorize_ms: z.number().int().nonnegative().optional(),
          submit_ms: z.number().int().nonnegative().optional(),
          accepted_ms: z.number().int().nonnegative().optional(),
          completion_check_ms: z.number().int().nonnegative().optional(),
        })
        .strict()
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
      .select("id,kind,status,result")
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
      const acceptedFollowup =
        job.status === "accepted" &&
        body.job_id &&
        body.job_id === job.result?.job_id;
      if (acceptedFollowup && status === "accepted")
        return Response.json({ recorded: true });
      if (
        (status === "accepted" || status === "completed") &&
        (!["test", "print"].includes(job.kind) ||
          (job.status !== "submitting" && !acceptedFollowup) ||
          !body.job_id)
      )
        throw new ApiError("Invalid submission result.", 409);
      if (job.status === "submitting" && status === "failed")
        status = "uncertain";
      if (
        !["working", "submitting"].includes(job.status) &&
        !(acceptedFollowup && ["completed", "uncertain"].includes(status))
      )
        throw new ApiError("Printer job already finalized.", 409);
      result = {
        message: body.message,
        job_id: body.job_id ?? null,
        ...(body.timings ? { timings: body.timings } : {}),
      };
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
