import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  directResolution,
  rasterGeometry,
  LETTER,
  PHOTO,
  glossyPhotoReady,
  isLabelPrinter,
  labelReady,
  ROLL_62,
  rollRange,
  isContinuousRoll,
  mediaDimensions,
  fittedLength,
} from "./printer-media.mjs";

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function endpoint(uri) {
  requireValue(
    typeof uri === "string" && /^ipps?:\/\/[^\s@?#$]+$/.test(uri),
    "Expected a credential-free IPP URI",
  );
  const url = new URL(uri);
  requireValue(
    url.hostname && url.pathname.startsWith("/"),
    "Missing printer host or path",
  );
  return uri;
}

function select(printers, alias) {
  const matches = printers.filter(
    (p) => p.alias.toLowerCase() === alias.toLowerCase(),
  );
  requireValue(matches.length === 1, "Unknown or ambiguous printer alias");
  const p = matches[0];
  endpoint(p.uri);
  requireValue(
    /^urn:uuid:[a-f0-9-]{36}$/i.test(p.uuid) &&
      p.model &&
      /^[a-z0-9._-]+$/i.test(p.media ?? ""),
    "Missing or invalid printer identity or media",
  );
  return p;
}

// Only parse the response, never the echoed request in ipptool's verbose report.
function response(output) {
  const parts = output.split(/^\s*RECEIVED:.*$/m);
  requireValue(
    parts.length === 2 &&
      /^\s*status-code = successful-ok(?:\s|$)/m.test(parts[1]),
    "No exact successful-ok IPP response",
  );
  const attrs = {};
  for (const line of parts[1].split("\n")) {
    const match = /^\s*([a-z][a-z0-9-]*) \([^)]+\) = (.*)$/.exec(line);
    if (!match) continue;
    const [, name, value] = match;
    requireValue(!Object.hasOwn(attrs, name), "Ambiguous IPP response");
    attrs[name] = value.trim();
  }
  return attrs;
}

const requested = [
  "printer-uuid",
  "printer-make-and-model",
  "printer-is-accepting-jobs",
  "media-ready",
  "media-col-ready",
  "media-col-supported",
  "media-supported",
  "document-format-supported",
  "print-color-mode-supported",
  "sides-supported",
  "copies-supported",
  "urf-supported",
];

export function jobOptions(p, attrs, cached = false, rollLength) {
  requireValue(
    attrs["printer-uuid"] === p.uuid &&
      attrs["printer-make-and-model"] === p.model,
    "Printer identity mismatch",
  );
  requireValue(
    cached || attrs["printer-is-accepting-jobs"] === "true",
    "Printer not accepting jobs",
  );
  const photo = p.media === PHOTO;
  const format = p.ppd || p.directDpi ? "image/urf" : "application/pdf";
  if (p.directDpi)
    requireValue(
      directResolution(attrs, p.media, p.directDpi) === p.directDpi &&
        rasterGeometry(p.media, p.directDpi),
      "Advertised raster resolution or media changed; recheck setup",
    );
  if (photo)
    requireValue(
      p.directDpi &&
        !p.ppd &&
        !isLabelPrinter(p.model) &&
        glossyPhotoReady(attrs),
      "Expected loaded 5 × 7 glossy photo paper",
    );
  else if (p.media !== LETTER)
    requireValue(
      isLabelPrinter(p.model) && p.directDpi && labelReady(p.media, attrs),
      "Unsupported label print path",
    );
  for (const [key, value] of [
    ...(cached || (!photo && p.media !== LETTER)
      ? []
      : [["media-ready", p.media]]),
    ["document-format-supported", format],
    ["print-color-mode-supported", photo ? "color" : "monochrome"],
    ["sides-supported", "one-sided"],
  ])
    requireValue(
      attrs[key]?.split(/,\s*/).includes(value),
      "Missing " + key + " value " + value,
    );
  requireValue(
    /^1(-[1-9]\d*)?$/.test(attrs["copies-supported"]),
    "Cannot verify one copy",
  );
  if (rollLength !== undefined)
    requireValue(
      labelReady(p.media, attrs, rollLength),
      "Label length outside supported roll range",
    );
  return optionsFor(p, format, photo, attrs, rollLength);
}

