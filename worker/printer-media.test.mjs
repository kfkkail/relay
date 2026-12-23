import { it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  labelReady,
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
  imagePdf,
} from "./native-printer-child.mjs";
import { continuousRollLabel } from "../lib/continuous-roll";
import { renderDirect, printCommand, jobOptions } from "./print.mjs";
const uuid = "urn:uuid:11111111-2222-3333-4444-555555555555";
const uri = "ipp://192.168.1.235:631/ipp/print";
const legacy = "roll_current_62x0mm";
const roll = "relay_roll_30000_62x12.7mm";
const attrs = {
  "printer-uuid": uuid,
  "printer-make-and-model": "Brother QL-810W",
  "printer-is-accepting-jobs": "true",
  "media-ready": legacy,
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
    loadedLabelMedia({ ...attrs, "media-ready": legacy + ",om_label_29x90mm" }),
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
    `${width} mm roll (automatic length, ${min / 100}–300 mm)`,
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
          (c, a, o) => run(c, a, o).replace?.(legacy, "om_label_29x90mm") ?? "",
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

it("honors only explicitly advertised grayscale resolution overrides", () => {
  const attrs = { "urf-supported": "W8,RS300-600" };
  expect(directResolution(attrs, LETTER, 600)).toBe(600);
  expect(directResolution(attrs, LETTER, 360)).toBeNull();
  expect(
    directResolution({ "urf-supported": "SRGB24,RS600" }, LETTER, 600),
  ).toBeNull();
});
// Real PDF interpretation and URF encoding. Only IPP transport is simulated.
it.skipIf(!gsAvailable).each([
  ["custom_62x24mm", 2400],
  ["custom_62x74.5mm", 7450],
  ["image", 5164],
  ["custom_62x24mm", 2400, true],
  ["custom_62x74.5mm", 7450, true],
  [LETTER, 5000, true],
  ["custom_62x12mm", null, true],
  ["custom_62x90mm", null, true],
  ["custom_62x12mm", null],
  ["custom_62x90mm", null],
])(
  "checks and submits the same measured cut for %s",
  async (paper, expected, old = false) => {
    const root = mkdtempSync(join(tmpdir(), "relay-roll-"));
    try {
      const pdf = join(root, "label.pdf");
      writeFileSync(
        pdf,
        paper === "image"
          ? imagePdf(Buffer.alloc(620 * 500), 620, 500, roll)
          : testPdf(paper),
      );
      let checks = 0,
        conversions = 0;
      const operations = [];
      const run = (command, args, options) => {
        if (command === "gs") {
          conversions++;
          return execFileSync(command, args, options);
        }
        const script = readFileSync(args.at(-1), "utf8");
        const response = "RECEIVED: 100 bytes\n status-code = successful-ok\n";
        if (script.includes("Get-Printer-Attributes")) {
          checks++;
          // Simulate a change after authorization that still permits the default cut.
          const limit =
            paper === "custom_62x90mm" && checks === 2 ? 6000 : 100000;
          return (
            response +
            Object.entries(attrs)
              .map(
                ([k, v]) =>
                  " " +
                  k +
                  " (keyword) = " +
                  v.replace("100000", String(limit)),
              )
              .join("\n")
          );
        }
        const operation = script.match(/OPERATION (\S+)/)[1];
        operations.push(operation);
        expect(script).toContain(
          "MEMBER integer y-dimension " + (expected ?? 9000) + "\n",
        );
        if (operation === "Print-Job") {
          const raster = readFileSync(args[args.indexOf("-f") + 1]);
          expect(raster.readUInt32BE(24)).toBe(732);
          expect(raster.readUInt32BE(28)).toBe(
            Math.round((expected * 300) / 2540),
          );
        }
        return response + " job-id (integer) = 42\n";
      };
      const submit = async () =>
        printCommand(["--print", "label", pdf], root, run, {
          printers: [
            {
              alias: "label",
              uri,
              uuid,
              model: attrs["printer-make-and-model"],
              media: old ? legacy : roll,
              directDpi: 300,
            },
          ],
          maxPages: 1,
          authorize: () => true,
        });
      if (expected === null) {
        await expect(submit()).rejects.toThrow(
          /label|outside supported roll range/i,
        );
        expect(operations).toEqual(
          paper === "custom_62x12mm" ? [] : ["Validate-Job"],
        );
      } else {
        await expect(submit()).resolves.toMatchObject({ status: "accepted" });
        expect(operations).toEqual(["Validate-Job", "Print-Job"]);
        expect(checks).toBe(2);
        expect(conversions).toBe(2);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("rejects a cut outside the registered range and preserves fixed profiles", () => {
  expect(rasterGeometry(roll, 300, 30001)).toBeNull();
  expect(rasterGeometry(roll, 300, 1200)).toBeNull();
  expect(mediaDimensions(legacy)).toEqual({ widthMm: 62, heightMm: 50 });
  const short = loadedLabelMedia({
    ...attrs,
    "media-col-ready": "{media-size={x-dimension=6200 y-dimension=1270-4200}}",
  });
  expect(short).toBe("relay_roll_4200_62x12.7mm");
  expect(rasterGeometry(short, 300, 4300)).toBeNull();
  expect(
    imagePdf(Buffer.alloc(100 * 500), 100, 500, short).toString(),
  ).toContain(`/MediaBox [0 0 ${(62 * 72) / 25.4} ${(42 * 72) / 25.4}]`);
});
it("bounds cut lengths in IPP units even when the roll advertises a wider range", () => {
  for (const length of [1270, 2400, 7450, 30000]) {
    expect(labelReady(legacy, attrs, length)).toBe(true);
  }
  for (const length of [1269, 30001, 100000, 2400.5, NaN, "2400"]) {
    expect(labelReady(legacy, attrs, length)).toBe(false);
  }
  expect(rasterGeometry(legacy, 300, 2400)).toEqual({
    width: 732,
    height: 283,
    dpi: 300,
  });
  expect(rasterGeometry(LETTER, 300, 2400)).toEqual(
    rasterGeometry(LETTER, 300),
  );
});
