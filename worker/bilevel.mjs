import { crc32, inflateSync } from "node:zlib";
const magic = Buffer.from("89504e470d0a1a0a", "hex");
// Narrow fast path for the two-color PNGs emitted by prepare-print-file.
// Unsupported encodings (including profiles, alpha and EXIF) go to Sharp.
export function bilevelPage(bytes, { width, height, dpi }) {
  if (
    bytes.length < 67 ||
    bytes.length > 4194304 ||
    !bytes.subarray(0, 8).equals(magic) ||
    bytes[24] !== 1 ||
    bytes[25] !== 3 ||
    bytes[26] ||
    bytes[27] ||
    bytes[28]
  )
    return null;
  const w = bytes.readUInt32BE(16),
    h = bytes.readUInt32BE(20);
  const margin = Math.round(dpi / 2),
    availableW = width - 2 * margin,
    availableH = height - 2 * margin;
  if (
    !w ||
    !h ||
    w > availableW ||
    h > availableH ||
    w * h > 25000000 ||
    width * height > 34000000
  )
    return null;
  const parts = [];
  let index = 8,
    white = -1,
    end = false;
  for (let n = 0; index + 12 <= bytes.length && n < 1024; n++) {
    const size = bytes.readUInt32BE(index),
      next = index + 12 + size;
    if (next > bytes.length) return null;
    const type = bytes.toString("latin1", index + 4, index + 8);
    if (
      crc32(bytes.subarray(index + 4, next - 4)) !==
      bytes.readUInt32BE(next - 4)
    )
      throw Error("Corrupt PNG chunk");
    const data = bytes.subarray(index + 8, next - 4);
    index = next;
    if (n === 0) {
      if (type !== "IHDR" || size !== 13) return null;
    } else if (type === "PLTE" && white === -1 && !parts.length) {
      const palette = data.toString("hex");
      if (palette === "000000ffffff") white = 1;
      else if (palette === "ffffff000000") white = 0;
      else return null;
    } else if (type === "IDAT" && white !== -1) parts.push(data);
    else if (type === "IEND" && !size && index === bytes.length) {
      end = true;
      break;
    } else if (type !== "pHYs" && type !== "tEXt") return null;
  }
  if (!end || !parts.length) return null;
  const stride = 1 + Math.ceil(w / 8);
  const raw = inflateSync(Buffer.concat(parts), {
    maxOutputLength: stride * h,
  });
  if (raw.length !== stride * h) throw Error("Unexpected PNG data length");
  for (let i = 0; i < raw.length; i += stride) if (raw[i] !== 0) return null;
  // Enlarge by nearest pixel, retaining solid ink and duplicate scanlines.
  const scale = Math.min(availableW / w, availableH / h);
  const across = Math.round(w * scale),
    down = Math.round(h * scale);
  const left = Math.floor((width - across) / 2),
    top = Math.floor((height - down) / 2);
  const page = Buffer.alloc(width * height, 255);
  const xs = Uint32Array.from({ length: across }, (_, x) =>
    Math.floor(((x + 0.5) * w) / across),
  );
  let previous = -1;
  for (let y = 0; y < down; y++) {
    const row = Math.floor(((y + 0.5) * h) / down) * stride + 1,
      offset = (y + top) * width + left;
    if (row === previous) {
      page.copyWithin(offset, offset - width, offset - width + across);
      continue;
    }
    previous = row;
    for (let x = 0; x < across; x++) {
      const sx = xs[x];
      if (((raw[row + (sx >>> 3)] >>> (7 - (sx & 7))) & 1) !== white)
        page[offset + x] = 0;
    }
  }
  return page;
}
