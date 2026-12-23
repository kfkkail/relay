import { after } from "next/server";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { ApiError } from "@/lib/api-error";

export const printerId = z.uuid();
const alias = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/);
const printSettings = z.strictObject({
  printer_alias: alias.optional(),
  mode: z.literal("monochrome"),
  copies: z.literal(1).optional(),
  sides: z.literal("one-sided").optional(),
  media: z
    .string()
    .regex(/^[a-z0-9._-]{1,100}$/)
    .optional(),
  dpi: z
    .union([
      z.literal(200),
      z.literal(203),
      z.literal(300),
      z.literal(360),
      z.literal(600),
    ])
    .optional(),
  line_art: z.boolean().optional(),
});

// A missing target means a standard Letter document. Never reinterpret a
// supplied alias or route specialty stock to the document default.
function documentTarget<T extends z.infer<typeof printSettings>>(
  input: T,
  ctx: z.RefinementCtx,
) {
  if (input.printer_alias !== undefined)
    return { ...input, printer_alias: input.printer_alias };
  const media = "na_letter_8.5x11in";
  if (input.media !== undefined && input.media !== media) {
    ctx.addIssue({
      code: "custom",
      message: "Specify a printer for non-Letter media.",
    });
    return z.NEVER;
  }
  return { ...input, printer_alias: "Office", media };
}

export const aliasPrint = printSettings.transform(documentTarget);
export const stagedPrint = printSettings
  .extend({
    tool: z.literal("print_document"),
    request_id: printerId,
    attachment_id: printerId,
  })
  .transform(documentTarget);

export async function queueAliasPrint(
  owner: string,
  id: string,
  file: string,
  input: z.infer<typeof aliasPrint>,
  inline = false,
  png?: { bytes: Buffer; hash: string; name: string },
) {
  const start = performance.now();
  const db = createAdminClient();
  const args = {
    p_owner: owner,
    p_id: id,
    p_file: file,
    p_alias: input.printer_alias,
    p_settings: {
      media: input.media,
      dpi: input.dpi,
      line_art: input.line_art ?? false,
    },
  };
  const { data, error } = png
    ? await db.rpc("queue_direct_png", {
        ...args,
        p_png: png.bytes.toString("base64"),
        p_sha: png.hash,
        p_name: png.name,
      })
    : await db.rpc("queue_alias_print", { ...args, p_inline: inline });
  if (png && error?.code === "PGRST202") return null;
  console.info(
    JSON.stringify({
      event: "print_queue",
      id,
      alias_queue_ms: Math.round(performance.now() - start),
      ok: !error,
    }),
  );
  const receipt = printerReceipt(id, data, error);
  // A transient disconnect can lose the first wake. Never retry the job.
  try {
    after(async () => {
      for (const delay of [850, 1400, 2500]) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        const r = await db.rpc("nudge_print_worker", {
          p_owner: owner,
          p_id: id,
        });
        if (r.data !== true) break;
      }
    });
  } catch {
    /* No request lifecycle in standalone clients. */
  }
  return receipt;
}

export const deviceSchema = z
  .object({
    uri: z
      .string()
      .max(1024)
      .regex(/^ipps?:\/\/[^\s@?#$]+$/),
    uuid: z.string().regex(/^urn:uuid:[a-f0-9-]{36}$/i),
    model: z.string().min(1).max(255),
    media: z.string().regex(/^[a-z0-9._-]{1,100}$/),
    supported: z.boolean(),
    format: z.enum(["pdf", "urf", "urf-direct", "unsupported"]),
    dpi: z
      .union([
        z.literal(200),
        z.literal(203),
        z.literal(300),
        z.literal(360),
        z.literal(600),
      ])
      .optional(),
    reason: z.string().max(300).optional(),
  })
  .strict()
  .refine(
    (d) => (d.format === "urf-direct") === (d.dpi !== undefined),
    "Direct raster resolution required",
  )
  .refine((d) => {
    if (d.media === "na_5x7_5x7in")
      return (
        !/^brother\s+ql-810wc?(?:\s+series)?$/i.test(d.model) &&
        (!d.supported || d.format === "urf-direct")
      );
    if (d.media === "na_letter_8.5x11in")
      return (
        !d.supported || !/^brother\s+ql-810wc?(?:\s+series)?$/i.test(d.model)
      );
    if (
      !/^brother\s+ql-810wc?(?:\s+series)?$/i.test(d.model) ||
      (d.supported && d.format !== "urf-direct")
    )
      return false;
    if (d.media === "roll_current_62x0mm") return true;
    const m = /_(\d+(?:\.\d{1,3})?)x(\d+(?:\.\d{1,3})?)(mm|in)$/.exec(d.media);
    if (!m || /(?:^|_)(?:min|max)(?:_|$)/.test(d.media)) return false;
    const factor = m[3] === "in" ? 25.4 : 1;
    return (
      Number(m[1]) * factor >= 10 &&
      Number(m[1]) * factor <= 63 &&
      Number(m[2]) * factor >= 10 &&
      Number(m[2]) * factor <= 300
    );
  }, "Invalid printer media");
export const printerAction = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("discover"),
      request_id: printerId,
      worker_id: printerId,
    })
    .strict(),
  z
    .object({
      action: z.literal("register"),
      discovery_id: printerId,
      candidate: z.number().int().min(0).max(31),
      alias,
    })
    .strict(),
  z
    .object({ action: z.literal("rename"), printer_id: printerId, alias })
    .strict(),
  z.object({ action: z.literal("remove"), printer_id: printerId }).strict(),
  z
    .object({
      action: z.literal("setup"),
      request_id: printerId,
      printer_id: printerId,
    })
    .strict(),
  z
    .object({
      action: z.enum(["test", "photo_test"]),
      request_id: printerId,
      printer_id: printerId,
    })
    .strict(),
]);
const selectJob =
  "id,worker_id,kind,printer_id,media:printer_snapshot->>media,status,result,created_at,started_at,finished_at";
