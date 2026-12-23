import { compactPrintPng } from "@/lib/print-transfer";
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

import { aliasPrint, queueAliasPrint } from "@/lib/printers";
import { ApiError } from "@/lib/api-error";
export async function receiveFile(request: Request, print: boolean) {
  const start = performance.now();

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
  let options;
  if (print) {
    try {
      options = aliasPrint.parse(
        JSON.parse(request.headers.get("x-print-settings") ?? ""),
      );
    } catch {
      return fail(400);
    }
  }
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
    const received = performance.now();
    if (
      length !== size ||
      digest(bytes) !== hash ||
      !(await validFile(bytes, type))
    )
      return fail(422);
    const printable =
      options && type === "image/png" && options.media === "na_letter_8.5x11in"
        ? await compactPrintPng(bytes, hash, options.line_art)
        : bytes;
    const validated = performance.now();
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
      byte_size: printable.length,
      sha256: printable === bytes ? hash : digest(printable),
    };
    if (
      options &&
      type === "image/png" &&
      printable.length <= 65536 &&
      options.media === "na_letter_8.5x11in"
    ) {
      const receipt = await queueAliasPrint(owner, task, id, options, true, {
        bytes: printable,
        hash: metadata.sha256,
        name: metadata.file_name,
      });
      if (receipt)
        return Response.json(
          {
            data: [
              {
                ...receipt,
                transfer: "direct_png",
                validation_ms: Math.round(validated - received),
                server_ms: Math.round(performance.now() - start),
              },
            ],
          },
          { headers, status: 202 },
        );
    }
    const db = createAdminClient();
    // Reserve before writing so interrupted uploads are swept too.
    const table = db.from("site_uploads");
    const reserved = await table.insert({
      ...metadata,
      user_id: owner,
      request_id: task,
    });
    if (reserved.error) return fail(503);
    const uploaded = await db.storage.from(bucket).upload(id, printable, {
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
    const stored = performance.now();
    console.info(
      JSON.stringify({
        event: "site_file",
        id: task,
        bytes: size,
        stored_bytes: printable.length,
        upload_ms: Math.round(received - start),
        validation_ms: Math.round(validated - received),
        storage_ms: Math.round(stored - validated),
      }),
    );
    if (options)
      return Response.json(
        { data: [await queueAliasPrint(owner, task, id, options, true)] },
        { headers, status: 202 },
      );
    return Response.json(
      { data: [{ ...metadata, expires_at: ready.data.expires_at }] },
      { headers, status: 201 },
    );
  } catch (error) {
    return fail(error instanceof ApiError ? error.status : 503);
  }
}
