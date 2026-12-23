import { NextResponse } from "next/server";
import { ApiError, apiErrorResponse, requireUser } from "@/lib/http";

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ taskId: string }> },
) {
  try {
    const { taskId } = await params;
    const { supabase } = await requireUser();
    const { data, error } = await supabase.rpc("dismiss_task", {
      p_task_id: taskId,
    });
    if (error) throw error;
    if (data === "missing") throw new ApiError("Task not found.", 404);
    if (data !== "dismissed") {
      throw new ApiError(
        "Task changed or already started. Refresh and try again.",
        409,
      );
    }
    return NextResponse.json({ dismissed: true });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
