import { createHash } from "node:crypto";
import { z } from "zod";
import assets from "./house-assets.json";
import { createAdminClient } from "./supabase/admin";
import type { User } from "@supabase/supabase-js";

export function canViewHouse(user: User | null) {
  return !!user?.identities?.some(
    (identity) => identity.provider === "github" && identity.id === "100381",
  );
}

export const houseEntry = "designs/open-roof-link/index.html";
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const manifestSchema = z
  .object({
    viewer: z.literal(assets.viewer),
    model: z.object({
      revision: z.string().regex(/^R[0-9]+$/),
      asset: z.string().regex(/^models\/House-Baseline-R[0-9]+\.glb$/),
      sha256: digest,
    }),
    parts: z.record(z.string(), z.array(digest).min(1).max(40)),
  })
  .refine(({ model, parts }) => {
    const expected = [...assets.files, model.asset];
    return (
      model.asset === `models/House-Baseline-${model.revision}.glb` &&
      Object.keys(parts).length === expected.length &&
      expected.every((file) => Object.hasOwn(parts, file)) &&
      Object.entries(assets.integrity).every(
        ([file, sha]) => parts[file].length === 1 && parts[file][0] === sha,
      )
    );
  });
export function hash(bytes: Uint8Array | string) {
  return createHash("sha256").update(bytes).digest("hex");
}
export function houseBucket() {
  return createAdminClient().storage.from("relay-house");
}

export async function currentHouse() {
  const { data } = await houseBucket().download("current.txt");
  return digest.safeParse(await data?.text()).data;
}

export async function readManifest(snapshot: string) {
  if (!digest.safeParse(snapshot).success) return null;
  const { data } = await houseBucket().download(`versions/${snapshot}.json`);
  if (!data) return null;
  const raw = await data.text();
  if (hash(raw) !== snapshot) return null;
  return manifestSchema.parse(JSON.parse(raw));
}

export async function houseAsset(snapshot: string, path: string) {
  const manifest = await readManifest(snapshot);
  if (!manifest) return new Response(null, { status: 404 });
  const headers = new Headers({
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  if (path === "house/current.json")
    return Response.json(manifest.model, { headers });
  if (!Object.hasOwn(manifest.parts, path))
    return new Response(null, { status: 404 });
  const parts = manifest.parts[path];
  const bucket = houseBucket();
  async function download(id: string) {
    const { data } = await bucket.download(`parts/${id}`);
    if (!data) throw new Error("Missing house asset");
    const bytes = new Uint8Array(await data.arrayBuffer());
    if (hash(bytes) !== id) throw new Error("Invalid house asset");
    return bytes;
  }
  headers.set(
    "Content-Type",
    path.endsWith(".html")
      ? "text/html; charset=utf-8"
      : path.endsWith(".json")
        ? "application/json"
        : path.endsWith(".glb")
          ? "model/gltf-binary"
          : path.endsWith(".md")
            ? "text/plain; charset=utf-8"
            : "text/javascript; charset=utf-8",
  );
  if (path === houseEntry) {
    headers.set(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net/npm/three@0.180.0/; style-src 'unsafe-inline'; connect-src 'self' blob: data:; img-src blob: data: 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
    );
    const html = new TextDecoder().decode(await download(parts[0]));
    return new Response(
      html.replace(/<a href="\.\.\/attached-wing\/">[^<]*<\/a>/, ""),
      { headers },
    );
  }

  let index = 0;
  return new Response(
    new ReadableStream({
      async pull(controller) {
        controller.enqueue(await download(parts[index++]));
        if (index === parts.length) controller.close();
      },
    }),
    { headers },
  );
}
