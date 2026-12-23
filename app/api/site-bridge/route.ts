import { requestsNativePrint } from "@/lib/print-routing";
import {
  listRegisteredPrinters,
  getPrintStatus,
  queuePrinter,
  stagedPrint,
  queueAliasPrint,
} from "@/lib/printers";
import { ApiError } from "@/lib/api-error";
import { headers, uuid, siteOwner } from "@/lib/site-auth";
import { deliverableConflict, parseDeliverable } from "@/lib/deliverables";
import { createAdminClient } from "@/lib/supabase/admin";

export async function POST(request: Request) {
  const owner = siteOwner(request);
  if (typeof owner !== "string") return owner;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(null, { status: 400, headers });
  }
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    !("tool" in body)
  ) {
    return new Response(null, { status: 400, headers });
  }
  const invalid = () => new Response(null, { status: 400, headers });
  const args = body as Record<string, unknown>;
  const exactKeys = (keys: string[]) =>
    Object.keys(args).every((key) => keys.includes(key));
  if (
    [
      "get_printers",
      "print_document",
      "print_photo",
      "get_print_status",
    ].includes(body.tool as string)
  ) {
    try {
      if (body.tool === "print_document" && !("printer_id" in body)) {
        const parsed = stagedPrint.safeParse(args);
        if (!parsed.success) return invalid();
        const { request_id, attachment_id } = parsed.data;
        return Response.json(
          {
            data: [
              await queueAliasPrint(
                owner,
                request_id,
                attachment_id,
                parsed.data,
              ),
            ],
          },
          { headers },
        );
      }
      if (body.tool === "get_printers" && exactKeys(["tool"])) {
        const printers = await listRegisteredPrinters(owner);
        return Response.json(
          {
            data: printers.map((p) => ({
              id: p.id,
              alias: p.alias,
              model: p.device.model,
              media_keyword: p.device.media,
              dpi: p.device.dpi ?? null,
              worker_id: p.worker_id,
              supported: p.device.supported === true,
              reason: p.device.reason ?? null,
              mode: p.device.media === "na_5x7_5x7in" ? "color" : "monochrome",
              media:
                p.device.media === "na_5x7_5x7in"
                  ? "5 × 7 glossy"
                  : p.device.media === "na_letter_8.5x11in"
                    ? /^brother\s+ql-810wc?(?:\s+series)?$/i.test(
                        p.device.model,
                      )
                      ? "Not detected"
                      : "Letter"
                    : p.device.media === "roll_current_62x0mm"
                      ? "62 mm continuous roll (PDF height, 50 mm default)"
                      : p.device.media,
            })),
          },
          { headers },
        );
      }
      if (
        body.tool === "get_print_status" &&
        exactKeys(["tool", "job_id"]) &&
        typeof args.job_id === "string" &&
        uuid.test(args.job_id)
      )
        return Response.json(
          { data: [await getPrintStatus(owner, args.job_id)] },
          { headers },
        );
      if (
        (body.tool === "print_document" || body.tool === "print_photo") &&
        exactKeys(["tool", "request_id", "printer_id", "attachment_id"]) &&
        typeof args.request_id === "string" &&
        uuid.test(args.request_id) &&
        typeof args.printer_id === "string" &&
        uuid.test(args.printer_id) &&
        typeof args.attachment_id === "string" &&
        uuid.test(args.attachment_id)
      )
        return Response.json(
          {
            data: [
              await queuePrinter(owner, {
                id: args.request_id,
                kind: body.tool === "print_photo" ? "photo" : "print",
                printer: args.printer_id,
                file: args.attachment_id,
              }),
            ],
          },
          { headers },
        );
      return invalid();
    } catch (error) {
      return new Response(null, {
        status: error instanceof ApiError ? error.status : 503,
        headers,
      });
    }
  }
  if (body.tool === "submit_task") {
    const ids = args.attachment_ids === undefined ? [] : args.attachment_ids;
    if (
      !Array.isArray(ids) ||
      ids.length > 4 ||
      ids.some((id) => typeof id !== "string" || !uuid.test(id)) ||
      new Set(ids.map((id) => id.toLowerCase())).size !== ids.length ||
      !exactKeys([
        "attachment_ids",
        "tool",
        "request_id",
        "title",
        "instructions",
        "deliverable",
      ]) ||
      typeof args.request_id !== "string" ||
      !uuid.test(args.request_id) ||
      typeof args.title !== "string" ||
      !args.title.trim() ||
      args.title.trim().length > 160 ||
      typeof args.instructions !== "string" ||
      !args.instructions.trim() ||
      args.instructions.trim().length > 100000 ||
      typeof args.deliverable !== "string"
    )
      return invalid();
    if (requestsNativePrint(args.title, args.instructions))
      return Response.json(
        { error: "Use print_document for physical printing." },
        { status: 400, headers },
      );
    let deliverable;
    try {
      deliverable = parseDeliverable(args.deliverable);
    } catch {
      return invalid();
    }
    if (deliverableConflict(deliverable, args.instructions)) return invalid();
    try {
      const { data, error } = await createAdminClient().rpc(
        "submit_site_bridge_task",
        {
          ...(ids.length ? { p_files: ids } : {}),
          p_owner: owner,
          p_task_id: args.request_id,
          p_title: args.title.trim(),
          p_instructions: args.instructions.trim(),
          p_deliverable: deliverable,
        },
      );
      if (!error && data === args.request_id.toLowerCase())
        return Response.json(
          { data: [{ task_id: data, submitted: true }] },
          { headers },
        );
      if (error?.message === "Invalid attachments") return invalid();
      if (error?.message === "Request ID already used")
        return new Response(null, { status: 409, headers });
    } catch {
      // The database transaction may have committed. Retry with the same ID.
    }
    return new Response(null, { status: 503, headers });
  }
  if (body.tool === "get_task_result") {
    if (
      !exactKeys(["tool", "task_id", "offset", "source"]) ||
      typeof args.task_id !== "string" ||
      !uuid.test(args.task_id) ||
      (args.offset !== undefined &&
        (typeof args.offset !== "number" ||
          !Number.isSafeInteger(args.offset) ||
          args.offset < 0 ||
          args.offset > 200000)) ||
      (args.source !== undefined &&
        args.source !== "latest" &&
        args.source !== "accepted")
    )
      return invalid();
    try {
      const db = createAdminClient();
      const { data: task, error: taskError } = await db
        .from("tasks")
        .select("id,title,status,deliverable,accepted_run_id,accepted_result")
        .eq("id", args.task_id)
        .eq("user_id", owner)
        .is("conversation_id", null)
        .maybeSingle();
      if (taskError) return new Response(null, { status: 503, headers });
      if (!task) return new Response(null, { status: 404, headers });
      const { data: run, error: runError } = await db
        .from("runs")
        .select(
          "id,status,attempt,result_markdown,error,queued_at,started_at,finished_at,result_documents(id,display_filename,mime_type,byte_size)",
        )
        .eq("task_id", task.id)
        .eq("user_id", owner)
        .order("attempt", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (runError) return new Response(null, { status: 503, headers });
      const source = args.source === "accepted" ? "accepted" : "latest";
      const value =
        source === "accepted" ? task.accepted_result : run?.result_markdown;
      const offset = (args.offset as number | undefined) ?? 0;
      const characters = Array.from(value ?? "");
      const text = characters.slice(offset, offset + 12000).join("");
      const nextOffset =
        offset + 12000 < characters.length ? offset + 12000 : null;
      const taskInfo = {
        id: task.id,
        title: task.title,
        status: task.status,
        deliverable: task.deliverable,
        accepted_run_id: task.accepted_run_id,
      };
      const runInfo = run
        ? {
            id: run.id,
            status: run.status,
            attempt: run.attempt,
            error: run.error?.slice(0, 2000) ?? null,
            queued_at: run.queued_at,
            started_at: run.started_at,
            finished_at: run.finished_at,
            result_documents: (run.result_documents ?? [])
              .slice(0, 20)
              .map(
                (doc: {
                  id: string;
                  display_filename: string;
                  mime_type: string;
                  byte_size: number;
                }) => ({
                  id: doc.id,
                  display_filename: doc.display_filename,
                  mime_type: doc.mime_type,
                  byte_size: doc.byte_size,
                }),
              ),
          }
        : null;
      return Response.json(
        {
          data: [
            {
              task: taskInfo,
              latest_run: runInfo,
              source,
              result_text: value == null ? null : text,
              offset,
              next_offset: nextOffset,
            },
          ],
        },
        { headers },
      );
    } catch {
      return new Response(null, { status: 503, headers });
    }
  }
  if (
    !exactKeys(["tool"]) ||
    !["get_tasks", "get_actions", "get_worker_status"].includes(
      body.tool as string,
    )
  )
    return invalid();
  try {
    const db = createAdminClient();
    const query =
      body.tool === "get_tasks"
        ? db
            .from("tasks")
            .select("id,title,status,updated_at")
            .eq("user_id", owner)
            .is("conversation_id", null)
            .order("updated_at", { ascending: false })
            .limit(20)
        : body.tool === "get_actions"
          ? db
              .from("owner_actions")
              .select("id,title,status,due_at,snoozed_until")
              .eq("user_id", owner)
              .neq("status", "done")
              .order("due_at", { ascending: true, nullsFirst: false })
              .limit(20)
          : db
              .from("workers")
              .select("name,last_seen_at")
              .eq("user_id", owner)
              .is("revoked_at", null)
              .order("last_seen_at", { ascending: false, nullsFirst: false })
              .limit(20);
    const { data, error } = await query;
    if (!error) return Response.json({ data }, { headers });
  } catch {
    // Do not expose database or configuration errors.
  }
  return new Response(null, { status: 503, headers });
}