const selectPublicPrinter = "id,worker_id,alias,device,updated_at";

function registeredPrinters(
  db: ReturnType<typeof createAdminClient>,
  owner: string,
) {
  return db
    .from("printers")
    .select(selectPublicPrinter)
    .eq("user_id", owner)
    .eq("enabled", true)
    .order("alias");
}

// The connector retries this read once. Keep it independent of job history
// and worker heartbeats, and never convert a failed query to an empty list.
export async function listRegisteredPrinters(owner: string) {
  const { data, error } = await registeredPrinters(createAdminClient(), owner);
  if (error || !data) throw new ApiError("Printer registry unavailable.", 503);
  return data;
}

export async function getPrinterDashboard(owner: string) {
  const db = createAdminClient();
  const [printers, workers, jobs] = await Promise.all([
    registeredPrinters(db, owner),
    db
      .from("workers")
      .select("id,name,last_seen_at,printer_capable_at")
      .eq("user_id", owner)
      .is("revoked_at", null)
      .order("name"),
    db
      .from("printer_jobs")
      .select(selectJob)
      .eq("user_id", owner)
      .order("created_at", { ascending: false })
      .limit(30),
  ]);
  if (printers.error || workers.error || jobs.error)
    throw new ApiError("Printer settings unavailable.", 503);
  return {
    printers: printers.data,
    workers: workers.data,
    jobs: jobs.data,
    server_time: Date.now(),
  };
}

export async function getPrintStatus(owner: string, id: string) {
  const { data, error } = await createAdminClient()
    .from("printer_jobs")
    .select(selectJob)
    .eq("id", id)
    .eq("user_id", owner)
    .maybeSingle();
  if (error) throw new ApiError("Printer status unavailable.", 503);
  if (!data) throw new ApiError("Print job not found.", 404);
  return data;
}

export async function queuePrinter(
  owner: string,
  input: {
    id: string;
    kind: "discover" | "setup" | "test" | "print" | "photo" | "photo_test";
    worker?: string;
    printer?: string;
    file?: string;
  },
) {
  const { data, error } = await createAdminClient().rpc("queue_printer_job", {
    p_owner: owner,
    p_id: input.id,
    p_worker: input.worker ?? null,
    p_kind: input.kind,
    p_printer: input.printer ?? null,
    p_file: input.file ?? null,
  });
  return printerReceipt(input.id, data, error);
}
function printerReceipt(
  id: string,
  data: unknown,
  error: { message: string } | null,
) {
  if (error?.message === "Request ID already used")
    throw new ApiError("Request ID already used.", 409);
  if (
    error?.message === "Invalid printer request" ||
    error?.message === "Invalid print attachment"
  )
    throw new ApiError(error.message, 400);
  if (error?.message === "Printer setup required")
    throw new ApiError(
      "Printer setup required. Open Settings → Printers.",
      409,
    );
  if (error || data !== id.toLowerCase())
    throw new ApiError(
      "Submission outcome unknown. Retry using the same request ID.",
      503,
    );
  return { job_id: data, submitted: true };
}

export async function updatePrinter(
  owner: string,
  input: z.infer<typeof printerAction>,
) {
  const db = createAdminClient();
  switch (input.action) {
    case "discover":
      return queuePrinter(owner, {
        id: input.request_id,
        kind: "discover",
        worker: input.worker_id,
      });
    case "setup":
    case "photo_test":
    case "test":
      return queuePrinter(owner, {
        id: input.request_id,
        kind: input.action,
        printer: input.printer_id,
      });
    case "register": {
      const { data, error } = await db.rpc("register_discovered_printer", {
        p_owner: owner,
        p_discovery: input.discovery_id,
        p_candidate: input.candidate,
        p_alias: input.alias,
      });
      if (error?.code === "23505")
        throw new ApiError("Printer alias or device already registered.", 409);
      if (error?.message === "Invalid discovery selection")
        throw new ApiError(
          "Discovery has expired or the printer identity is invalid. Discover again.",
          400,
        );
      if (error) throw new ApiError("Could not register printer.", 503);
      return { id: data };
    }
    default: {
      const values =
        input.action === "rename" ? { alias: input.alias } : { enabled: false };
      const { data, error } = await db
        .from("printers")
        .update({ ...values, updated_at: new Date().toISOString() })
        .eq("user_id", owner)
        .eq("id", input.printer_id)
        .eq("enabled", true)
        .select("id")
        .maybeSingle();
      if (error?.code === "23505")
        throw new ApiError("Printer alias already exists.", 409);
      if (error) throw new ApiError("Could not update printer.", 503);
      if (!data) throw new ApiError("Printer not found.", 404);
      return data;
    }
  }
}
