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
import { continuousRollLabel } from "../lib/continuous-roll";
import { renderDirect, printCommand, jobOptions } from "./print.mjs";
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
  expect(mediaDimensions(roll)).toEqual({ widthMm: 62, heightMm: 12.7 });
  expect(rasterGeometry(roll, 300)?.height).toBe(150);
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
        "{media-size={x-dimension=6200 y-dimension=1271-1270}}",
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
it.each([
  [12, 1270],
  [29, 1500],
  [38, 1271],
  [62, 1270],
  [62, 2000],
])("uses the loaded %i mm roll's minimum of %i hundredths", (width, min) => {
  const loaded = {
    ...attrs,
    "media-ready": `roll_current_${width}x0mm`,
    "media-col-ready": `{media-size={x-dimension=${width * 100} y-dimension=${min}-100000} media-left-margin=101 media-type=roll}`,
  };
  const device = discoveredDevice(uri, loaded, ".", { printers: [] });
  expect(device.supported).toBe(true);
  const { media } = device;
  expect(continuousRollLabel(media)).toBe(
    `${width} × ${min / 100} mm (continuous roll)`,
  );
  expect(rasterGeometry(media, 300)).toMatchObject({
    width: Math.round((width * 300) / 25.4),
    height: Math.round((min * 300) / 2540),
  });
  expect(testPdf(media).toString()).toContain(
    `/MediaBox [0 0 ${(width * 72) / 25.4} ${((min / 100) * 72) / 25.4}]`,
  );
  const printer = { ...device, directDpi: 300 };
  const options = jobOptions(printer, loaded);
  expect(options).toContain(`x-dimension ${width * 100}`);
  expect(options).toContain(`y-dimension ${min}`);
  expect(options).toContain("media-left-margin 101");
  expect(options).not.toContain("relay_roll");
  expect(() =>
    jobOptions(printer, {
      ...loaded,
      "media-col-ready": loaded["media-col-ready"].replace(
        min + "-",
        min + 1 + "-",
      ),
    }),
  ).toThrow(/label/);
});
it("rejects mismatched widths, ambiguous collections and unsafe cuts", () => {
  for (const col of [
    attrs["media-col-ready"].replace("6200", "2900"),
    attrs["media-col-ready"] + "," + attrs["media-col-ready"],
    attrs["media-col-ready"].replace("1270", "0"),
    attrs["media-col-ready"].replace("1270", "30001"),
    attrs["media-col-ready"].replace("1270-100000", "1270"),
  ])
    expect(loadedLabelMedia({ ...attrs, "media-col-ready": col })).toBeNull();
});
it("keeps the physical dimensions and keyword on die-cut stock", () => {
  const media = "om_label_29x90mm";
  const loaded = {
    ...attrs,
    "media-ready": media,
    "media-col-ready": "{media-size={x-dimension=2900 y-dimension=9000}}",
  };
  const device = discoveredDevice(uri, loaded, ".", { printers: [] });
  expect(mediaDimensions(device.media)).toEqual({ widthMm: 29, heightMm: 90 });
  expect(jobOptions({ ...device, directDpi: 300 }, loaded)).toContain(
    "ATTR keyword media " + media,
  );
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
  "renders actual Ghostscript grayscale Letter and 62x12.7 mm label rasters",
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
        expect(script).toContain("MEMBER integer y-dimension 1270");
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

const photo = "na_5x7_5x7in";
const glossy = {
  ...attrs,
  "printer-make-and-model": "EPSON ET-4800 Series",
  "media-ready": photo,
  "media-col-ready":
    "{media-size={x-dimension=12700 y-dimension=17780} media-type=photographic-glossy media-source=main}",
  "print-color-mode-supported": "monochrome,color",
  "urf-supported": "W8,SRGB24,RS300-600",
};
it("requires unambiguous glossy stock and color raster support", () => {
  const detect = (overrides) =>
    discoveredDevice(uri, { ...glossy, ...overrides }, ".", { printers: [] });
  expect(detect({})).toMatchObject({
    media: photo,
    format: "urf-direct",
    dpi: 300,
    supported: true,
  });
  for (const change of [
    {
      "media-col-ready": glossy["media-col-ready"].replace(
        "photographic-glossy",
        "stationery",
      ),
    },
    { "media-col-ready": glossy["media-col-ready"].replace("12700", "10160") },
    {
      "media-col-ready":
        glossy["media-col-ready"] + "," + glossy["media-col-ready"],
    },
    { "urf-supported": "W8,RS300" },
    { "print-color-mode-supported": "monochrome" },
  ])
    expect(detect(change).supported).toBe(false);
  expect(loadedLabelMedia(glossy)).toBeNull();
});
it("fits a landscape image in color and rejects documents on glossy paper", async () => {
  const { preparePdf } = await import("./native-printer-child.mjs");
  const { default: sharp } = await import("sharp");
  const root = mkdtempSync(join(tmpdir(), "relay-photo-"));
  try {
    const file = join(root, "file.jpg"),
      pdf = join(root, "photo.pdf");
    await sharp({
      create: { width: 70, height: 50, channels: 3, background: "red" },
    })
      .jpeg()
      .toFile(file);
    await preparePdf(file, "image/jpeg", pdf, photo);
    const content = readFileSync(pdf, "latin1");
    expect(content).toContain("/MediaBox [0 0 360 504]");
    expect(content).toContain("/DeviceRGB");
    expect(content).toContain("q 0 470.400 -336.000 0 348.000 16.800 cm");
    await expect(
      preparePdf(file, "application/pdf", pdf, photo),
    ).rejects.toThrow();
    await expect(preparePdf(file, "image/png", pdf, photo)).rejects.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it.skipIf(!gsAvailable)(
  "validates a real 24-bit photo raster and checks glossy stock again without printing",
  () => {
    const root = mkdtempSync(join(tmpdir(), "relay-photo-gs-"));
    try {
      const pdf = join(root, "photo.pdf");
      writeFileSync(pdf, testPdf(photo));
      const config = {
        photo: true,
        printers: [
          {
            alias: "photo",
            uri,
            uuid,
            media: photo,
            model: glossy["printer-make-and-model"],
            directDpi: 300,
          },
        ],
      };
      let current = glossy;
      const scripts = [];
      const run = (cmd, args, opts) => {
        if (cmd === "gs") return execFileSync(cmd, args, opts);
        const script = readFileSync(args.at(-1), "utf8");
        scripts.push(script);
        const ok = "RECEIVED: 100 bytes\n status-code = successful-ok\n";
        if (script.includes("Get-Printer-Attributes"))
          return (
            ok +
            Object.entries(current)
              .map(([k, v]) => " " + k + " (keyword) = " + v)
              .join("\n")
          );
        expect(script).toContain("OPERATION Validate-Job");
        expect(script).toContain("print-color-mode color");
        expect(script).toContain("media-type photographic-glossy");
        expect(script).toContain("x-dimension 12700");
        expect(script).toContain("y-dimension 17780");
        return ok;
      };
      const check = () =>
        printCommand(["check", "photo", pdf], root, run, config);
      expect(check()).toMatchObject({
        status: "validated",
        mode: "color",
        copies: 1,
      });
      expect(scripts).toHaveLength(2);
      current = { ...glossy, "media-col-ready": "" };
      expect(check).toThrow(/glossy/);
      config.photo = false;
      expect(check).toThrow(/explicit/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
