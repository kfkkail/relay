import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { printCommand } from "./print.mjs";

const printer = {
  alias: "Desk",
  uri: "ipps://printer.example/ipp/print",
  model: "Test Printer",
  uuid: "urn:uuid:11111111-2222-3333-4444-555555555555",
  media: "na_letter_8.5x11in",
};
const ok =
  "RECEIVED: 240 bytes in response\n status-code = successful-ok (successful-ok)\n";
const attributes =
  ok +
  `
 printer-uuid (uri) = ${printer.uuid}
 printer-make-and-model (textWithoutLanguage) = Test Printer
 printer-is-accepting-jobs (boolean) = true
 media-ready (keyword) = ${printer.media}
 document-format-supported (mimeMediaType) = application/pdf
 print-color-mode-supported (1setOf keyword) = color,monochrome
 sides-supported (keyword) = one-sided
 copies-supported (rangeOfInteger) = 1-99`;
// Minimal, structurally valid PDF with real cross-reference offsets.
function pdfFixture(pages = 1) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages} /Kids [${Array.from(
      { length: pages },
      (_, i) => `${i + 3} 0 R`,
    ).join(" ")}] >>`,
    ...Array.from(
      { length: pages },
      () =>
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>",
    ),
  ];
  let pdf = "%PDF-1.7\n";
  const offsets = objects.map((object, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  return (
    pdf +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  );
}

let root;
beforeEach(() => {
  mkdirSync(".relay", { recursive: true });
  root = mkdtempSync(join(process.cwd(), ".relay/test-print-"));
  mkdirSync(join(root, ".relay"));
  writeFileSync(join(root, "doc.pdf"), pdfFixture());
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function mock({
  printers = [printer],
  raster,
  pdfPages = 1,
  pdfError,
  pdfOutput,
  info = attributes,
  validation = ok,
  receipt = ok + " job-id (integer) = 42",
} = {}) {
  writeFileSync(
    join(root, ".relay/printers.json"),
    JSON.stringify({ printers }),
  );
  const scripts = [];
  const run = vi.fn((command, args, options) => {
    if (command === "gs") {
      expect(args).toContain("-dPDFSTOPONERROR");
      expect(args).toContain("-dPDFSTOPONWARNING");
      expect(args).toContain("-sDEVICE=nullpage");
      expect(args.at(-1)).toBe(join(root, "doc.pdf"));
      if (pdfError) throw pdfError;
      return (
        pdfOutput ??
        `Processing pages 1 through ${pdfPages}.\n` +
          Array.from({ length: pdfPages }, (_, i) => `Page ${i + 1}\n`).join("")
      );
    }
    if (command === "bash") {
      expect(args).toContain("PageSize=Letter fit-to-page ColorModel=Gray");
      writeFileSync(options.stdio[1], raster);
      return;
    }
    expect(command).toBe("ipptool");
    expect(args.at(-2)).toBe(printer.uri);
    scripts.push(readFileSync(args.at(-1), "utf8"));
    if (scripts.length === 1) return info;
    if (scripts.length === 2) return validation;
    if (receipt instanceof Error) throw receipt;
    return receipt;
  });
  return {
    run,
    scripts,
    invoke: (action = "--print") =>
      printCommand([action, "desk", "doc.pdf"], root, run),
  };
}

it("lists distinct discovered endpoints without selecting or submitting", () => {
  const run = vi.fn(
    () =>
      printer.uri + "\n" + printer.uri + "\nipp://other.example/ipp/print\n",
  );
  expect(printCommand(["discover"], root, run)).toEqual([
    printer.uri,
    "ipp://other.example/ipp/print",
  ]);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][0]).toBe("ippfind");
});
it.each(
  [[], [printer, { ...printer, alias: "DESK" }]].map((printers) => ({
    printers,
  })),
)("rejects missing or ambiguous mappings", ({ printers }) => {
  const { invoke, run } = mock({ printers });
  expect(() => invoke()).toThrow(/alias/);
  expect(run).not.toHaveBeenCalled();
});
it.each([
  printer.uuid,
  printer.model,
  printer.media,
  "monochrome",
  "application/pdf",
  "one-sided",
  "1-99",
  "true",
])("stops before validation for mismatched %s", (value) => {
  const { invoke, run } = mock({
    info: attributes.replace(value, "unavailable"),
  });
  expect(() => invoke()).toThrow();
  expect(run).toHaveBeenCalledTimes(1);
});
it("never prints on check or substituted validation", () => {
  const check = mock();
  expect(check.invoke("check").status).toBe("validated");
  expect(check.run).toHaveBeenCalledTimes(3);
  const bad = mock({
    validation: ok.replace(
      "successful-ok",
      "successful-ok-ignored-or-substituted-attributes",
    ),
  });
  expect(() => bad.invoke()).toThrow();
  expect(bad.run).toHaveBeenCalledTimes(3);
});
it("validates and submits identical strict monochrome options once", () => {
  const { invoke, run, scripts } = mock();
  expect(invoke()).toMatchObject({ status: "accepted", jobId: "42" });
  expect(run).toHaveBeenCalledTimes(4);
  expect(scripts[1]).toContain("OPERATION Validate-Job");
  expect(scripts[2]).toContain("OPERATION Print-Job");
  expect(scripts[2]).toContain("FILE $filename");
  expect(run.mock.calls[3][1]).toContain(join(root, "doc.pdf"));
  for (const script of scripts.slice(1)) {
    expect(
      script
        .trim()
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.startsWith("ATTR"))
        .slice(4),
    ).toEqual([
      "ATTR mimeMediaType document-format application/pdf",
      "ATTR boolean ipp-attribute-fidelity true",
      "ATTR keyword print-color-mode monochrome",
      "ATTR integer copies 1",
      "ATTR keyword sides one-sided",
      "ATTR keyword media " + printer.media,
    ]);
  }
});
it.each([new Error("timeout"), ok, "truncated", ok + " job-id (integer) = 0"])(
  "does not retry ambiguous submission",
  (receipt) => {
    const { invoke, run } = mock({ receipt });
    expect(() => invoke()).toThrow(/Do not retry/);
    expect(run).toHaveBeenCalledTimes(4);
  },
);

it.each(["check", "--print"])("rejects a malformed PDF during %s", (action) => {
  writeFileSync(join(root, "doc.pdf"), "%PDF-1.7");
  const { invoke, scripts } = mock({ pdfError: new Error("invalid PDF") });
  expect(() => invoke(action)).toThrow(/PDF validation failed/);
  expect(scripts).toHaveLength(1);
});

it.each([
  "",
  "Processing pages 1 through 2.\nPage 1\n",
  "Processing pages 1 through 2.\nPage 1\nPage 3\n",
])("rejects unverified PDF page count %s", (pdfOutput) => {
  const { invoke, scripts } = mock({ pdfOutput });
  expect(() => invoke()).toThrow(/PDF page count/);
  expect(scripts).toHaveLength(1);
});

function rasterFixture(bits, declared = bits.length) {
  const file = Buffer.alloc(12);
  file.write("UNIRAST");
  file.writeUInt32BE(declared, 8);
  const pages = bits.map((b) => {
    const h = Buffer.alloc(32);
    h[0] = b;
    h[1] = b === 8 ? 0 : 1;
    h[2] = 1;
    h.writeUInt32BE(4, 12);
    h.writeUInt32BE(3, 16);
    h.writeUInt32BE(300, 20);
    // Two identical rows (repeat run followed by two literal pixels),
    // then one white row using the clear-to-end control.
    return Buffer.concat([h, Buffer.from([1, 1, 0, 255, 4, 5, 0, 128])]);
  });
  return Buffer.concat([file, ...pages]);
}

function rasterMock(raster, pdfPages = 2) {
  writeFileSync(join(root, "doc.pdf"), pdfFixture(pdfPages));
  writeFileSync(join(root, "device.ppd"), "test");
  return mock({
    printers: [{ ...printer, ppd: "device.ppd", pageSize: "Letter" }],
    info: attributes.replace("application/pdf", "image/urf"),
    raster,
    pdfPages,
  });
}

it.each([0, 2, 0xffffffff])(
  "accepts two complete grayscale pages with declared count %i",
  (declared) => {
    const { invoke, scripts } = rasterMock(rasterFixture([8, 8], declared));
    expect(invoke().status).toBe("accepted");
    expect(scripts[2]).toContain("document-format image/urf");
  },
);

it.each([
  [24, 8],
  [8, 24],
])("rejects color on any page: %j", (bits, second) => {
  const { invoke, scripts } = rasterMock(rasterFixture([bits, second]));
  expect(() => invoke()).toThrow(/grayscale/);
  expect(scripts).toHaveLength(2);
});

it.each([
  ["truncated pixels", rasterFixture([8, 8]).subarray(0, -1)],
  ["missing page", rasterFixture([8], 0)],
  ["extra page", rasterFixture([8, 8, 8], 0)],
  ["wrong page count", rasterFixture([8, 8], 3)],
  ["trailing data", Buffer.concat([rasterFixture([8, 8]), Buffer.from([0])])],
])("rejects %s", (_, raster) => {
  const { invoke, scripts } = rasterMock(raster);
  expect(() => invoke()).toThrow(/URF/);
  expect(scripts).toHaveLength(2);
});

it("rejects an overflowing pixel run or row repeat", () => {
  for (const index of [44, 45]) {
    const raster = rasterFixture([8, 8]);
    raster[index] = 127;
    const { invoke, scripts } = rasterMock(raster);
    expect(() => invoke()).toThrow(/Invalid URF/);
    expect(scripts).toHaveLength(2);
  }
});

it.each(["ok", "changed", "denied"])(
  "gates one validated document and refreshes identity (%s)",
  async (scenario) => {
    const { run, scripts } = mock({ receipt: attributes });
    const authorize = vi.fn(async () => scenario !== "denied");
    const pending = printCommand(
      ["--print", "desk", "doc.pdf"],
      root,
      (cmd, args, opts) => {
        if (cmd === "ipptool" && scripts.length === 2 && scenario === "changed")
          return attributes.replace(printer.uuid, "wrong");
        if (cmd === "ipptool" && scripts.length === 3) {
          scripts.push(readFileSync(args.at(-1), "utf8"));
          return ok + " job-id (integer) = 42";
        }
        return run(cmd, args, opts);
      },
      { printers: [printer], authorize },
    );
    if (scenario === "ok")
      await expect(pending).resolves.toMatchObject({ status: "accepted" });
    else await expect(pending).rejects.toThrow();
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(run.mock.calls.filter(([cmd]) => cmd === "gs")).toHaveLength(1);
    expect(
      scripts.filter((s) => s.includes("OPERATION Print-Job")),
    ).toHaveLength(scenario === "ok" ? 1 : 0);
  },
);

it("blocks agent discovery and legacy printing before reading local aliases", () => {
  vi.stubEnv("RELAY_AGENT_TASK", "1");
  const run = vi.fn();
  try {
    for (const args of [["discover"], ["--print", "Office", "doc.pdf"]])
      expect(() => printCommand(args, root, run)).toThrow("print_document");
    expect(run).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["changed-stock", "changed-identity", "ready"])(
  "requires a fresh check after cached preflight (%s)",
  async (scenario) => {
    const p = { ...printer, directDpi: 300 };
    const info =
      attributes.replace("application/pdf", "image/urf") +
      "\n urf-supported (keyword) = W8,RS300";
    const initial = printCommand(["inspect", p.uri], root, () => info, {
      printers: [p],
    });
    delete initial["media-ready"];
    delete initial["printer-is-accepting-jobs"];
    const { encodeGray } = await import("./image-urf.mjs");
    const imageRaster = encodeGray(Buffer.alloc(2550 * 3300, 255), {
      width: 2550,
      height: 3300,
      dpi: 300,
    });
    const operations = [];
    const pending = printCommand(
      ["--print", "desk", "unused"],
      root,
      (_, args) => {
        const op = readFileSync(args.at(-1), "utf8").match(
          /OPERATION (\S+)/,
        )[1];
        operations.push(op);
        if (op === "Get-Printer-Attributes")
          return scenario === "changed-stock"
            ? info.replace(p.media, "other")
            : scenario === "changed-identity"
              ? info.replace(p.uuid, "wrong")
              : info;
        return ok + " job-id (integer) = 42";
      },
      {
        printers: [p],
        authorize: async () => true,
        initial,
        cached: true,
        imageRaster,
        lookupMs: 0,
      },
    );
    if (scenario === "ready")
      await expect(pending).resolves.toMatchObject({ jobId: "42" });
    else await expect(pending).rejects.toThrow();
    expect(operations).toEqual([
      "Validate-Job",
      "Get-Printer-Attributes",
      ...(scenario === "ready" ? ["Print-Job"] : []),
    ]);
  },
);

it.each(["ready", "wrong printer", "empty", "denied"])(
  "validates registered Letter early and checks live stock before sending (%s)",
  async (scenario) => {
    const p = { ...printer, directDpi: 300 };
    const info =
      attributes.replace("application/pdf", "image/urf") +
      "\n urf-supported (keyword) = W8,RS300";
    const { encodeGray } = await import("./image-urf.mjs");
    const operations = [];
    const run = (_, args) => {
      const op = readFileSync(args.at(-1), "utf8").match(/OPERATION (\S+)/)[1];
      operations.push(op);
      if (op === "Get-Printer-Attributes")
        return scenario === "wrong printer"
          ? info.replace(p.uuid, "other")
          : scenario === "empty"
            ? info.replace(p.media, "empty")
            : info;
      return ok + " job-id (integer) = 42";
    };
    const config = { printers: [p], registeredLetter: true };
    const validatedOptions = printCommand(
      ["validate-letter", "desk"],
      root,
      run,
      config,
    );
    expect(operations).toEqual(["Validate-Job"]);
    const pending = printCommand(["--print", "desk", "unused"], root, run, {
      ...config,
      validatedOptions,
      validationMs: 5,
      authorize: async () => scenario !== "denied",
      imageRaster: encodeGray(Buffer.alloc(2550 * 3300, 255), {
        width: 2550,
        height: 3300,
        dpi: 300,
      }),
    });
    if (scenario === "ready")
      await expect(pending).resolves.toMatchObject({
        jobId: "42",
        timings: { validate_job_ms: 5 },
      });
    else await expect(pending).rejects.toThrow();
    expect(operations).toEqual([
      "Validate-Job",
      ...(scenario === "denied" ? [] : ["Get-Printer-Attributes"]),
      ...(scenario === "ready" ? ["Print-Job"] : []),
    ]);
  },
);
