// Child process isolates blocking print utilities from the worker scheduler.
import {
  readFileSync,
  readdirSync,
  existsSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, relative, sep } from "node:path";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { deflateSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { imageUrf } from "./image-urf.mjs";
import { printCommand } from "./print.mjs";

import {
  LETTER as media,
  PHOTO,
  glossyPhotoReady,
  isLabelPrinter,
  loadedLabelMedia,
  mediaDimensions,
  rollRange,
  fittedLength,
  directResolution,
} from "./printer-media.mjs";
const uuid = /^urn:uuid:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const includes = (attrs, key, value) =>
  attrs[key]?.split(/,\s*/).includes(value);
export function privateIPv4(s) {
  if (isIP(s) !== 4) return false;
  const [a, b] = s.split(".").map(Number);
  return (
    a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}
export async function localEndpoint(value, resolveHost = lookup) {
  const u = new URL(value);
  if (
    !["ipp:", "ipps:"].includes(u.protocol) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !/^\/[A-Za-z0-9._~/%-]+$/.test(u.pathname) ||
    (u.port && u.port !== "631")
  )
    throw new Error("Unsupported local IPP endpoint");
  const records = isIP(u.hostname)
    ? [{ address: u.hostname }]
    : await resolveHost(u.hostname, { all: true, family: 4 });
  if (!records.length || records.some((r) => !privateIPv4(r.address)))
    throw new Error("Printer is not a private IPv4 endpoint");
  // Pin the resolved address; do not let DNS change between inspection and submission.
  return u.protocol + "//" + records[0].address + ":631" + u.pathname;
}
function readConfig(root) {
  const file = join(root, ".relay/printers.json");
  const config =
    existsSync(file) && realpathSync(file) === file
      ? JSON.parse(readFileSync(file, "utf8"))
      : {};
  return {
    ...config,
    bundle:
      config.bundle === true ||
      (config.bundle === undefined &&
        existsSync(join(root, ".relay-print/usr/bin/ipptool")) &&
        existsSync(join(root, ".relay-print/usr/bin/gs"))),
    printers: Array.isArray(config.printers) ? config.printers : [],
  };
}
function localFile(root, p) {
  try {
    const file = realpathSync(resolve(root, p));
    return file.startsWith(root + sep) && statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}
function normalize(s) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/series$/, "");
}
function matchesProfile(root, path, device, explicit = false) {
  const file = localFile(root, path);
  if (
    !file ||
    (!explicit && file !== resolve(root, path)) ||
    statSync(file).size > 2 * 1024 * 1024
  )
    return null;
  const content = readFileSync(file, "utf8");
  const models = [
    ...content.matchAll(/^\*(?:ModelName|NickName):\s*"([^"]+)"/gm),
  ]
    .map((x) =>
      x[1].replace(/,\s*(?:driverless|IPP Everywhere|AirPrint)(?:\b.*)?$/i, ""),
    )
    .map(normalize);
  return (explicit || models.includes(normalize(device.model))) &&
    /^\*ColorModel\s+Gray\b/m.test(content) &&
    /^\*PageSize\s+Letter\b/m.test(content)
    ? file
    : null;
}
export function trustedPpd(root, config, device) {
  // The previous print task may remove its temporary alias but leave the
  // provisioned PPD. Inspect known workspace locations, not arbitrary paths.
  const old = config.printers.find(
    (p) =>
      p.uuid === device.uuid &&
      p.model === device.model &&
      p.ppd &&
      p.pageSize === "Letter",
  );
  if (old && matchesProfile(root, old.ppd, device, true)) return old.ppd;
  const paths = [
    ".relay",
    ".relay/ppd",
    ".relay/print",
    ".relay/print/ppd",
    ".relay-print",
    ".relay-print/ppd",
    ".relay-print/etc/cups/ppd",
  ];
  const matches = new Set();
  for (const path of paths) {
    const dir = join(root, path);
    try {
      if (realpathSync(dir) !== dir) continue;
      for (const p of readdirSync(dir)
        .filter((p) => p.endsWith(".ppd"))
        .slice(0, 64)) {
        const match = matchesProfile(root, join(dir, p), device);
        if (match) matches.add(match);
      }
    } catch {
      /* directory not provisioned */
    }
  }
  // Duplicate copies of precisely the same local profile are not ambiguous.
  const files = [...matches];
  if (
    files.length &&
    files.every((p) => readFileSync(p).equals(readFileSync(files[0])))
  )
    return relative(root, files[0]);
  return null;
}
export function discoveredDevice(uri, attrs, root, config) {
  const device = {
    uri,
    uuid: attrs["printer-uuid"],
    model: attrs["printer-make-and-model"],
    media,
  };
  if (
    !uuid.test(device.uuid ?? "") ||
    typeof device.model !== "string" ||
    !device.model ||
    device.model.length > 255
  )
    return null;
  const label = isLabelPrinter(device.model);
  if (!label && attrs["media-ready"] === PHOTO) {
    const dpi = directResolution(attrs, PHOTO);
    const reason = !glossyPhotoReady(attrs)
      ? "Load 5 × 7 glossy photo paper and confirm the paper settings."
      : !dpi ||
          !includes(attrs, "document-format-supported", "image/urf") ||
          !includes(attrs, "print-color-mode-supported", "color")
        ? "Color printing requires sRGB Apple Raster support."
        : !includes(attrs, "sides-supported", "one-sided") ||
            !/^1(-[1-9]\d*)?$/.test(attrs["copies-supported"])
          ? "One-sided, single-copy printing required."
          : null;
    return {
      ...device,
      media: PHOTO,
      ...(dpi ? { format: "urf-direct", dpi } : { format: "unsupported" }),
      supported: !reason,
      ...(reason ? { reason } : {}),
    };
  }
  const loaded = label ? loadedLabelMedia(attrs) : media;
  if (loaded) device.media = loaded;
  const urf = includes(attrs, "document-format-supported", "image/urf");
  const dpi = urf ? directResolution(attrs) : null;
  const format =
    !label && includes(attrs, "document-format-supported", "application/pdf")
      ? "pdf"
      : !dpi && !label && urf && trustedPpd(root, config, device)
        ? "urf"
        : dpi
          ? "urf-direct"
          : "unsupported";
  const reason =
    label && !loaded
      ? "No unambiguous compatible loaded label or continuous roll was reported. Check the roll and run setup again."
      : label && !dpi
        ? "The label printer did not advertise compatible grayscale Apple Raster and resolution."
        : !includes(attrs, "document-format-supported", "application/pdf") &&
            !urf
          ? "Printer does not advertise PDF or Apple Raster."
          : !label &&
              attrs["media-supported"] &&
              !includes(attrs, "media-supported", media)
            ? "Printer does not support Letter paper."
            : !label && !includes(attrs, "media-ready", device.media)
              ? "The configured paper or label is not reported as loaded."
              : !includes(attrs, "print-color-mode-supported", "monochrome")
                ? "Printer does not advertise monochrome mode."
                : !includes(attrs, "sides-supported", "one-sided") ||
                    !/^1(-[1-9]\d*)?$/.test(attrs["copies-supported"])
                  ? "Printer does not advertise one-sided, single-copy printing."
                  : format === "unsupported"
                    ? "No matching local PPD or supported direct grayscale raster format."
                    : null;
  return {
    ...device,
    format,
    ...(format === "urf-direct" ? { dpi } : {}),
    supported: !reason,
    ...(reason ? { reason } : {}),
  };
}
export async function discover(
  root,
  config,
  command = printCommand,
  pin = localEndpoint,
) {
  let found = [];
  try {
    found = command(["discover"], root, undefined, config);
  } catch {
    /* trusted existing local configs can still be inspected */
  }
  const endpoints = [
    ...new Set([...found, ...config.printers.map((p) => p.uri)]),
  ]
    .sort(
      (a, b) => Number(b.startsWith("ipps:")) - Number(a.startsWith("ipps:")),
    )
    .slice(0, 12);
  const devices = [];
  for (const endpoint of endpoints) {
    try {
      const uri = await pin(endpoint);
      const device = discoveredDevice(
        uri,
        command(["inspect", uri], root, undefined, config),
        root,
        config,
      );
      if (device) {
        const i = devices.findIndex((p) => p.uuid === device.uuid);
        if (i === -1) devices.push(device);
        else if (!devices[i].supported && device.supported) devices[i] = device;
      }
    } catch {
      /* no usable printer at this endpoint */
    }
  }
  return devices;
}
function pdfObjects(objects) {
  const chunks = [Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1")];
  let offset = chunks[0].length;
  const offsets = [];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(offset);
    const item = Buffer.concat([
      Buffer.from(i + 1 + " 0 obj\n"),
      Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i]),
      Buffer.from("\nendobj\n"),
    ]);
    chunks.push(item);
    offset += item.length;
  }
  chunks.push(
    Buffer.from(
      "xref\n0 " +
        (objects.length + 1) +
        "\n0000000000 65535 f \n" +
        offsets
          .map((x) => String(x).padStart(10, "0") + " 00000 n \n")
          .join("") +
        "trailer\n<< /Size " +
        (objects.length + 1) +
        " /Root 1 0 R >>\nstartxref\n" +
        offset +
        "\n%%EOF\n",
    ),
  );
  return Buffer.concat(chunks);
}
function stream(attrs, bytes) {
  return Buffer.concat([
    Buffer.from("<< " + attrs + " /Length " + bytes.length + " >>\nstream\n"),
    bytes,
    Buffer.from("\nendstream"),
  ]);
}
function pageGeometry(keyword) {
  const d = mediaDimensions(keyword);
  if (!d) throw new Error("Invalid print media");
  if (keyword === PHOTO) return { w: 360, h: 504, margin: 12 };
  return keyword === media
    ? { w: 612, h: 792, margin: 36 }
    : { w: (d.widthMm * 72) / 25.4, h: (d.heightMm * 72) / 25.4, margin: 12 };
}
export function imagePdf(
  pixels,
  width,
  height,
  keyword = media,
  lineArt = false,
) {
  const page = pageGeometry(keyword);
  const range = rollRange(keyword);
  if (range) {
    // Include the existing image padding in the cut, before scaling to fit.
    page.h =
      (fittedLength(range, width, height, (page.margin * 25.4) / 72) * 72) /
      25.4;
  }
  const landscape = keyword === PHOTO && width > height;
  const [across, down] = landscape ? [height, width] : [width, height];
  const scale = Math.min(
    (page.w - 2 * page.margin) / across,
    (page.h - 2 * page.margin) / down,
  );
  const w = across * scale,
    h = down * scale;
  const x = (page.w - w) / 2,
    y = (page.h - h) / 2;
  // Quarter-turn landscape photos around the lower right of the fitted box.
  const matrix = landscape ? [0, h, -w, 0, x + w, y] : [w, 0, 0, h, x, y];
  const commands = Buffer.from(
    "q " +
      matrix.map((n) => (n === 0 ? "0" : n.toFixed(3))).join(" ") +
      " cm /Im0 Do Q",
  );
  // Only explicit line art may discard midtones. PDF rows are byte aligned.
  const binary = lineArt === true && keyword !== PHOTO;
  if (binary) {
    const stride = Math.ceil(width / 8);
    const packed = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++)
        if (pixels[y * width + x] >= 153)
          packed[y * stride + (x >> 3)] |= 128 >> (x & 7);
    pixels = packed;
  }
  return pdfObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " +
      page.w +
      " " +
      page.h +
      "] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>",
    stream(
      "/Type /XObject /Subtype /Image /Width " +
        width +
        " /Height " +
        height +
        " /ColorSpace /" +
        (keyword === PHOTO ? "DeviceRGB" : "DeviceGray") +
        " /BitsPerComponent " +
        (binary ? 1 : 8) +
        " /Filter /FlateDecode",
      deflateSync(pixels),
    ),
    stream("", commands),
  ]);
}
export function testPdf(keyword = media) {
  const page = pageGeometry(keyword);
  if (keyword === PHOTO)
    return imagePdf(
      Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255]),
      3,
      1,
      PHOTO,
    );
  const text = Buffer.from(
    keyword === media
      ? "0 g BT /F1 22 Tf 54 730 Td (Relay printer test) Tj ET 1 w 54 700 m 558 700 l S"
      : "0 g BT /F1 " +
          Math.min(12, (page.w - 16) / 5) +
          " Tf 8 " +
          (page.h - 20) +
          " Td (Relay test) Tj ET",
  );
  return pdfObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " +
      page.w +
      " " +
      page.h +
      "] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream("", text),
  ]);
}
export async function preparePdf(
  input,
  mime,
  output,
  keyword = media,
  lineArt = false,
) {
  if (mime === "application/pdf" && keyword !== PHOTO) {
    writeFileSync(output, readFileSync(input), { mode: 0o600 });
    return;
  }
  if (!["image/png", "image/jpeg", "image/webp"].includes(mime))
    throw new Error("Unsupported print file");
  const { default: sharp } = await import("sharp");
  const image = sharp(input, { limitInputPixels: 25_000_000 });
  {
    const meta = await image.metadata();
    if ("image/" + meta.format !== mime || (meta.pages ?? 1) !== 1)
      throw new Error("Expected one matching image");
  }
  const pipeline = image.rotate().flatten({ background: "white" }).resize({
    width: 2400,
    height: 2400,
    fit: "inside",
    withoutEnlargement: true,
  });
  const { data, info } = await (
    keyword === PHOTO
      ? pipeline.toColourspace("srgb")
      : pipeline.greyscale().toColourspace("b-w")
  )
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== (keyword === PHOTO ? 3 : 1))
    throw new Error("Cannot verify image channels");
  writeFileSync(
    output,
    imagePdf(data, info.width, info.height, keyword, lineArt),
    {
      mode: 0o600,
    },
  );
}
// Setup never submits a document. Probe both local transports using the
// saved identity, and use the real rendering / Validate-Job preflight.
export async function setupPrinter(
  root,
  config,
  device,
  pdf,
  command = printCommand,
  pin = localEndpoint,
) {
  const saved = await pin(device.uri);
  if (saved !== device.uri)
    throw new Error("Printer address changed; discover again");
  const endpoints = [...new Set([saved.replace(/^ipp:/, "ipps:"), saved])];
  let candidate = null;
  let failedPreflight = false;
  for (const uri of endpoints) {
    try {
      const attrs = command(["inspect", uri], root, undefined, config);
      const found = discoveredDevice(uri, attrs, root, config);
      if (!found || found.uuid !== device.uuid || found.model !== device.model)
        continue;
      if (!candidate || found.supported) candidate = found;
      if (!found.supported) continue;
      const variants = [found];
      // A retained PPD may still work if this host lacks direct URF.
      // Only setup can switch profiles, never a pending physical job.
      if (
        found.media === media &&
        found.format === "urf-direct" &&
        trustedPpd(root, config, found)
      ) {
        const profile = { ...found, format: "urf" };
        delete profile.dpi;
        variants.push(profile);
      }
      for (const variant of variants) {
        const p = { ...variant, alias: "selected" };
        if (variant.format === "urf-direct") p.directDpi = variant.dpi;
        if (variant.format === "urf") {
          p.ppd = trustedPpd(root, config, variant);
          p.pageSize = "Letter";
          if (!p.ppd) continue;
        }
        try {
          writeFileSync(pdf, testPdf(variant.media), { mode: 0o600 });
          const result = command(["check", "selected", pdf], root, undefined, {
            bundle: config.bundle,
            printers: [p],
            maxPages: 1,
            photo: variant.media === PHOTO,
          });
          if (result.status !== "validated") throw new Error("Not validated");
          return { ...variant, supported: true };
        } catch {
          failedPreflight = true;
        }
      }
    } catch {
      /* try the other transport, never send a physical page */
    }
  }
  if (!candidate)
    return {
      uri: device.uri,
      uuid: device.uuid,
      model: device.model,
      media: device.media,
      format: device.format,
      ...(device.dpi ? { dpi: device.dpi } : {}),
      supported: false,
      reason:
        "Could not verify the saved printer identity. Check its connection and discover again.",
    };
  if (failedPreflight)
    return {
      ...candidate,
      supported: false,
      reason:
        "Local print preflight failed. Check the worker’s Ghostscript/CUPS tools, driver, and printer paper settings, then retry setup.",
    };
  return candidate;
}
async function execute(root, request) {
  const inputReady = request.waitForInput
    ? new Promise((resolve) => {
        process.once("message", (m) => resolve(m === "input-ready"));
        process.once("disconnect", () => resolve(false));
      })
    : null;
  const config = readConfig(root);
  if (request.action === "discover") return discover(root, config);
  if (request.action === "setup")
    return setupPrinter(root, config, request.printer, request.pdf);
  const device = request.printer;
  if (
    !device ||
    !uuid.test(device.uuid) ||
    !mediaDimensions(device.media) ||
    (device.media !== media &&
      ((device.media === PHOTO
        ? isLabelPrinter(device.model)
        : !isLabelPrinter(device.model)) ||
        device.format !== "urf-direct")) ||
    !["pdf", "urf", "urf-direct"].includes(device.format)
  )
    throw new Error("Invalid verified printer");
  const uri = await localEndpoint(device.uri);
  if (uri !== device.uri)
    throw new Error("Printer address changed; discover again");
  const p = {
    alias: "selected",
    uri,
    uuid: device.uuid,
    model: device.model,
    media: device.media,
  };
  if (device.format === "urf-direct")
    p.directDpi = device.settings?.dpi ?? device.dpi;
  if (device.format === "urf") {
    p.ppd = trustedPpd(root, config, device);
    p.pageSize = "Letter";
    if (!p.ppd) throw new Error("Trusted grayscale Letter PPD required");
  }
  const selected = {
    bundle: config.bundle,
    printers: [p],
    photo: device.media === PHOTO,
    maxPages: device.media === media ? 100 : 1,
  };
  if (request.action === "submit") {
    if (inputReady) {
      const before = performance.now();
      if (
        request.kind === "print" &&
        request.mime === "image/png" &&
        device.supported === true &&
        device.media === media &&
        device.format === "urf-direct" &&
        p.directDpi === device.dpi
      ) {
        selected.registeredLetter = true;
        selected.validatedOptions = printCommand(
          ["validate-letter", "selected"],
          root,
          undefined,
          selected,
        );
        selected.validationMs = Math.round(performance.now() - before);
      } else {
        selected.initial =
          request.stable ??
          printCommand(["inspect", uri], root, undefined, selected);
        selected.cached = !!request.stable;
        selected.lookupMs = Math.round(performance.now() - before);
      }
      if (!(await inputReady)) throw Error("Unverified attachment");
    }
    const start = performance.now();
    if (request.kind === "test")
      writeFileSync(request.pdf, testPdf(device.media), { mode: 0o600 });
    else if (
      device.media === media &&
      p.directDpi &&
      request.mime !== "application/pdf"
    ) {
      selected.imageRaster = await imageUrf(
        request.input,
        request.mime,
        p.directDpi,
        device.settings?.line_art,
      );
    } else if (request.mime !== "application/pdf")
      await preparePdf(
        request.input,
        request.mime,
        request.pdf,
        device.media,
        device.settings?.line_art,
      );
    else if (device.media === PHOTO) throw new Error("Expected photo");
    const conversion_ms = Math.round(performance.now() - start);
    selected.authorize = () =>
      new Promise((resolve, reject) => {
        process.once("disconnect", () =>
          reject(new Error("Worker disconnected")),
        );
        process.once("message", (message) => resolve(message === "authorized"));
        process.send("validated");
      });
    const receipt = await printCommand(
      [
        "--print",
        "selected",
        request.mime === "application/pdf" ? request.input : request.pdf,
      ],
      root,
      undefined,
      selected,
    );
    receipt.timings.conversion_ms = conversion_ms;
    return receipt;
  }
  if (request.action === "status")
    return printCommand(
      ["status", "selected", request.jobId],
      root,
      undefined,
      selected,
    );
  throw new Error("Unsupported native printer operation");
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const root = realpathSync(process.argv[2]);
    const file = localFile(root, process.argv[3]);
    if (!file) throw new Error("Missing local job input");
    const result = await execute(root, JSON.parse(readFileSync(file, "utf8")));
    if (process.send) process.send({ result });
    else console.log(JSON.stringify(result));
  } catch (error) {
    console.error(
      error instanceof Error
        ? error.message.slice(0, 300)
        : "Printer operation failed",
    );
    process.exitCode = 1;
  } finally {
    if (process.connected) process.disconnect();
  }
}
