import { expect, it } from "vitest";
import { printCache } from "./print-cache.mjs";
it("limits stable data to the same device and profile for 60 seconds", () => {
  let t = 0;
  const c = printCache(() => t);
  const p = { uuid: "u", model: "m", uri: "local", dpi: 300 };
  const attrs = {
    "printer-uuid": "u",
    "printer-make-and-model": "m",
    "urf-supported": "W8",
    "media-ready": "Letter",
    "printer-is-accepting-jobs": "true",
  };
  c.save(p, attrs);
  expect(c.read(p)["urf-supported"]).toBe("W8");
  expect(c.read(p)["media-ready"]).toBeUndefined();
  expect(c.read(p)["printer-is-accepting-jobs"]).toBeUndefined();
  expect(c.read({ ...p, dpi: 600 })).toBeUndefined();
  expect(c.read({ ...p, uri: "other" })).toBeUndefined();
  t = 60000;
  expect(c.read(p)).toBeUndefined();
  c.save(p, attrs);
  c.invalidate(p);
  expect(c.read(p)).toBeUndefined();
});