function optionsFor(p, format, photo, attrs, rollLength) {
  const roll = isContinuousRoll(p.media) ? mediaDimensions(p.media) : null;
  const margins = !roll
    ? ""
    : ["top", "bottom", "left", "right"]
        .map((side, i) => {
          const key = "media-" + side + "-margin";
          const value = attrs["media-col-ready"]?.match(
            new RegExp(key + "=([0-9]+)(?=[ ,}])"),
          )?.[1];
          const fallback =
            roll?.widthMm === 62 ? (i < 2 ? 303 : 154) : undefined;
          return value || fallback
            ? ` MEMBER integer ${key} ${value ?? fallback}`
            : "";
        })
        .filter(Boolean)
        .join("\n");

  const mediaOption = photo
    ? `ATTR collection media-col {
 MEMBER collection media-size {
  MEMBER integer x-dimension 12700
  MEMBER integer y-dimension 17780
 }
 MEMBER keyword media-type photographic-glossy
 }`
    : roll
      ? `ATTR collection media-col {
 MEMBER collection media-size {
  MEMBER integer x-dimension ${Math.round(roll.widthMm * 100)}
  MEMBER integer y-dimension ${rollLength ?? Math.round(roll.heightMm * 100)}
 }
 MEMBER keyword media-source main
 MEMBER keyword media-type roll
${margins}
 }`
      : "ATTR keyword media " + p.media;
  return `ATTR mimeMediaType document-format ${format}
 ATTR boolean ipp-attribute-fidelity true
 GROUP job-attributes-tag
 ATTR keyword print-color-mode ${photo ? "color" : "monochrome"}
 ATTR integer copies 1
 ATTR keyword sides one-sided
 ${mediaOption}`;
}

function workspaceFile(root, path) {
  const file = realpathSync(resolve(root, path));
  requireValue(
    file.startsWith(root + sep) && statSync(file).isFile(),
    "Expected a workspace file",
  );
  return file;
}

function toolEnvironment(root, bundle) {
  const env = { ...process.env, LC_ALL: "C" };
  if (bundle) {
    const base = join(root, ".relay-print/usr");
    env.PATH = join(base, "bin") + ":" + env.PATH;
    env.LD_LIBRARY_PATH = readdirSync(join(base, "lib"))
      .filter((d) => d.endsWith("-linux-gnu"))
      .map((d) => join(base, "lib", d))
      .join(":");
  }
  return env;
}

// The same Ghostscript installation used by the raster pipeline also checks PDF
// syntax and interprets every page without producing output.
function ghostscriptEnvironment(root, env, bundle) {
  if (bundle) {
    const base = join(root, ".relay-print/usr");
    const gs = join(base, "share/ghostscript");
    const versions = readdirSync(gs);
    requireValue(
      versions.length === 1,
      "Expected one bundled Ghostscript version",
    );
    const lib = join(gs, versions[0]);
    env.GS_LIB = ["Resource/Init", "lib", "Resource/Font"]
      .map((d) => join(lib, d))
      .concat(join(base, "share/fonts/type1/urw-base35"))
      .join(":");
  }
}

// Ask the existing nullpage pass for the effective page size in points.
// EndPage reason 2 is device teardown, not an output page. Keep IPP units
// (hundredths of a millimetre) all the way through validation and submission.
const measurePage =
  "<< /EndPage { exch pop 2 ne dup { (RelayPage ) print currentpagedevice /PageSize get == } if } bind >> setpagedevice";
function labelLength(output, range) {
  const sizes = [...output.matchAll(/^RelayPage (.*)$/gm)];
  const size =
    sizes.length === 1 && /^\[([0-9.]+) ([0-9.]+)\]$/.exec(sizes[0][1]);
  const width = (Number(size?.[1]) * 2540) / 72;
  const length = Math.round((Number(size?.[2]) * 2540) / 72);
  requireValue(
    Number.isFinite(width) &&
      width > 0 &&
      Number.isSafeInteger(length) &&
      length > 0,
    "Cannot verify label page size",
  );
  // Accept PDF generators that round the page width to whole points.
  if (Math.abs(width - (range?.widthMm ?? 62) * 100) <= 20) return length;
  // Old registrations keep their existing 50 mm fallback until setup.
  return range
    ? Math.round(
        fittedLength(range, width, (Number(size[2]) * 2540) / 72) * 100,
      )
    : 5000;
}

