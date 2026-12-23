import { readFileSync, statSync } from "node:fs";
import { bilevelPage } from "./bilevel.mjs";
import { LETTER, rasterGeometry } from "./printer-media.mjs";

// W8 Apple Raster. Bound the output to at most two bytes per pixel plus
// one row control byte. No external converter or intermediate PDF.
export function encodeGray(pixels, { width, height, dpi }) {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width * height > 34_000_000 ||
    pixels.length !== width * height
  )
    throw Error("Invalid raster dimensions");
  const out = Buffer.allocUnsafe(44 + height * (1 + 2 * width));
  out.fill(0, 0, 44);
  out.write("UNIRAST", 0);
  out.writeUInt32BE(1, 8);
  out[12] = 8;
  out[14] = 1;
  out.writeUInt32BE(width, 24);
  out.writeUInt32BE(height, 28);
  out.writeUInt32BE(dpi, 32);
  let i = 44;
  for (let row = 0; row < height; ) {
    const begin = row * width,
      end = begin + width;
    let repeat = 1;
    while (
      repeat < 256 &&
      row + repeat < height &&
      pixels.compare(
        pixels,
        begin + repeat * width,
        end + repeat * width,
        begin,
        end,
      ) === 0
    )
      repeat++;
    row += repeat;
    out[i++] = repeat - 1;
    for (let x = begin; x < end; ) {
      const start = x++;
      while (x < end && x - start < 128 && pixels[x] === pixels[start]) x++;
      if (x - start > 1) {
        out[i++] = x - start - 1;
        out[i++] = pixels[start];
        continue;
      }
      while (
        x < end &&
        x - start < 128 &&
        (x + 1 === end || pixels[x] !== pixels[x + 1])
      )
        x++;
      const count = x - start;
      out[i++] = count === 1 ? 0 : 257 - count;
      i += pixels.copy(out, i, start, x);
    }
  }
  return out.subarray(0, i);
}

export async function imageUrf(input, mime, dpi, lineArt = false) {
  const geometry = rasterGeometry(LETTER, dpi);
  if (!geometry || !["image/png", "image/jpeg", "image/webp"].includes(mime))
    throw Error("Invalid direct image");
  if (mime === "image/png") {
    const b = Buffer.isBuffer(input)
      ? input
      : statSync(input).size <= 4194304
        ? readFileSync(input)
        : null;
    const pixels = b && bilevelPage(b, geometry);
    if (pixels) return encodeGray(pixels, geometry);
  }
  const { default: sharp } = await import("sharp");
  const source = sharp(input, {
    limitInputPixels: 25_000_000,
    failOn: "warning",
  });
  const meta = await source.metadata();
  if ("image/" + meta.format !== mime || (meta.pages ?? 1) !== 1)
    throw Error("Expected one matching image");
  const margin = Math.round(dpi / 2);
  const pipeline = source
    .rotate()
    .flatten({ background: "white" })
    .resize({
      width: geometry.width - 2 * margin,
      height: geometry.height - 2 * margin,
      fit: "contain",
      background: "white",
    })
    .extend({
      top: margin,
      bottom: margin,
      left: margin,
      right: margin,
      background: "white",
    })
    .greyscale()
    .toColourspace("b-w");
  if (lineArt === true) pipeline.threshold(153);
  const { data, info } = await pipeline
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (
    info.channels !== 1 ||
    info.width !== geometry.width ||
    info.height !== geometry.height
  )
    throw Error("Invalid grayscale page");
  return encodeGray(data, geometry);
}
