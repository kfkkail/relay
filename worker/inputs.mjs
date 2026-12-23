import { createHash } from "node:crypto";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const types = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["application/pdf", "pdf"],
]);

export async function downloadInputs(run, files, directory, download) {
  const inputs = [];
  if (!uuid.test(run) || files.length > 5)
    throw new Error("Invalid input manifest.");
  for (const file of files) {
    const site = file.source === "site";
    const ext = types.get(file.mime_type);
    if (
      !ext ||
      !uuid.test(file.id) ||
      !Number.isSafeInteger(file.byte_size) ||
      file.byte_size < 1 ||
      file.byte_size > (site ? 4 : 10) * 1024 * 1024 ||
      (site ? !/^[a-f0-9]{64}$/.test(file.sha256) : ext === "pdf")
    )
      throw new Error("Invalid input metadata.");
    const route = site ? "files" : "attachments";
    const bytes = await download(
      `/api/worker/runs/${run}/${route}/${file.id}`,
      file,
    );
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (bytes.length !== file.byte_size || (site && sha256 !== file.sha256))
      throw new Error("Input integrity mismatch.");
    const path = join(directory, file.id + "." + ext);
    await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
    inputs.push({
      path,
      source: site ? "site" : "dashboard",
      fileName: file.file_name.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 128),
      mimeType: file.mime_type,
      byteSize: bytes.length,
      sha256,
    });
  }
  return inputs;
}
