import { it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  mediaDimensions,
  loadedLabelMedia,
  directResolution,
  rasterGeometry,
  LETTER,
} from "./printer-media.mjs";
import {
  discoveredDevice,
  setupPrinter,
  testPdf,
} from "./native-printer-child.mjs";
import { renderDirect, printCommand } from "./print.mjs";
const uuid = "urn:uuid:11111111-2222-3333-4444-555555555555";
const uri = "ipp://192.168.1.235:631/ipp/print";
const roll = "roll_current_62x0mm";
const attrs = {
  "printer-uuid": uuid,
  "printer-make-and-model": "Brother QL-810W",
  "printer-is-accepting-jobs": "true",
  "media-ready": roll,
  "media-col-ready": "{media-size={x-dimension=6200 y-dimension=1270-100000}}",
  "document-format-supported": "application/octet-stream,image/urf",
  "print-color-mode-supported": "monochrome",
  "copies-supported": "1",
  "sides-supported": "one-sided",
  "urf-supported": "W8,RS300",
};
it("detects a 62 mm continuous roll, not the default label", () => {
  expect(mediaDimensions(roll)).toEqual({ widthMm: 62, heightMm: 50 });
  expect(
    loadedLabelMedia({
      ...attrs,
      "media-default": "om_brother-label-29x90mm_29x90mm",
    }),
  ).toBe(roll);
  expect(
    loadedLabelMedia({
      ...attrs,
      "media-col-ready":
        "{media-size={x-dimension=6200 y-dimension=1270-4000}}",
    }),
  ).toBeNull();
  expect(loadedLabelMedia({ ...attrs, "media-col-ready": "" })).toBeNull();
  expect(
    loadedLabelMedia({ ...attrs, "media-ready": roll + ",om_label_29x90mm" }),
  ).toBeNull();
  expect(
    loadedLabelMedia({ ...attrs, "media-ready": "om_label_29x90mm" }),
  ).toBe("om_label_29x90mm");
  expect(mediaDimensions("custom_bad_100000x100000mm")).toBeNull();
  expect(directResolution({ "urf-supported": "SRGB24,RS300" })).toBeNull();
  expect(directResolution({ "urf-supported": "W8,RS300-600" })).toBe(300);
});
it("supports direct grayscale setup for the live printer capabilities without a PPD", async () => {
  const root = mkdtempSync(join(tmpdir(), "relay-label-"));
  try {
    const candidate = discoveredDevice(uri, attrs, root, { printers: [] });
    expect(candidate).toMatchObject({
      media: roll,
      format: "urf-direct",
      dpi: 300,
      supported: true,
    });
    const office = {
      ...attrs,
      "printer-make-and-model": "EPSON WF-3720 Series",
      "media-ready": LETTER,
    };
    expect(discoveredDevice(uri, office, root, { printers: [] })).toMatchObject(
      { format: "urf-direct", dpi: 300, supported: true },
    );
    const cmd = vi.fn((args, _root, _run, config) => {
      if (args[0] === "inspect") return attrs;
      expect(config.printers[0]).toMatchObject({ directDpi: 300, media: roll });
      return { status: "validated" };
    });
    expect(
      await setupPrinter(
        root,
        { printers: [] },
        candidate,
        join(root, "label.pdf"),
        cmd,
      ),
    ).toMatchObject({ supported: true, media: roll });
    expect(cmd.mock.calls.map((c) => c[0][0])).toEqual(["inspect", "check"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
let gsAvailable = false;
try {
  gsAvailable = /\burf\b/.test(
    execFileSync("gs", ["-h"], { encoding: "utf8" }),
  );
} catch {}
it.skipIf(!gsAvailable)(
  "renders actual Ghostscript grayscale Letter and 62x50 mm label rasters",
  () => {
    const root = mkdtempSync(join(tmpdir(), "relay-label-gs-"));
    try {
      const pdf = join(root, "test.pdf");
      for (const media of [LETTER, roll]) {
        writeFileSync(pdf, testPdf(media));
        const out = renderDirect(
          root,
          { media, directDpi: 300 },
          pdf,
          1,
          process.env,
          execFileSync,
        );
        const h = readFileSync(out).subarray(12, 44),
          g = rasterGeometry(media, 300);
        expect([
          h[0],
          h[1],
          h[2],
          h.readUInt32BE(12),
          h.readUInt32BE(16),
          h.readUInt32BE(20),
        ]).toEqual([8, 0, 1, g.width, g.height, 300]);
      }
      expect(() =>
        renderDirect(
          root,
          { media: roll, directDpi: 300 },
          pdf,
          2,
          process.env,
          execFileSync,
        ),
      ).toThrow(/one page/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
it.skipIf(!gsAvailable)(
  "sends exact continuous media-col in Validate-Job only and rejects changed rolls",
  () => {
    const root = mkdtempSync(join(tmpdir(), "relay-label-ipp-"));
    try {
      const pdf = join(root, "test.pdf");
      writeFileSync(pdf, testPdf(roll));
      const result = "RECEIVED: 100 bytes\n status-code = successful-ok\n";
      const scripts = [];
      const run = (command, args, options) => {
        if (command === "gs") return execFileSync(command, args, options);
        const script = readFileSync(args.at(-1), "utf8");
        scripts.push(script);
        if (script.includes("Get-Printer-Attributes"))
          return (
            result +
            Object.entries(attrs)
              .map(([k, v]) => " " + k + " (keyword) = " + v)
              .join("\n")
          );
        expect(script).toContain("OPERATION Validate-Job");
        expect(script).toContain("MEMBER integer x-dimension 6200");
        expect(script).toContain("MEMBER integer y-dimension 5000");
        expect(script).toContain("MEMBER keyword media-source main");
        expect(script).toContain("MEMBER integer media-top-margin 303");
        return result;
      };
      const config = {
        printers: [
          {
            alias: "label",
            uri,
            uuid,
            model: attrs["printer-make-and-model"],
            media: roll,
            directDpi: 300,
          },
        ],
        maxPages: 1,
      };
      expect(
        printCommand(["check", "label", pdf], root, run, config),
      ).toMatchObject({ status: "validated" });
      expect(scripts).toHaveLength(2);
      expect(() =>
        printCommand(
          ["check", "label", pdf],
          root,
          (c, a, o) => run(c, a, o).replace?.(roll, "om_label_29x90mm") ?? "",
          config,
        ),
      ).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
