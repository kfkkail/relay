import { expect, it } from "vitest";
import { canViewHouse, manifestSchema, hash } from "./house";
import assets from "./house-assets.json";
import type { User } from "@supabase/supabase-js";
it("requires the owner's verified GitHub identity", () => {
  const account = (provider: string, id: string) =>
    ({ identities: [{ provider, id }] }) as User;
  expect(canViewHouse(null)).toBe(false);
  expect(canViewHouse(account("google", "100381"))).toBe(false);
  expect(canViewHouse(account("github", "1"))).toBe(false);
  expect(canViewHouse(account("github", "100381"))).toBe(true);
});

it("requires the reviewed viewer scripts and exact asset set", () => {
  const model = {
    revision: "R16",
    asset: "models/House-Baseline-R16.glb",
    sha256: hash("model"),
  };
  const integrity: Record<string, string> = assets.integrity;
  const parts = Object.fromEntries(
    [...assets.files, model.asset].map((path) => [
      path,
      [integrity[path] ?? hash("fixture")],
    ]),
  );
  const manifest = { viewer: assets.viewer, model, parts };
  expect(manifestSchema.safeParse(manifest).success).toBe(true);
  expect(
    manifestSchema.safeParse({
      ...manifest,
      parts: { ...parts, "../secret": [hash("x")] },
    }).success,
  ).toBe(false);
  parts["designs/open-roof-link/viewer.js"] = [hash("unreviewed")];
  expect(manifestSchema.safeParse(manifest).success).toBe(false);
});
