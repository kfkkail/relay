// Keep only stable capabilities of a successfully checked Letter profile.
// No file, credentials, loaded media, readiness or authorization is cached.
const stable = [
  "printer-uuid",
  "printer-make-and-model",
  "document-format-supported",
  "print-color-mode-supported",
  "sides-supported",
  "copies-supported",
  "urf-supported",
];
export function printCache(now = () => performance.now()) {
  const entries = new Map();
  const key = (p) =>
    JSON.stringify([
      p.uuid,
      p.model,
      p.uri,
      p.format,
      p.media,
      p.settings?.dpi ?? p.dpi,
    ]);
  return {
    read(p) {
      const k = key(p),
        value = entries.get(k);
      if (value && now() < value.until) return value.attrs;
      entries.delete(k);
    },
    save(p, attrs) {
      if (
        !attrs ||
        attrs["printer-uuid"] !== p.uuid ||
        attrs["printer-make-and-model"] !== p.model
      )
        return;
      if (entries.size >= 16) entries.delete(entries.keys().next().value);
      entries.set(key(p), {
        until: now() + 60000,
        attrs: Object.fromEntries(stable.map((k) => [k, attrs[k]])),
      });
    },
    invalidate(p) {
      entries.delete(key(p));
    },
  };
}
