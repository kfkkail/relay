import { requireWorker } from "@/lib/worker-auth";
import { bucket, digest } from "@/lib/site-files";
import { headers, uuid } from "@/lib/site-auth";
import { ApiError } from "@/lib/api-error";
export async function GET(
  request: Request,
  { params }: { params: Promise<{ jobId: string }> },
) {
  const fail = (status: number) => new Response(null, { status, headers });
  try {
    const { supabase: db, worker } = await requireWorker(request);
    const { jobId } = await params;
    if (!uuid.test(jobId)) return fail(404);
    const { data: job } = await db
      .from("printer_jobs")
      .select("file")
      .eq("id", jobId)
      .eq("worker_id", worker.id)
      .eq("user_id", worker.user_id)
      .eq("kind", "print")
      .eq("status", "working")
      .maybeSingle();
    if (!job?.file?.id) return fail(404);
    const { data: file } = await db
      .from("site_uploads")
      .select("mime_type,byte_size,sha256")
      .eq("id", job.file.id)
      .eq("user_id", worker.user_id)
      .eq("request_id", jobId)
      .eq("bound", true)
      .eq("deleting", false)
      .gt("expires_at", new Date().toISOString())
      .maybeSingle();
    if (
      !file ||
      file.sha256 !== job.file.sha256 ||
      file.byte_size !== job.file.byte_size ||
      file.mime_type !== job.file.mime_type
    )
      return fail(410);
    // Legacy workers claim without inline bytes. Only serve a handoff for
    // the authenticated working job and its verified, unexpired upload.
    let blob: Blob | null = null;
    if (file.mime_type === "image/png" && file.byte_size <= 65536) {
      const { data: row, error } = await db
        .from("print_handoffs")
        .select("payload")
        .eq("job_id", jobId)
        .eq("upload_id", job.file.id)
        .gt("expires_at", new Date().toISOString())
        .maybeSingle();
      if (error) return fail(503);
      if (row) {
        if (typeof row.payload !== "string" || !row.payload.startsWith("\\x"))
          return fail(422);
        blob = new Blob(
          [new Uint8Array(Buffer.from(row.payload.slice(2), "hex"))],
          { type: file.mime_type },
        );
      }
    }
    if (!blob) {
      const { data, error } = await db.storage
        .from(bucket)
        .download(job.file.id);
      if (error || !data) return fail(503);
      blob = data;
    }
    if (
      blob.type !== file.mime_type ||
      blob.size !== file.byte_size ||
      digest(Buffer.from(await blob.arrayBuffer())) !== file.sha256
    )
      return fail(422);
    return new Response(blob, {
      headers: {
        ...headers,
        "Content-Type": file.mime_type,
        "Content-Length": String(file.byte_size),
        "Content-Disposition": "attachment",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return fail(error instanceof ApiError ? error.status : 503);
  }
}
