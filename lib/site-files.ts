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