function validatePdf(pdf, env, run, media) {
  const range = rollRange(media);
  const roll = media === ROLL_62 || range;
  const fd = openSync(pdf, "r");
  try {
    const header = Buffer.alloc(5);
    readSync(fd, header);
    requireValue(header.toString() === "%PDF-", "Expected PDF input");
  } finally {
    closeSync(fd);
  }
  let output;
  try {
    output = run(
      "gs",
      [
        "-dSAFER",
        "-dBATCH",
        "-dNOPAUSE",
        "-dPDFSTOPONERROR",
        "-dPDFSTOPONWARNING",
        "-sDEVICE=nullpage",
        ...(range ? ["-dUseCropBox"] : []),
        ...(roll ? ["-c", measurePage] : []),
        "-f",
        pdf,
      ],
      {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 120000,
      },
    );
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Ghostscript is required");
    throw new Error("PDF validation failed");
  }
  const pageRange = /^Processing pages 1 through ([1-9]\d*)\.\s*$/m.exec(
    output,
  );
  const pages = [...output.matchAll(/^Page ([1-9]\d*)\s*$/gm)];
  requireValue(
    pageRange &&
      Number(pageRange[1]) === pages.length &&
      pages.every((page, index) => Number(page[1]) === index + 1),
    "Cannot verify PDF page count",
  );
  return {
    pages: pages.length,
    rollLength: roll ? labelLength(output, range) : undefined,
  };
}

// Apple Raster has a 12-byte file header, 32-byte page headers, then
// row-repeated PackBits data. Walk the encoded stream without expanding
// pixels or loading the entire raster into memory.
export function validateRaster(
  fd,
  size,
  expectedPages,
  geometry,
  photo = false,
) {
  let offset = 0;
  const cache = Buffer.alloc(64 * 1024);
  let cacheStart = -1;
  let cacheLength = 0;
  function reserve(length) {
    requireValue(offset + length <= size, "Truncated URF output");
    const start = offset;
    offset += length;
    return start;
  }
  function readHeader(length) {
    const header = Buffer.alloc(length);
    requireValue(
      readSync(fd, header, 0, length, reserve(length)) === length,
      "Truncated URF output",
    );
    return header;
  }
  function byte() {
    const pos = reserve(1);
    if (pos < cacheStart || pos >= cacheStart + cacheLength) {
      cacheStart = pos;
      cacheLength = readSync(fd, cache, 0, cache.length, pos);
      requireValue(cacheLength > 0, "Truncated URF output");
    }
    return cache[pos - cacheStart];
  }
  const file = readHeader(12);
  requireValue(
    file.subarray(0, 8).equals(Buffer.from("UNIRAST\0")),
    "Expected URF output",
  );
  const declaredPages = file.readUInt32BE(8);
  // CUPS can emit zero or an unknown count; the PDF count remains authoritative.
  requireValue(
    declaredPages === 0 ||
      declaredPages === 0xffffffff ||
      declaredPages === expectedPages,
    "URF page count mismatch",
  );
  for (let page = 0; page < expectedPages; page++) {
    const h = readHeader(32);
    if (photo)
      requireValue(h[0] === 24 && h[1] === 1, "Expected sRGB URF output");
    else
      requireValue(h[0] === 8 && h[1] === 0, "Expected grayscale URF output");
    const width = h.readUInt32BE(12);
    const height = h.readUInt32BE(16);
    requireValue(width > 0 && height > 0, "Invalid URF dimensions");
    if (geometry)
      requireValue(
        width === geometry.width &&
          height === geometry.height &&
          h.readUInt32BE(20) === geometry.dpi &&
          h[2] === 1,
        "Raster size, resolution or simplex mismatch",
      );
    let rows = 0;
    while (rows < height) {
      rows += byte() + 1;
      requireValue(rows <= height, "Invalid URF row repeat");
      let pixels = 0;
      while (pixels < width) {
        const control = byte();
        // 128 clears the rest of the row; other controls encode a
        // repeated pixel (0-127) or a literal run (129-255).
        if (control === 128) break;
        const count = control < 128 ? control + 1 : 257 - control;
        pixels += count;
        requireValue(pixels <= width, "Invalid URF pixel run");
        reserve((control < 128 ? 1 : count) * (photo ? 3 : 1));
      }
    }
  }
  requireValue(offset === size, "URF page count mismatch or trailing data");
}

