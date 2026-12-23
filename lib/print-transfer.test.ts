import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { compactPrintPng } from "./print-transfer";
it("reduces Letter transfers without flattening midtones or conflating sources", async () => {
  const raw = Buffer.alloc(512 * 512 * 3, 128);
  raw.fill(0, 0, 300);
  raw.fill(255, 300, 600);
  const source = await sharp(raw, {
    raw: { width: 512, height: 512, channels: 3 },
  })
    .png({ compressionLevel: 0 })
    .toBuffer();
  const hash = createHash("sha256").update(source).digest("hex");
  const out = await compactPrintPng(source, hash);
  expect(out.length).toBeLessThan(source.length / 2);
  expect(out.includes(hash)).toBe(true);
  const pixels = await sharp(out).greyscale().raw().toBuffer();
  expect([pixels[0], pixels[100], pixels[200]]).toEqual([0, 255, 128]);
  expect((await compactPrintPng(source, hash)).equals(out)).toBe(true);
  expect((await compactPrintPng(source, "a".repeat(64))).equals(out)).toBe(
    false,
  );
  const binary = await compactPrintPng(source, hash, true);
  expect((await sharp(binary).greyscale().raw().toBuffer())[200]).toBe(0);
  expect(await compactPrintPng(out, hash)).toBe(out);
});
