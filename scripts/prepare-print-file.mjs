// Optional client-side optimization BEFORE transfer. Do not apply line-art
// binarization to photos or to documents with meaningful grayscale detail.
import sharp from "sharp";
import { readFile, writeFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

export async function optimizePrintImage(bytes, mode = "grayscale") {
  if (!["grayscale", "line-art"].includes(mode))
    throw new Error("Mode must be grayscale or line-art");
  if (bytes.length < 1 || bytes.length > 20 * 1024 * 1024)
    throw new Error("Expected an image up to 20 MiB");
  const image = sharp(bytes, { limitInputPixels: 25_000_000 });
  const meta = await image.metadata();
  if (!["png", "jpeg", "webp"].includes(meta.format) || (meta.pages ?? 1) !== 1)
    throw new Error("Expected one PNG, JPEG or WebP image");
  const mono = image.rotate().flatten({ background: "white" }).greyscale();
  if (mode === "line-art")
    return mono
      .threshold(153)
      .png({ palette: true, colours: 2, dither: 0, compressionLevel: 9 })
      .toBuffer();
  return mono
    .toColourspace("b-w")
    .png({ compressionLevel: 6, adaptiveFiltering: true })
    .toBuffer();
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const [source, destination, mode = "grayscale"] = process.argv.slice(2);
    if (!source || !destination || !destination.toLowerCase().endsWith(".png"))
      throw new Error(
        "Usage: node scripts/prepare-print-file.mjs SOURCE OUTPUT.png [grayscale|line-art]",
      );
    if ((await stat(source)).size > 20 * 1024 * 1024)
      throw new Error("Expected image up to 20 MiB");
    const bytes = await readFile(source);
    const start = performance.now();
    const result = await optimizePrintImage(bytes, mode);
    if (result.length > 4 * 1024 * 1024)
      throw new Error("Output exceeds bridge attachment limit");
    await writeFile(destination, result, { flag: "wx", mode: 0o600 });
    console.log(
      JSON.stringify({
        original_bytes: bytes.length,
        byte_size: result.length,
        mime_type: "image/png",
        sha256: createHash("sha256").update(result).digest("hex"),
        elapsed_ms: Math.round(performance.now() - start),
      }),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
