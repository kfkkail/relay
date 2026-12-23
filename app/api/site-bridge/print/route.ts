import { ApiError } from "@/lib/api-error";
import { printerAlias, queuePrinterByAlias } from "@/lib/printers";
import { headers, siteOwner, uuid } from "@/lib/site-auth";
import { bucket, digest, readSiteFile, SiteFileError } from "@/lib/site-files";
import { createAdminClient } from "@/lib/supabase/admin";

// One binary HTTP request, no base64 JSON overhead or separate attachment ID.
// Exact retries reuse the request ID as the storage key and never create a new job.
export async function POST(request: Request) {
  const owner = siteOwner(request);
  if (typeof owner !== "string") return owner;
  const fail = (status: number) => new Response(null, { status, headers });
  const id = (request.headers.get("x-request-id") ?? "").toLowerCase();
  const alias = printerAlias.safeParse(request.headers.get("x-printer-alias"));
  const mode = request.headers.get("x-print-mode") ?? "document";
  if (!uuid.test(id) || !alias.success || !["document", "photo"].includes(mode))
    return fail(400);
  const started = performance.now();
  try {
    const { bytes, metadata } = await readSiteFile(request);
    const validated = performance.now();
    if (mode === "photo" && metadata.mime_type === "application/pdf")
      return fail(400);
    const db = createAdminClient();
    const kind = mode === "photo" ? "photo" : "print";
    const { data: existing, error: existingError } = await db
      .from("printer_jobs")
      .select("file,kind,printer_snapshot")
      .eq("id", id)
      .eq("user_id", owner)
      .maybeSingle();
    if (existingError) return fail(503);
    const sameFile = (file: typeof metadata | null) =>
      file?.sha256 === metadata.sha256 &&
      file?.mime_type === metadata.mime_type &&
      file?.byte_size === metadata.byte_size &&
      file?.file_name === metadata.file_name;
    if (existing) {
      if (
        !sameFile(existing.file) ||
        existing.file.id !== id ||
        existing.kind !== "print"
      )
        return fail(409);
      // RPC checks owner, frozen alias, mode and original attachment ID.
      return Response.json(
        {
          data: [
            await queuePrinterByAlias(owner, {
              id,
              kind,
              alias: alias.data,
              file: id,
            }),
          ],
        },
        { headers },
      );
    }
    // Reserve deterministically, never overwrite bytes from another call.
    const reservation = await db
      .from("site_uploads")
      .upsert(
        { id, ...metadata, user_id: owner, request_id: id },
        { onConflict: "id", ignoreDuplicates: true },
      );
    if (reservation.error) return fail(503);
    const { data: staged, error: readError } = await db
      .from("site_uploads")
      .select(
        "file_name,mime_type,byte_size,sha256,ready,bound,deleting,expires_at",
      )
      .eq("id", id)
      .eq("user_id", owner)
      .eq("request_id", id)
      .maybeSingle();
    if (readError) return fail(503);
    if (
      !staged ||
      !sameFile(staged) ||
      staged.deleting ||
      Date.parse(staged.expires_at) <= Date.now()
    )
      return fail(409);
    if (!staged.ready) {
      const stored = await db.storage.from(bucket).upload(id, bytes, {
        contentType: metadata.mime_type,
        upsert: false,
        cacheControl: "0",
      });
      if (stored.error) {
        // An overlapping request or lost response may already have saved the same file.
        const { data: blob, error } = await db.storage
          .from(bucket)
          .download(id);
        if (
          error ||
          !blob ||
          blob.type !== metadata.mime_type ||
          blob.size !== metadata.byte_size ||
          digest(Buffer.from(await blob.arrayBuffer())) !== metadata.sha256
        )
          return fail(503);
      }
      const ready = await db
        .from("site_uploads")
        .update({ ready: true })
        .eq("id", id)
        .eq("user_id", owner)
        .eq("request_id", id)
        .eq("deleting", false)
        .select("id")
        .maybeSingle();
      if (ready.error || !ready.data) return fail(503);
    }
    const stored = performance.now();
    const job = await queuePrinterByAlias(owner, {
      id,
      kind,
      alias: alias.data,
      file: id,
    });
    console.log("Native print upload latency", {
      jobId: id,
      bytes: metadata.byte_size,
      validation_ms: Math.round(validated - started),
      storage_ms: Math.round(stored - validated),
      queue_ms: Math.round(performance.now() - stored),
    });
    return Response.json({ data: [job] }, { headers });
  } catch (error) {
    return fail(
      error instanceof SiteFileError || error instanceof ApiError
        ? error.status
        : 503,
    );
  }
}
