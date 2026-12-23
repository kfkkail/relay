import { expect, it } from "vitest";
import sharp from "sharp";
import { optimizePrintImage } from "./prepare-print-file.mjs";

it("preserves geometry and opt-in two-tone line art while retaining grayscale by default", async () => {
  const source = await sharp(Buffer.from([0, 128, 255]), {
    raw: { width: 3, height: 1, channels: 1 },
  })
    .png()
    .toBuffer();
  const gray = await optimizePrintImage(source);
  const lineArt = await optimizePrintImage(source, "line-art");
  expect(await sharp(gray).metadata()).toMatchObject({ width: 3, height: 1 });
  expect([...(await sharp(gray).greyscale().raw().toBuffer())]).toEqual([
    0, 128, 255,
  ]);
  expect([...(await sharp(lineArt).greyscale().raw().toBuffer())]).toEqual([
    0, 0, 255,
  ]);
  await expect(optimizePrintImage(source, "photo")).rejects.toThrow("Mode");
});
