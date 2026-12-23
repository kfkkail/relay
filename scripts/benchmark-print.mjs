// Offline only. Isolate PATH so even a missing stub cannot run real ipptool.
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import sharp from "sharp";
import { testPdf } from "../worker/native-printer-child.mjs";
import { runPrinterJob } from "../worker/native-printers.mjs";

const gs = realpathSync(
  execFileSync("which", ["gs"], { encoding: "utf8" }).trim(),
);
const workspace = mkdtempSync(join(process.cwd(), ".print-benchmark-"));
const printer = {
  alias: "Fixture",
  uri: "ipp://192.168.255.254:631/ipp/print",
  uuid: "urn:uuid:" + randomUUID(),
  model: "Fixture",
  format: "urf-direct",
  dpi: 300,
  media: "na_letter_8.5x11in",
};
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
try {
  writeFileSync(
    join(workspace, "gs"),
    "#!/bin/sh\n" +
      (process.env.GS_LIB
        ? "export GS_LIB=" + quote(process.env.GS_LIB) + "\n"
        : "") +
      "exec " +
      quote(gs) +
      ' "$@"\n',
    { mode: 0o700 },
  );
  const trace = join(workspace, "trace");
  writeFileSync(
    join(workspace, "ipptool"),
    `#!/bin/sh
for last do :; done
echo RECEIVED:
echo 'status-code = successful-ok'
while read -r key op; do
 if [ "$key" = OPERATION ]; then
 case "$op" in
 Get-Printer-Attributes)
 echo 'printer-uuid (uri) = ${printer.uuid}
printer-make-and-model (text) = Fixture
printer-is-accepting-jobs (boolean) = true
media-ready (keyword) = ${printer.media}
document-format-supported (mimeMediaType) = image/urf
print-color-mode-supported (keyword) = monochrome
sides-supported (keyword) = one-sided
copies-supported (rangeOfInteger) = 1-99
urf-supported (keyword) = W8,RS300' ;;
 Validate-Job) ;;
 Print-Job) /bin/date +%s%3N >> ${quote(trace)}
 echo 'job-id (integer) = 17' ;;
 Get-Job-Attributes) echo 'job-id (integer) = 17
job-state (enum) = completed' ;;
 *) exit 1 ;;
 esac
 exit 0
 fi
done < "$last"
exit 1
`,
    { mode: 0o700 },
  );
  process.env.PATH = workspace;
  const png = await sharp(
    Buffer.from(
      `<svg width="1700" height="2200" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="white"/>${Array.from({ length: 100 }, (_, i) => `<circle cx="${90 + (i % 10) * 165}" cy="${120 + Math.floor(i / 10) * 210}" r="75" fill="none" stroke="black" stroke-width="5"/>`).join("")}</svg>`,
    ),
  )
    .png()
    .toBuffer();
  for (const [mime_type, bytes] of [
    ["image/png", png],
    ["application/pdf", testPdf()],
  ]) {
    const samples = [];
    for (let i = 0; i < 5; i++) {
      writeFileSync(trace, "");
      const start = Date.now();
      let receipt;
      await runPrinterJob(
        {
          id: randomUUID(),
          kind: "print",
          printer,
          file: {
            mime_type,
            byte_size: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        },
        async (_, init) => {
          const body = JSON.parse(init.body);
          if (body.action === "begin") return { authorized: true };
          receipt = body;
        },
        async () => bytes,
        { workspace },
      );
      const stamp = readFileSync(trace, "utf8").trim();
      if (receipt?.status !== "completed" || !/^\d+$/.test(stamp))
        throw Error(JSON.stringify(receipt));
      samples.push(Number(stamp) - start);
    }
    console.log(
      JSON.stringify({
        mime_type,
        bytes: bytes.length,
        samples,
        median_ms: [...samples].sort((a, b) => a - b)[2],
      }),
    );
  }
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
