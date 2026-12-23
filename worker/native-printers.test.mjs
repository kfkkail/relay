import { it, expect, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { runPrinterJob } from "./native-printers.mjs";
import {
  localEndpoint,
  imagePdf,
  testPdf,
  discoveredDevice,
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
it("renders a single letter grayscale PDF and does not register unsupported printers", () => {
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
    const invoke = vi.fn(async () => ({ status: "validated" }));
    const request = vi.fn(async (_url, init) => {
      if (JSON.parse(init.body).action === "begin") throw new Error("timeout");
      return {};
    });
    await runPrinterJob(job, request, async () => bytes, { workspace, invoke });
    expect(invoke.mock.calls.map((c) => c[0].action)).toEqual(["prepare"]);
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
    const invoke = vi.fn(async (op) => {
      if (op.action === "print") throw new Error("timeout");
      return { status: "validated" };
    });
    const request = vi.fn(async () => ({ authorized: true }));
    await runPrinterJob(job, request, async () => bytes, { workspace, invoke });
    expect(invoke.mock.calls.map((c) => c[0].action)).toEqual([
      "prepare",
      "print",
    ]);
    expect(JSON.parse(request.mock.calls[1][1].body)).toMatchObject({
      status: "uncertain",
    });
  }));
it("records confirmed job ID without involving Codex", async () =>
  fixture(async ({ workspace, job, bytes }) => {
    const invoke = vi.fn(async (op) => ({
      status:
        op.action === "status"
          ? "completed"
          : op.action === "print"
            ? "accepted"
            : "validated",
      jobId: "25",
    }));
    const request = vi.fn(async () => ({ authorized: true }));
    await runPrinterJob(job, request, async () => bytes, { workspace, invoke });
    expect(invoke.mock.calls.map((c) => c[0].action)).toEqual([
      "prepare",
      "print",
      "status",
    ]);
    expect(JSON.parse(request.mock.calls[1][1].body)).toMatchObject({
      status: "completed",
      job_id: "25",
    });
  }));
