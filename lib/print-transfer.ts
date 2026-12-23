import sharp from "sharp";
import { crc32 } from "node:zlib";

// Keep distinct source files distinct for inline request replay checks, even
// if their rendered grayscale pixels match. Place tEXt before IEND.
function identify(png: Buffer, hash: string) {
  const block = Buffer.from("tEXtSource-SHA256\0" + hash, "ascii");
  const chunk = Buffer.alloc(block.length + 8);
  chunk.writeUInt32BE(block.length - 4, 0);
  block.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(block), block.length + 4);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
}

// Only after the original upload's size, type and digest have been checked.
// Leave small images, specialty stock, PDFs and general attachments alone.
export async function compactPrintPng(
  source: Buffer,
  hash: string,
  lineArt = false,
) {
  if (source.length < 128 * 1024) return source;
  try {
    const image = sharp(source, { limitInputPixels: 25_000_000 });
    const meta = await image.metadata();
    if (
      meta.format !== "png" ||
      (meta.pages ?? 1) !== 1 ||
      meta.bitsPerSample !== 8
    )
      return source;
    const mono = image.rotate().flatten({ background: "white" }).greyscale();
    const output = lineArt
      ? await mono
          .threshold(153)
          .png({ palette: true, colours: 2, dither: 0 })
          .toBuffer()
      : await mono
          .toColourspace("b-w")
          .png({ adaptiveFiltering: true })
          .toBuffer();
    const candidate = identify(output, hash);
    return candidate.length < source.length * 0.9 ? candidate : source;
  } catch {
    // The original still goes through all worker limits and validation.
    return source;
  }
}
