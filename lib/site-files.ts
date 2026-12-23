import { createHash } from "node:crypto";
import { normalizeImage } from "@/lib/attachments";
import type { AttachmentMimeType } from "@/lib/attachment-config";

export const bucket = "site-inputs";
export const maxBytes = 4 * 1024 * 1024;
export const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
export const extensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["application/pdf", "pdf"],
]);

export async function validFile(bytes: Buffer, type: string) {
  if (type === "application/pdf") {
    // Envelope check only. Treat all contents as untrusted, even after validation.
    const trailer = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(
      bytes.subarray(-1024).toString("latin1"),
    );
    if (
      !trailer ||
      !/^%PDF-(1\.[0-7]|2\.0)[\r\n]/.test(
        bytes.subarray(0, 10).toString("latin1"),
      )
    )
      return false;
    const offset = Number(trailer[1]);
    // Traditional cross-reference table or an indirect cross-reference stream.
    return (
      offset > 0 &&
      offset < bytes.length &&
      /^(xref\s|\d+\s+\d+\s+obj\b)/.test(
        bytes.subarray(offset, offset + 64).toString("latin1"),
      )
    );
  }
  try {
    // Validate via full decode, but retain original bytes and digest.
    await normalizeImage(bytes, type as AttachmentMimeType);
    return true;
  } catch {
    return false;
  }
}

export class SiteFileError extends Error {
  constructor(readonly status: number) {
    super("Invalid print attachment");
  }
}

export async function readSiteFile(request: Request) {
  const type = request.headers.get("content-type") ?? "";
  const ext = extensions.get(type);
  const name = request.headers.get("x-file-name") ?? "";
  const hash = request.headers.get("x-content-sha256") ?? "";
  const size = Number(request.headers.get("content-length"));
  if (
    !ext ||
    !name ||
    name.length > 255 ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    !request.body ||
    !/^[a-f0-9]{64}$/.test(hash)
  )
    throw new SiteFileError(400);
  if (size > maxBytes) throw new SiteFileError(413);
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = request.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > size) {
      await reader.cancel();
      throw new SiteFileError(413);
    }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks);
  if (
    length !== size ||
    digest(bytes) !== hash ||
    !(await validFile(bytes, type))
  )
    throw new SiteFileError(422);
  const stem =
    name
      .split(/[\\/]/)
      .pop()
      ?.replace(/\.[^.]*$/, "")
      .replace(/[^A-Za-z0-9_-]/g, "_")
      .slice(0, 80) || "file";
  return {
    bytes,
    metadata: {
      file_name: stem + "." + ext,
      mime_type: type,
      byte_size: size,
      sha256: hash,
    },
  };
}
