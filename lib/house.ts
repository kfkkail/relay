import type { User } from "@supabase/supabase-js";

export function canViewHouse(user: User | null) {
  return !!user?.identities?.some(
    (identity) => identity.provider === "github" && identity.id === "100381",
  );
}

// Pin HTML, modules, manifests and large binary models to the same reviewed snapshot.
const snapshot = "4c57942145162cb3198d42df75dba163ab53c55a";
const viewer = "designs/open-roof-link/";
export const houseEntry = viewer + "index.html";
const files = new Set([
  "house/current.json",
  "house/views.json",
  "models/House-Baseline-R16.glb",
  "interiors/garage/placement.json",
  "interiors/garage/scan-geometry.private.json",
  "scripts/house-viewer-r16/garage.mjs",
  ...[
    "index.html",
    "viewer.js",
    "roof-connections.js",
    "workshop-door.js",
    "walk-navigation.js",
    "hot-tub.js",
    "checks.js",
    "door-shading.js",
    "connection-checks.json",
    "proposal.json",
    "proposal-r11.glb",
    "README.md",
    "concept-v1.glb",
    "concept-v2.glb",
    "concept-v3.glb",
    "concept-v4-deck-windows.glb",
    "concept-v5-workshop.glb",
    ...[1, 2, 3, 4, 5].flatMap((n) => [
      `concept-v${n}.json`,
      `concept-v${n}.md`,
    ]),
  ].map((file) => viewer + file),
]);

export function houseConfig() {
  const repo = process.env.RELAY_HOUSE_REPOSITORY;
  const token = process.env.RELAY_HOUSE_TOKEN;
  if (!repo || !/^[\w-]+\/[\w.-]+$/.test(repo) || !token) return null;
  return { repo, token };
}

export async function houseAsset(path: string) {
  const config = houseConfig();
  if (!config || !files.has(path)) return new Response(null, { status: 404 });
  const upstream = await fetch(
    `https://api.github.com/repos/${config.repo}/contents/${path}?ref=${snapshot}`,
    {
      cache: "no-store",
      redirect: "error",
      headers: {
        Accept: "application/vnd.github.raw+json",
        Authorization: `Bearer ${config.token}`,
      },
    },
  ).catch(() => null);
  if (!upstream?.ok)
    return new Response(
      "Unable to load the house viewer. Check repository access and reload.",
      { status: 502 },
    );
  const headers = new Headers({
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Type": path.endsWith(".html")
      ? "text/html; charset=utf-8"
      : path.endsWith(".json")
        ? "application/json"
        : path.endsWith(".glb")
          ? "model/gltf-binary"
          : path.endsWith(".md")
            ? "text/plain; charset=utf-8"
            : "text/javascript; charset=utf-8",
  });
  if (path === houseEntry) {
    headers.set(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net/npm/three@0.180.0/; style-src 'unsafe-inline'; connect-src 'self' blob: data:; img-src blob: data: 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
    );
    const html = await upstream.text();
    return new Response(
      html.replace(/<a href="\.\.\/attached-wing\/">[^<]*<\/a>/, ""),
      { headers },
    );
  }
  return new Response(upstream.body, { headers });
}
