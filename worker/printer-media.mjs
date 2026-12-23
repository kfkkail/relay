// Only recognized paper keywords with bounded physical dimensions are usable.
// Continuous rolls use an explicit, conservative initial 50 mm cut length.
// The printer must advertise that length in the loaded media-size range.
export const CONTINUOUS_LABEL_LENGTH_MM = 50;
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
  if (keyword === "roll_current_62x0mm")
    return { widthMm: 62, heightMm: CONTINUOUS_LABEL_LENGTH_MM };
  return widthMm >= 10 && widthMm <= 63 && heightMm >= 10 && heightMm <= 300
    ? { widthMm, heightMm }
    : null;
}
export function continuousRollReady(attrs) {
  // ipptool renders nested collection members inline. Require a single
  // loaded collection and an integer 62 mm width / explicit length range.
  const col = attrs["media-col-ready"] ?? "";
  const x = [...col.matchAll(/\bx-dimension\s*=\s*(\d+)\b/g)];
  const y = [...col.matchAll(/\by-dimension\s*=\s*(\d+)\s*-\s*(\d+)\b/g)];
  return (
    x.length === 1 &&
    y.length === 1 &&
    Number(x[0][1]) === 6200 &&
    Number(y[0][1]) <= CONTINUOUS_LABEL_LENGTH_MM * 100 &&
    Number(y[0][2]) >= CONTINUOUS_LABEL_LENGTH_MM * 100
  );
}
export function loadedLabelMedia(attrs) {
  const ready = [...new Set((attrs["media-ready"] ?? "").split(/,\s*/))].filter(
    (m) =>
      m !== LETTER &&
      m !== PHOTO &&
      mediaDimensions(m) &&
      (m !== "roll_current_62x0mm" || continuousRollReady(attrs)),
  );
  // If the printer reports multiple sizes, do not choose a roll arbitrarily.
  return ready.length === 1 ? ready[0] : null;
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
export function rasterGeometry(media, dpi) {
  const dims = mediaDimensions(media);
  if (!dims || ![200, 203, 300, 360, 600].includes(dpi)) return null;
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
