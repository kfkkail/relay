import { readProgress } from "@/lib/chat-progress";
import { NextResponse } from "next/server";
import { ApiError, apiErrorResponse } from "@/lib/http";
import { requireWorker } from "@/lib/worker-auth";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  try {
    const { runId } = await params;
    const { supabase, worker } = await requireWorker(request);
    // A zero-byte POST can arrive as a non-null ReadableStream.
    const raw = await request.text();
    let progress;
    try {
      if (raw) progress = readProgress(JSON.parse(raw)?.progress);
    } catch {
      throw new ApiError("Invalid progress.");
    }
    if (raw && !progress) throw new ApiError("Invalid progress.");
    const { data: run, error } = await supabase
      .from("runs")
      .update({
        ...(progress ? { chat_progress: progress } : {}),
        agent_heartbeat_at: new Date().toISOString(),
      })
      .eq("id", runId)
      .eq("worker_id", worker.id)
      .eq("job_kind", "agent")
      .eq("status", "working")
      .select("id")
      .maybeSingle();
    if (error || !run)
      throw new ApiError("Active agent run not found for this worker.", 404);
    return NextResponse.json({ heartbeat: true });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
