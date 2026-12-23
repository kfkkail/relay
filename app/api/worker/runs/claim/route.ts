import { NextResponse } from "next/server";
import { apiErrorResponse } from "@/lib/http";
import { requireWorker } from "@/lib/worker-auth";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const { supabase, worker } = await requireWorker(request);
    const body = await request.json().catch(() => ({}));
    if (
      Array.isArray(body.capabilities) &&
      body.capabilities.includes("native_printers")
    ) {
      const handoff = body.capabilities.includes("print_handoff_v1");
      const args = { p_worker: worker.id };
      let result = await supabase.rpc(
        handoff ? "claim_print_handoff" : "claim_printer_job",
        args,
      );
      if (handoff && result.error?.code === "PGRST202")
        result = await supabase.rpc("claim_printer_job", args);
      const { data: printerJob, error: printerError } = result;
      if (printerError) throw printerError;
      if (printerJob)
        return NextResponse.json(
          {
            run: { id: printerJob.id, attempt: 1, job_kind: "native_printer" },
            printerJob,
          },
          { headers: { "Cache-Control": "no-store" } },
        );
    }
    // A saturated agent scheduler may request only the lightweight print slot.
    // Never return a model/vehicle job for that extra slot.
    if (body.native_only === true)
      return new NextResponse(null, { status: 204 });
    if (
      Array.isArray(body.capabilities) &&
      body.capabilities.includes("vehicle_search")
    ) {
      const { data: vehicleJob, error: vehicleError } = await supabase.rpc(
        "claim_vehicle_run",
        {
          p_worker_id: worker.id,
          p_enrichment: body.capabilities.includes("vehicle_enrichment"),
        },
      );
      if (vehicleError) throw vehicleError;
      if (vehicleJob)
        return NextResponse.json(vehicleJob, {
          headers: { "Cache-Control": "no-store" },
        });
    }
    const { data, error } = await supabase.rpc("claim_agent_run", {
      p_site_files:
        Array.isArray(body?.capabilities) &&
        body.capabilities.includes("site_files"),
      p_worker_id: worker.id,
      p_include_chat: body?.chat === true,
    });
    if (error) throw error;
    const claimed = data?.[0];
    if (!claimed) return new NextResponse(null, { status: 204 });

    return NextResponse.json(
      {
        run: {
          id: claimed.run_id,
          attempt: claimed.attempt,
          feedback: claimed.feedback,
        },
        task: {
          id: claimed.task_id,
          conversation: Boolean(claimed.conversation_id),
          title: claimed.title,
          instructions: claimed.instructions,
          deliverable: claimed.deliverable,
        },
        attachments: claimed.attachments ?? [],
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return apiErrorResponse(error);
  }
}