function render(root, dir, p, pdf, pages, env, bundle, run) {
  const base = bundle ? join(root, ".relay-print/usr") : "/usr";
  requireValue(
    /^[a-z0-9._-]+$/i.test(p.pageSize ?? ""),
    "Missing or invalid PPD pageSize",
  );
  const filters = join(base, "lib/cups/filter");
  const out = join(dir, "page.urf");
  const fd = openSync(out, "wx+", 0o600);
  try {
    run(
      "bash",
      [
        "-o",
        "pipefail",
        "-c",
        `
      args=(1 relay document 1 "$2")
      "$1/pdftopdf" "\${args[@]}" "$3" | "$1/gstoraster" "\${args[@]}" | "$1/rastertopwg" "\${args[@]}"
    `,
        "render",
        filters,
        "PageSize=" + p.pageSize + " fit-to-page ColorModel=Gray",
        pdf,
      ],
      {
        env: {
          ...env,
          PPD: workspaceFile(root, p.ppd),
          TMPDIR: dir,
          FINAL_CONTENT_TYPE: "image/urf",
          CONTENT_TYPE: "application/vnd.cups-pdf",
        },
        stdio: ["ignore", fd, "pipe"],
        timeout: 120000,
      },
    );
    validateRaster(fd, statSync(out).size, pages);
    return out;
  } finally {
    closeSync(fd);
  }
}

// No printer-supplied executable profile or PPD. A bounded, fixed local
// Ghostscript device emits standard 8-bit sGray or 24-bit sRGB Apple Raster directly.
export function renderDirect(dir, p, pdf, pages, env, run, rollLength) {
  const geometry = rasterGeometry(p.media, p.directDpi, rollLength);
  requireValue(
    geometry && (p.media === LETTER || pages === 1),
    "Labels and photos require exactly one page",
  );
  requireValue(
    geometry.width * geometry.height * pages <= 160_000_000,
    "Raster exceeds native pixel limit",
  );
  const out = join(dir, "direct.urf");
  run(
    "gs",
    [
      "-dSAFER",
      "-dBATCH",
      "-dNOPAUSE",
      "-dPDFSTOPONERROR",
      "-dPDFSTOPONWARNING",
      "-dFIXEDMEDIA",
      "-dPDFFitPage",
      ...(rollRange(p.media) ? ["-dUseCropBox"] : []),
      "-sDEVICE=urf",
      p.media === PHOTO ? "-dcupsColorSpace=19" : "-dcupsColorSpace=18",
      "-dcupsBitsPerColor=8",
      "-dDuplex=false",
      "-r" + geometry.dpi,
      "-g" + geometry.width + "x" + geometry.height,
      "-sOutputFile=" + out,
      "-f",
      pdf,
    ],
    {
      env: { ...env, TMPDIR: dir },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120000,
    },
  );
  const fd = openSync(out, "r");
  try {
    const size = statSync(out).size;
    requireValue(size <= 180_000_000, "Raster exceeds output limit");
    validateRaster(fd, size, pages, geometry, p.media === PHOTO);
  } finally {
    closeSync(fd);
  }
  return out;
}

