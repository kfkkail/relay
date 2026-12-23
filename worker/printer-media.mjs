// Only recognized paper keywords with bounded physical dimensions are usable.
export const ROLL_62 = "roll_current_62x0mm";
export const isContinuousRoll = (media) =>
  media === ROLL_62 || media.startsWith("relay_roll_");
export const PHOTO = "na_5x7_5x7in";
export const LETTER = "na_letter_8.5x11in";
export const isLabelPrinter = (model) =>
  /^brother\s+ql-810wc?(?:\s+series)?$/i.test(model ?? "");
export function mediaDimensions(keyword) {
  if (keyword === PHOTO) return { widthMm: 127, heightMm: 177.8 };
  if (keyword === LETTER) return { widthMm: 215.9, heightMm: 279.4 };
  if (typeof keyword !== "string" || !/^[a-z0-9._-]{1,100}$/.test(keyword))
    return null;
  const m = /_(\d+(?:\.\d{1,3})?)x(\d+(?:\.\d{1,3})?)(mm|in)$/.exec(keyword);
  if (!m || /(?:^|_)(?:min|max)(?:_|$)/.test(keyword)) return null;
  const factor = m[3] === "in" ? 25.4 : 1;
  const widthMm = Number(m[1]) * factor,
    heightMm = Number(m[2]) * factor;
  if (keyword === ROLL_62) return { widthMm: 62, heightMm: 50 };
  return widthMm >= 10 && widthMm <= 63 && heightMm >= 10 && heightMm <= 300
    ? { widthMm, heightMm }
    : null;
}
// Save both dimensions in the media snapshot so a changed minimum also
// invalidates queued jobs. This internal name is never sent as an IPP keyword.
export function loadedLabelMedia(attrs) {
  const ready = [...new Set((attrs["media-ready"] ?? "").split(/,\s*/))];
  if (ready.length !== 1) return null;
  const [keyword] = ready;
  const roll = /^roll_current_(\d{1,2}(?:\.\d{1,2})?)x0mm$/.exec(keyword);
  if (!roll)
    return keyword !== LETTER &&
      keyword !== PHOTO &&
      !keyword.startsWith("relay_roll_") &&
      mediaDimensions(keyword)
      ? keyword
      : null;
  const col = attrs["media-col-ready"] ?? "";
  if (/}\s*,?\s*{/.test(col) || col.match(/\bmedia-size\s*=/g)?.length !== 1)
    return null;
  const size = /\bmedia-size\s*=\s*{([^{}]+)}/.exec(col)?.[1] ?? "";
  const x = [...size.matchAll(/\bx-dimension\s*=\s*([^,\s]+)/g)];
  const y = [...size.matchAll(/\by-dimension\s*=\s*([^,\s]+)/g)];
  if (x.length !== 1 || y.length !== 1 || !/^\d+$/.test(x[0][1])) return null;
  const range = /^(\d+)-(\d+)$/.exec(y[0][1]);
  const width = Number(x[0][1]) / 100;
  if (
    !range ||
    width !== Number(roll[1]) ||
    Number(range[1]) > Number(range[2])
  )
    return null;
  const length = Number(range[1]) / 100;
  const max = Math.min(Number(range[2]), 30000);
  const profile = `relay_roll_${max}_${width}x${length}mm`;
  return mediaDimensions(profile) ? profile : null;
}
export function directResolution(attrs, media = LETTER, requested) {
  const caps = (attrs["urf-supported"] ?? "").split(/,\s*/);
  if (!caps.includes(media === PHOTO ? "SRGB24" : "W8")) return null;
  const advertised = caps
    .filter((s) => /^RS\d+(?:-\d+)*$/.test(s))
    .flatMap((s) => s.slice(2).split("-").map(Number));
  return (
    [300, 360, 203, 200, 600].find(
      (dpi) =>
        (requested === undefined || dpi === requested) &&
        advertised.includes(dpi),
    ) ?? null
  );
}
export function rasterGeometry(media, dpi, rollLength) {
  const dims = mediaDimensions(media);
  if (!dims || ![200, 203, 300, 360, 600].includes(dpi)) return null;
  if (isContinuousRoll(media) && rollLength !== undefined) {
    const lengthMm = rollLength / 100;
    const range =
      media === ROLL_62 ? { heightMm: 10, maxMm: 300 } : rollRange(media);
    if (
      !range ||
      !Number.isInteger(rollLength) ||
      lengthMm < range.heightMm ||
      lengthMm > range.maxMm
    )
      return null;
    dims.heightMm = lengthMm;
  }
  return {
    width: Math.round((dims.widthMm / 25.4) * dpi),
    height: Math.round((dims.heightMm / 25.4) * dpi),
    dpi,
  };
}

// Reject multiple trays or contradictory stock information.
export function glossyPhotoReady(attrs) {
  const col = attrs["media-col-ready"] ?? "";
  const single = (key, value) => {
    const fields = [...col.matchAll(/([a-z-]+)\s*=\s*([^{}\s,]+)/g)].filter(
      (m) => m[1] === key,
    );
    return fields.length === 1 && fields[0][2] === value;
  };
  return (
    attrs["media-ready"] === PHOTO &&
    !/}\s*,?\s*{/.test(col) &&
    single("x-dimension", "12700") &&
    single("y-dimension", "17780") &&
    single("media-type", "photographic-glossy")
  );
}

// The stored profile describes the stock. A job's chosen length never changes it.
export function rollRange(media) {
  const match = /^relay_roll_(\d+)_/.exec(media);
  const dims = match && mediaDimensions(media);
  return dims ? { ...dims, maxMm: Number(match[1]) / 100 } : null;
}
export function labelReady(media, attrs, rollLength) {
  const loaded = loadedLabelMedia(attrs);
  const range = loaded && rollRange(loaded);
  if (media === ROLL_62) {
    if (
      !range ||
      range.widthMm !== 62 ||
      range.heightMm > 50 ||
      range.maxMm < 50
    )
      return false;
  } else if (loaded !== media) return false;
  return (
    rollLength === undefined ||
    (!!range &&
      Number.isInteger(rollLength) &&
      rollLength / 100 >= range.heightMm &&
      rollLength / 100 <= range.maxMm)
  );
}
export function fittedLength(range, width, height, marginMm = 0) {
  if (
    !(
      width > 0 &&
      height > 0 &&
      Number.isFinite(width) &&
      Number.isFinite(height)
    )
  )
    throw Error("Invalid label page size");
  const length =
    ((range.widthMm - 2 * marginMm) * height) / width + 2 * marginMm;
  return Math.max(
    range.heightMm,
    Math.min(range.maxMm, Math.round(length * 100) / 100),
  );
}
