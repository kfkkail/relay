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
let root;
beforeEach(() => {
  mkdirSync(".relay", { recursive: true });
  root = mkdtempSync(join(process.cwd(), ".relay/test-print-"));
  mkdirSync(join(root, ".relay"));
  writeFileSync(join(root, "doc.pdf"), "%PDF-1.7");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function mock({
  printers = [printer],
  raster,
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
  expect(check.run).toHaveBeenCalledTimes(2);
  const bad = mock({
    validation: ok.replace(
      "successful-ok",
      "successful-ok-ignored-or-substituted-attributes",
    ),
  });
  expect(() => bad.invoke()).toThrow();
  expect(bad.run).toHaveBeenCalledTimes(2);
});
it("validates and submits identical strict monochrome options once", () => {
  const { invoke, run, scripts } = mock();
  expect(invoke()).toMatchObject({ status: "accepted", jobId: "42" });
  expect(run).toHaveBeenCalledTimes(3);
  expect(scripts[1]).toContain("OPERATION Validate-Job");
  expect(scripts[2]).toContain("OPERATION Print-Job");
  expect(scripts[2]).toContain("FILE $filename");
  expect(run.mock.calls[2][1]).toContain(join(root, "doc.pdf"));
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
    expect(run).toHaveBeenCalledTimes(3);
  },
);

it.each([8, 24])(
  "checks the URF header before submitting %i-bit raster",
  (bits) => {
    const raster = Buffer.alloc(45);
    raster.write("UNIRAST");
    raster[12] = bits;
    writeFileSync(join(root, "device.ppd"), "test");
    const { invoke, scripts } = mock({
      printers: [{ ...printer, ppd: "device.ppd", pageSize: "Letter" }],
      info: attributes.replace("application/pdf", "image/urf"),
      raster,
    });
    if (bits === 8) {
      expect(invoke().status).toBe("accepted");
      expect(scripts[2]).toContain("document-format image/urf");
    } else {
      expect(() => invoke()).toThrow(/grayscale/);
      expect(scripts).toHaveLength(2);
    }
  },
);