export function printCommand(
  args,
  root = realpathSync("."),
  run = execFileSync,
  configuration,
) {
  const [action, target, path] = args;
  // Agent tasks must never resolve aliases from a separate workspace file.
  // Native jobs supply the database snapshot and authorization callback.
  if (!configuration && process.env.RELAY_AGENT_TASK === "1")
    throw new Error(
      "Use get_printers and print_document through Relay. Local printer discovery is disabled for agent tasks.",
    );
  const config = join(root, ".relay/printers.json");
  const { bundle = false, printers = [] } =
    configuration ??
    (existsSync(config)
      ? JSON.parse(readFileSync(workspaceFile(root, config), "utf8"))
      : {});
  const env = toolEnvironment(root, bundle);
  const opts = {
    env,
    encoding: "utf8",
    timeout: 20000,
    stdio: ["ignore", "pipe", "pipe"],
  };
  if (action === "discover" && args.length === 1) {
    const found = run(
      "ippfind",
      ["-T", "5", "_ipp._tcp", "_ipps._tcp", "--print"],
      opts,
    );
    return [
      ...new Set(found.trim().split(/\s+/).filter(Boolean).map(endpoint)),
    ];
  }
  const preflight =
    action === "validate-letter" &&
    args.length === 2 &&
    configuration?.registeredLetter === true;
  const inspect = action === "inspect" && args.length === 2;
  const status =
    action === "status" && args.length === 3 && /^[1-9]\d{0,15}$/.test(path);
  requireValue(
    preflight ||
      inspect ||
      status ||
      (["check", "--print"].includes(action) && args.length === 3),
    "Use discover, inspect URI, check ALIAS PDF or --print ALIAS PDF",
  );
  const p = inspect ? { uri: endpoint(target) } : select(printers, target);
  if (p.media === PHOTO)
    requireValue(
      configuration?.photo === true,
      "Use an explicit native photo job",
    );
  const scratch = join(root, ".relay");
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  requireValue(
    realpathSync(scratch) === scratch,
    "Expected local .relay directory",
  );
  const dir = mkdtempSync(join(scratch, "ipp-"));
  let deferred = false;
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  const timings = {};
  const timed = (key, fn) => {
    const start = performance.now();
    try {
      return fn();
    } finally {
      timings[key] = Math.round(performance.now() - start);
    }
  };
  try {
    function request(operation, attributes, file) {
      const test = join(dir, operation + ".test");
      writeFileSync(
        test,
        `{
 OPERATION ${operation}
 GROUP operation-attributes-tag
 ATTR charset attributes-charset utf-8
 ATTR language attributes-natural-language en
 ATTR uri printer-uri $uri
 ATTR name requesting-user-name relay
 ${attributes}
 ${file ? "FILE $filename" : ""}
 STATUS successful-ok
}
`,
      );
      const flags = file ? ["-f", file] : [];
      return response(
        run(
          "ipptool",
          ["-T", file ? "120" : "8", "-tv", ...flags, p.uri, test],
          { ...opts, timeout: file ? 130000 : 20000 },
        ),
      );
    }
    const inspectDevice = () =>
      request(
        "Get-Printer-Attributes",
        "ATTR keyword requested-attributes " + requested.join(","),
      );
    // A registered W8 profile determines the fixed Validate-Job attributes.
    // Only the final live check can permit transmission of the document.
    if (preflight) {
      requireValue(
        p.media === LETTER && !p.ppd && rasterGeometry(LETTER, p.directDpi),
        "Invalid Letter profile",
      );
      const options = optionsFor(p, "image/urf", false);
      request("Validate-Job", options);
      return options;
    }
    const validated =
      action === "--print" &&
      configuration?.authorize &&
      configuration.registeredLetter &&
      configuration.imageRaster &&
      p.media === LETTER &&
      !p.ppd &&
      rasterGeometry(LETTER, p.directDpi) &&
      configuration.validatedOptions === optionsFor(p, "image/urf", false);
    const early =
      configuration?.authorize &&
      p.media === LETTER &&
      p.directDpi &&
      configuration.initial;
    const attrs = validated
      ? null
      : early || timed("capabilities_ms", inspectDevice);
    if (validated) timings.validate_job_ms = configuration.validationMs;
    if (early) timings.capabilities_ms = configuration.lookupMs;
    if (inspect) return attrs;
    if (status) {
      requireValue(
        attrs["printer-uuid"] === p.uuid &&
          attrs["printer-make-and-model"] === p.model,
        "Printer identity mismatch",
      );
      const job = request(
        "Get-Job-Attributes",
        "ATTR integer job-id " +
          path +
          "\n ATTR keyword requested-attributes job-id,job-state,job-impressions-completed",
      );
      requireValue(job["job-id"] === path, "Job identity mismatch");
      const state = job["job-state"];
      return {
        status:
          state === "completed" || state === "9"
            ? "completed"
            : ["canceled", "aborted", "7", "8"].includes(state)
              ? "failed"
              : "accepted",
        jobId: path,
      };
    }
    let rollLength;
    let options = validated
      ? configuration.validatedOptions
      : jobOptions(p, attrs, !!early && configuration.cached === true);
    let file;
    if (configuration?.imageRaster) {
      requireValue(
        p.media === LETTER &&
          p.directDpi &&
          configuration.authorize &&
          Buffer.isBuffer(configuration.imageRaster),
        "Unexpected image raster",
      );
      file = timed("render_ms", () => {
        const raster = join(dir, "image.urf");
        writeFileSync(raster, configuration.imageRaster, {
          mode: 0o600,
          flag: "wx",
        });
        const fd = openSync(raster, "r");
        try {
          validateRaster(
            fd,
            configuration.imageRaster.length,
            1,
            rasterGeometry(p.media, p.directDpi),
          );
        } finally {
          closeSync(fd);
        }
        return raster;
      });
      if (!validated)
        timed("validate_job_ms", () => request("Validate-Job", options));
    } else {
      const pdf = workspaceFile(root, path);
      ghostscriptEnvironment(root, env, bundle);
      const measured = timed("pdf_validation_ms", () =>
        validatePdf(pdf, { ...env, TMPDIR: dir }, run, p.media),
      );
      const { pages } = measured;
      rollLength = measured.rollLength;
      if (rollLength !== undefined)
        options = jobOptions(p, attrs, false, rollLength);
      if (configuration?.maxPages)
        requireValue(
          pages <= configuration.maxPages,
          "Document exceeds the native print page limit",
        );
      timed("validate_job_ms", () => request("Validate-Job", options));
      file = timed("render_ms", () =>
        p.directDpi
          ? renderDirect(dir, p, pdf, pages, env, run, rollLength)
          : p.ppd
            ? render(root, dir, p, pdf, pages, env, bundle, run)
            : pdf,
      );
    }
    const details = {
      printer: p.alias,
      media: p.media,
      mode: p.media === PHOTO ? "color" : "monochrome",
      copies: 1,
      sides: "one-sided",
    };
    if (action === "check") return { ...details, status: "validated" };
    const submit = () => {
      try {
        const receipt = timed("submit_ms", () =>
          request("Print-Job", options, file),
        );
        const id = receipt["job-id"];
        requireValue(/^[1-9]\d*$/.test(id), "Missing job ID");
        return {
          ...details,
          status: "accepted",
          jobId: id,
          ...(configuration?.authorize ? { timings } : {}),
        };
      } catch {
        throw new Error(
          "Submission uncertain. Do not retry. Check printer job history.",
        );
      }
    };
    if (configuration?.authorize) {
      // Keep the validated artifact private in this process across the DB gate.
      // Always refresh physical identity and stock immediately before sending.
      const pending = Promise.resolve()
        .then(() => configuration.authorize())
        .then((ok) => {
          requireValue(ok === true, "Print authorization unavailable");
          const fresh = timed("recheck_ms", inspectDevice);
          requireValue(
            jobOptions(p, fresh, false, rollLength) === options,
            "Printer options changed",
          );
          const receipt = submit();
          if (early) receipt.stable = fresh;
          return receipt;
        })
        .finally(cleanup);
      deferred = true;
      return pending;
    }
    return submit();
  } finally {
    if (!deferred) cleanup();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    console.log(JSON.stringify(printCommand(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(
      error.code
        ? "Print tool or file failed (" + error.code + "). Check local setup."
        : error.message,
    );
    process.exitCode = 1;
  }
}
