import { expect, it } from "vitest";
import sharp from "sharp";
import { encodeGray, imageUrf } from "./image-urf.mjs";
function decode(b) {
  expect(b.toString("ascii", 0, 8)).toBe("UNIRAST\0");
  expect(b.readUInt32BE(8)).toBe(1);
  const w = b.readUInt32BE(24),
    h = b.readUInt32BE(28),
    out = Buffer.alloc(w * h);
  let i = 44,
    pos = 0;
  while (i < b.length) {
    const repeats = b[i++] + 1,
      start = pos;
    while (pos - start < w) {
      const c = b[i++];
      if (c <= 127) {
        out.fill(b[i++], pos, pos + c + 1);
        pos += c + 1;
      } else {
        const n = 257 - c;
        b.copy(out, pos, i, i + n);
        pos += n;
        i += n;
      }
    }
    expect(pos - start).toBe(w);
    for (let j = 1; j < repeats; j++) {
      out.copy(out, pos, start, start + w);
      pos += w;
    }
  }
  expect(pos).toBe(out.length);
  return out;
}
it("round trips runs, literals, single pixels and repeated row boundaries", () => {
  for (const width of [1, 2, 127, 128, 129, 511]) {
    const height = 520,
      b = Buffer.alloc(width * height, 255);
    for (let x = 0; x < width * 3; x++) b[x] = x % 7 === 0 ? 0 : x % 256;
    expect(decode(encodeGray(b, { width, height, dpi: 300 })).equals(b)).toBe(
      true,
    );
  }
});
it("centers a grayscale Letter image with white margins and rejects mismatched input", async () => {
  const png = await sharp({
    create: { width: 40, height: 40, channels: 3, background: "#808080" },
  })
    .png()
    .toBuffer();
  const b = await imageUrf(png, "image/png", 300);
  expect(b.readUInt32BE(32)).toBe(300);
  const pixels = decode(b);
  expect(pixels.length).toBe(2550 * 3300);
  expect(pixels[1650 * 2550 + 149]).toBe(255);
  expect(pixels[1650 * 2550 + 1200]).toBeCloseTo(128, -1);
  await expect(imageUrf(png, "image/jpeg", 300)).rejects.toThrow();
  await expect(imageUrf(png, "image/png", 900)).rejects.toThrow();
});
