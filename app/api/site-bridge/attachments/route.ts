import { randomUUID } from "node:crypto";
import { headers, uuid, siteOwner } from "@/lib/site-auth";
import { bucket, readSiteFile, SiteFileError } from "@/lib/site-files";
import { createAdminClient } from "@/lib/supabase/admin";

export async function POST(request: Request) {
  const owner = siteOwner(request);
  if (typeof owner !== "string") return owner;
  const fail = (status: number) => new Response(null, { status, headers });
  const task = request.headers.get("x-request-id") ?? "";
  if (!uuid.test(task)) return fail(400);
  try {
    const { bytes, metadata: fields } = await readSiteFile(request);
    const id = randomUUID();
    const metadata = { id, ...fields };
    const db = createAdminClient();
    // Reserve before writing so interrupted uploads are swept too.
    const table = db.from("site_uploads");
    const reserved = await table.insert({
      ...metadata,
      user_id: owner,
      request_id: task,
    });
    if (reserved.error) return fail(503);
    const uploaded = await db.storage.from(bucket).upload(id, bytes, {
      contentType: metadata.mime_type,
      upsert: false,
      cacheControl: "0",
    });
    if (uploaded.error) return fail(503);
    const ready = await db
      .from("site_uploads")
      .update({ ready: true })
      .eq("id", id)
      .eq("user_id", owner)
      .select("expires_at")
      .single();
    if (ready.error || !ready.data) return fail(503);
    return Response.json(
      { data: [{ ...metadata, expires_at: ready.data.expires_at }] },
      { headers, status: 201 },
    );
  } catch (error) {
    return fail(error instanceof SiteFileError ? error.status : 503);
  }
}
