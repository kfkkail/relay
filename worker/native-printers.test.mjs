import { it, expect, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { runPrinterJob } from "./native-printers.mjs";
import {
  localEndpoint,
  imagePdf,
  testPdf,
  discoveredDevice,
  trustedPpd,
  setupPrinter,
  discover,
} from "./native-printer-child.mjs";
it("restricts endpoints to private IPv4 and pins DNS", async () => {
  expect(
    await localEndpoint("ipps://printer.local/ipp/print", async () => [
      { address: "192.168.50.123" },
    ]),
  ).toBe("ipps://192.168.50.123:631/ipp/print");
  for (const uri of [
    "http://192.168.50.123/ipp/print",
    "ipps://8.8.8.8/ipp/print",
    "ipps://127.0.0.1/ipp/print",
    "ipps://192.168.50.123:22/ipp/print",
  ])
    await expect(localEndpoint(uri)).rejects.toThrow();
  await expect(
    localEndpoint("ipp://printer.local/ipp/print", async () => [
      { address: "8.8.8.8" },
    ]),
  ).rejects.toThrow();
});
it("renders a single letter grayscale PDF and reports unsupported printers without hiding their identity", () => {
  expect(imagePdf(Buffer.from([0, 255]), 2, 1).toString("latin1")).toContain(
    "/DeviceGray",
  );
  expect(testPdf().toString()).toContain("/MediaBox [0 0 612 792]");
  expect(
    discoveredDevice(
      "ipp://192.168.50.123:631/ipp/print",
      {
        "printer-uuid": "urn:uuid:11111111-2222-3333-4444-555555555555",
        "printer-make-and-model": "Epson",
        "document-format-supported": "application/pdf",
      },
      "/tmp",
      { printers: [] },
    ),
  ).toMatchObject({ supported: false });
});
async function fixture(fn) {
  const workspace = await mkdtemp(join(tmpdir(), "relay-printer-test-"));
  const bytes = Buffer.from("sample");
  const job = {
    id: "job",
    kind: "print",
    printer: { alias: "Office" },
    file: {
      mime_type: "image/png",
      byte_size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
  try {
    await fn({ workspace, job, bytes });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
it("validates checksum and never submits when authorization response is lost", async () =>
  fixture(async ({ workspace, job, bytes }) => {
    const invoke = vi.fn(async (_, authorize) => authorize());
    const request = vi.fn(async (_url, init) => {
      if (JSON.parse(init.body).action === "begin") throw new Error("timeout");
      return {};
    });
    await runPrinterJob(job, request, async () => bytes, { workspace, invoke });
    expect(invoke.mock.calls.map((c) => c[0].action)).toEqual(["submit"]);
    expect(request.mock.calls.map((c) => JSON.parse(c[1].body).action)).toEqual(
      ["begin", "result"],
    );
    await runPrinterJob(job, request, async () => Buffer.from("wrong!"), {
      workspace,
      invoke,
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  }));
it("submits only once and reports uncertainty after a lost print receipt", async () =>
  fixture(async ({ workspace, job, bytes }) => {
    const invoke = vi.fn(async (_, authorize) => {
      await authorize();
      throw new Error("timeout");
    });
    const request = vi.fn(async () => ({ authorized: true }));
    await runPrinterJob(job, request, async () => bytes, { workspace, invoke });
    expect(invoke.mock.calls.map((c) => c[0].action)).toEqual(["submit"]);
    expect(JSON.parse(request.mock.calls[1][1].body)).toMatchObject({
      status: "uncertain",
    });
  }));
it("records confirmed job ID without involving Codex", async () =>
  fixture(async ({ workspace, job, bytes }) => {
    const invoke = vi.fn(async (op, authorize) => {
      if (authorize) await authorize();
      return {
        status: op.action === "status" ? "completed" : "accepted",
        jobId: "25",
      };
    });
    const request = vi.fn(async () => ({ authorized: true }));
    await runPrinterJob(job, request, async () => bytes, { workspace, invoke });
    expect(invoke.mock.calls.map((c) => c[0].action)).toEqual([
      "submit",
      "status",
    ]);
    expect(JSON.parse(request.mock.calls[1][1].body)).toMatchObject({
      status: "accepted",
      job_id: "25",
    });
    expect(JSON.parse(request.mock.calls[2][1].body)).toMatchObject({
      status: "completed",
      job_id: "25",
    });
  }));

const office = {
  uri: "ipp://192.168.50.123:631/ipp/print",
  uuid: "urn:uuid:11111111-2222-3333-4444-555555555555",
  model: "EPSON WF-3720 Series",
  media: "na_letter_8.5x11in",
  supported: false,
  format: "unsupported",
};
const attributes = {
  "printer-uuid": office.uuid,
  "printer-make-and-model": office.model,
  "document-format-supported": "image/urf",
  "media-ready": office.media,
  "print-color-mode-supported": "monochrome",
  "sides-supported": "one-sided",
  "copies-supported": "1-99",
};
const profile =
  '*NickName: "EPSON WF-3720 Series, driverless, cups-filters 1.28"\n*ColorModel Gray/Grayscale: ""\n*PageSize Letter/Letter: ""\n';
it("recognizes a retained local driver even after its temporary alias is removed", async () =>
  fixture(async ({ workspace }) => {
    await mkdir(join(workspace, ".relay"), { recursive: true });
    const config = { printers: [] };
    expect(
      discoveredDevice(office.uri, attributes, workspace, config),
    ).toMatchObject({
      supported: false,
      reason: expect.stringContaining("PPD"),
    });
    await writeFile(join(workspace, ".relay", "office.ppd"), profile);
    expect(trustedPpd(workspace, config, office)).toBe(".relay/office.ppd");
    expect(
      discoveredDevice(office.uri, attributes, workspace, config),
    ).toMatchObject({ supported: true, format: "urf" });
    expect(
      trustedPpd(workspace, config, {
        ...office,
        model: "EPSON WF-3721 Series",
      }),
    ).toBeNull();
    await writeFile(
      join(workspace, ".relay", "other.ppd"),
      profile + "*Comment: different",
    );
    expect(trustedPpd(workspace, config, office)).toBeNull();
  }));
it("setup prefers verified IPPS and proves local rendering without printing", async () =>
  fixture(async ({ workspace }) => {
    await mkdir(join(workspace, ".relay"), { recursive: true });
    await writeFile(join(workspace, ".relay", "office.ppd"), profile);
    const command = vi.fn((args, _root, _run, config) => {
      if (args[0] === "inspect") return attributes;
      expect(config.printers[0].ppd).toBe(".relay/office.ppd");
      return { status: "validated" };
    });
    const config = { printers: [] };
    const verified = await setupPrinter(
      workspace,
      config,
      office,
      join(workspace, "test.pdf"),
      command,
    );
    expect(verified).toMatchObject({
      supported: true,
      format: "urf",
      uri: office.uri.replace("ipp:", "ipps:"),
    });
    expect(command.mock.calls.map((c) => c[0][0])).toEqual([
      "inspect",
      "check",
    ]);
    const wrong = await setupPrinter(
      workspace,
      config,
      office,
      join(workspace, "test.pdf"),
      () => ({
        ...attributes,
        "printer-uuid": "urn:uuid:99999999-2222-3333-4444-555555555555",
      }),
    );
    expect(wrong).toMatchObject({
      supported: false,
      reason: expect.stringContaining("identity"),
    });
    const invalid = await setupPrinter(
      workspace,
      config,
      office,
      join(workspace, "test.pdf"),
      (args) => {
        if (args[0] === "inspect") return attributes;
        throw Error("broken renderer");
      },
    );
    expect(invalid).toMatchObject({
      supported: false,
      reason: expect.stringContaining("preflight"),
    });
  }));
it("discovery prefers a supported endpoint over the same unsupported identity", async () =>
  fixture(async ({ workspace }) => {
    const command = (args) =>
      args[0] === "discover"
        ? [office.uri, office.uri.replace("ipp:", "ipps:")]
        : args[1].startsWith("ipps:")
          ? attributes
          : { ...attributes, "document-format-supported": "application/pdf" };
    const devices = await discover(workspace, { printers: [] }, command);
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ supported: true, format: "pdf" });
  }));
it("setup worker records readiness and never asks for print authorization", async () =>
  fixture(async ({ workspace, job }) => {
    const request = vi.fn(async () => ({}));
    const invoke = vi.fn(async () => office);
    await runPrinterJob(
      { ...job, kind: "setup", printer: office },
      request,
      vi.fn(),
      { workspace, invoke },
    );
    expect(invoke.mock.calls.map((c) => c[0].action)).toEqual(["setup"]);
    expect(JSON.parse(request.mock.calls[0][1].body)).toMatchObject({
      action: "setup",
      device: office,
    });
    expect(request).toHaveBeenCalledTimes(1);
  }));
it("keeps continuous tones unless line art was explicitly selected", () => {
  const pixels = Buffer.from([0, 152, 153, 255]);
  expect(imagePdf(pixels, 2, 2).toString("latin1")).toContain(
    "/BitsPerComponent 8",
  );
  expect(imagePdf(pixels, 2, 2, undefined, true).toString("latin1")).toContain(
    "/BitsPerComponent 1",
  );
});

it("retries only receipt metadata on lost acknowledgement", async () =>
  fixture(async ({ workspace, job, bytes }) => {
    const invoke = vi.fn(async (_, authorize) => {
      await authorize();
      return { status: "accepted", jobId: "42" };
    });
    const reports = [];
    await runPrinterJob(
      job,
      async (_, init) => {
        const data = JSON.parse(init.body);
        if (data.action === "begin") return { authorized: true };
        reports.push(data.status);
        throw Error("timeout");
      },
      async () => bytes,
      { workspace, invoke },
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(reports).toEqual(["accepted", "accepted"]);
  }));

it("uses a verified inline PNG once and rejects corrupt bytes before authorization", async () =>
  fixture(async ({ workspace, job, bytes }) => {
    const download = vi.fn(),
      request = vi.fn(async () => ({ authorized: true }));
    const invoke = vi.fn(async (op, authorize) => {
      if (authorize) await authorize();
      return {
        jobId: "17",
        status: op.action === "status" ? "completed" : "accepted",
      };
    });
    await runPrinterJob(
      { ...job, inline_png: Buffer.alloc(bytes.length).toString("base64") },
      request,
      download,
      { workspace, invoke },
    );
    expect(invoke).not.toHaveBeenCalled();
    expect(JSON.parse(request.mock.calls[0][1].body).status).toBe("failed");
    await runPrinterJob(
      { ...job, inline_png: bytes.toString("base64") },
      request,
      download,
      { workspace, invoke },
    );
    expect(invoke.mock.calls.map(([op]) => op.action)).toEqual([
      "submit",
      "status",
    ]);
    expect(download).not.toHaveBeenCalled();
  }));

it("reports a parallel input failure instead of the child termination", async () =>
  fixture(async ({ workspace, job }) => {
    job.printer = { media: "na_letter_8.5x11in", format: "urf-direct" };
    const request = vi.fn(async () => ({}));
    await runPrinterJob(job, request, async () => Buffer.from("bad"), {
      workspace,
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(request.mock.calls[0][1].body)).toMatchObject({
      status: "failed",
      message: "Printer attachment download, verification or staging failed",
    });
  }));

it.each([503, 409, 0])(
  "preserves the authorization outcome across the child boundary (%i)",
  async (status) =>
    fixture(async ({ workspace, job }) => {
      // Run the real fork and IPC protocol with local stand-ins for both tools.
      const bin = join(workspace, ".relay-print/usr/bin");
      await mkdir(bin, { recursive: true });
      await mkdir(join(workspace, ".relay-print/usr/lib"));
      await mkdir(join(workspace, ".relay-print/usr/share/ghostscript/10"), {
        recursive: true,
      });
      await writeFile(
        join(bin, "gs"),
        "#!/bin/sh\necho 'Processing pages 1 through 1.'\necho 'Page 1'\n",
        { mode: 0o700 },
      );
      await writeFile(
        join(bin, "ipptool"),
        `#!/bin/sh
echo "$*" >> "$0.calls"
cat <<'END'
RECEIVED: 240 bytes in response
 status-code = successful-ok (successful-ok)
 printer-uuid (uri) = urn:uuid:11111111-2222-3333-4444-555555555555
 printer-make-and-model (textWithoutLanguage) = Test
 printer-is-accepting-jobs (boolean) = true
 media-ready (keyword) = na_letter_8.5x11in
 document-format-supported (mimeMediaType) = application/pdf
 print-color-mode-supported (keyword) = monochrome
 sides-supported (keyword) = one-sided
 copies-supported (rangeOfInteger) = 1-99
 job-id (integer) = 42
 job-state (enum) = completed
END
`,
        { mode: 0o700 },
      );
      job.kind = "test";
      job.printer = {
        uri: "ipps://192.168.50.123:631/ipp/print",
        model: "Test",
        uuid: "urn:uuid:11111111-2222-3333-4444-555555555555",
        media: "na_letter_8.5x11in",
        format: "pdf",
      };
      let attempts = 0;
      const results = [];
      await runPrinterJob(
        job,
        async (_, init) => {
          const data = JSON.parse(init.body);
          if (data.action === "begin") {
            if (++attempts === 1)
              throw Object.assign(
                new Error(
                  status === 409
                    ? "Printer job is no longer available."
                    : status === 503
                      ? "Cannot authorize submission."
                      : "private detail",
                ),
                { httpStatus: status },
              );
            return { authorized: true };
          }
          results.push(data);
        },
        vi.fn(),
        { workspace },
      );
      expect(results[0]?.timings.begin_ms).toEqual(expect.any(Number));
      expect(attempts).toBe(status === 503 ? 2 : 1);
      const calls = await readFile(join(bin, "ipptool.calls"), "utf8");
      expect(calls.match(/Print-Job\.test/g) ?? []).toHaveLength(
        status === 503 ? 1 : 0,
      );
      if (status === 503)
        expect(results.map((r) => r.status)).toEqual(["accepted", "completed"]);
      else
        expect(results[0]).toMatchObject({
          status: "failed",
          message:
            status === 409
              ? "Printer job is no longer available."
              : "Relay could not authorize the print job",
        });
    }),
);
