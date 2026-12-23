import { createHash, timingSafeEqual } from "node:crypto";
export const headers = { "Cache-Control": "private, no-store" };
export const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function siteOwner(request: Request) {
  const owner = process.env.RELAY_SITE_BRIDGE_OWNER_ID;
  const digest = process.env.RELAY_SITE_BRIDGE_TOKEN_SHA256;
  if (
    !owner ||
    !uuid.test(owner) ||
    !digest ||
    !/^[0-9a-f]{64}$/i.test(digest)
  ) {
    return new Response(null, { status: 404, headers });
  }
  const authorization = request.headers.get("authorization");
  const token = authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
  if (
    !token ||
    !timingSafeEqual(
      createHash("sha256").update(token).digest(),
      Buffer.from(digest, "hex"),
    )
  ) {
    return new Response(null, { status: 401, headers });
  }
  return owner.toLowerCase();
}
