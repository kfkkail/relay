import { randomUUID } from "node:crypto";
import { headers, uuid, siteOwner } from "@/lib/site-auth";
import {
  bucket,
  maxBytes,
  digest,
  extensions,
  validFile,
} from "@/lib/site-files";
import { createAdminClient } from "@/lib/supabase/admin";

export async function POST(request: Request) {
  const owner = siteOwner(request);
  if (typeof owner !== "string") return owner;
  const fail = (status: number) => new Response(null, { status, headers });
  const type = request.headers.get("content-type") ?? "";
  const ext = extensions.get(type);
  const task = request.headers.get("x-request-id") ?? "";
  const name = request.headers.get("x-file-name") ?? "";
  const hash = request.headers.get("x-content-sha256") ?? "";
  const size = Number(request.headers.get("content-length"));
  if (
    !ext ||
    !uuid.test(task) ||
    !name ||
    name.length > 255 ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    !request.body ||
    !/^[a-f0-9]{64}$/.test(hash)
  )
    return fail(400);
  if (size > maxBytes) return fail(413);
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    const reader = request.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > size) {
        await reader.cancel();
        return fail(413);
      }
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks);
    if (
      length !== size ||
      digest(bytes) !== hash ||
      !(await validFile(bytes, type))
    )
      return fail(422);
    const id = randomUUID();
    const stem =
      name
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.[^.]*$/, "")
        .replace(/[^A-Za-z0-9_-]/g, "_")
        .slice(0, 80) || "file";
    const metadata = {
      id,
      file_name: stem + "." + ext,
      mime_type: type,
      byte_size: size,
      sha256: hash,
    };
    const db = createAdminClient();
    // Reserve before writing so interrupted uploads are swept too.
    const table = db.from("site_uploads");
    const reserved = await table.insert({
      ...metadata,
      user_id: owner,
      request_id: task,
    });
    if (reserved.error) return fail(503);
    const uploaded = await db.storage
      .from(bucket)
      .upload(id, bytes, {
        contentType: type,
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
  } catch {
    return fail(503);
  }
}
