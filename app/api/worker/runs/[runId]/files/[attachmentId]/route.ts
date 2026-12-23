import { requireWorker } from "@/lib/worker-auth";
import { ApiError } from "@/lib/api-error";
import { bucket, digest } from "@/lib/site-files";
import { headers, uuid } from "@/lib/site-auth";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ runId: string; attachmentId: string }> },
) {
  const fail = (status: number) => new Response(null, { status, headers });
  try {
    const { supabase: db, worker } = await requireWorker(request);
    const { runId, attachmentId } = await params;
    if (!uuid.test(runId) || !uuid.test(attachmentId)) return fail(404);
    const { data: run } = await db
      .from("runs")
      .select("task_id")
      .eq("id", runId)
      .eq("user_id", worker.user_id)
      .eq("worker_id", worker.id)
      .eq("status", "working")
      .maybeSingle();
    if (!run) return fail(404);
    const { data: manifest } = await db
      .from("site_manifests")
      .select("ids")
      .eq("task_id", run.task_id)
      .eq("user_id", worker.user_id)
      .maybeSingle();
    if (!manifest?.ids.includes(attachmentId)) return fail(404);
    const { data: file } = await db
      .from("site_uploads")
      .select("mime_type,byte_size,sha256")
      .eq("id", attachmentId)
      .eq("user_id", worker.user_id)
      .eq("request_id", run.task_id)
      .eq("bound", true)
      .eq("deleting", false)
      .gt("expires_at", new Date().toISOString())
      .maybeSingle();
    if (!file) return fail(410);
    const { data: blob, error } = await db.storage
      .from(bucket)
      .download(attachmentId);
    if (error || !blob) return fail(503);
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
