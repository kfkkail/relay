import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";

const https = z.url({ protocol: /^https$/ });
const settings = z.object({
  origin: https.refine((value) => new URL(value).origin === value),
  issuer: https,
  jwks: https,
  subject: z.string().min(1),
  owner: z.uuid(),
});
export function mcpConfig() {
  const result = settings.safeParse({
    origin: process.env.RELAY_MCP_ORIGIN,
    issuer: process.env.RELAY_MCP_ISSUER,
    jwks: process.env.RELAY_MCP_JWKS_URL,
    subject: process.env.RELAY_MCP_SUBJECT,
    owner: process.env.RELAY_MCP_OWNER_ID,
  });
  if (!result.success) return null;
  return { ...result.data, resource: result.data.origin + "/api/mcp" };
}

export const scope = "relay.read";
let keys: ReturnType<typeof createRemoteJWKSet> | undefined;
let keyUrl: string | undefined;

type AuthorizationResult =
  | "authorized"
  | "missing_token"
  | "invalid_token"
  | "insufficient_scope";

export async function authorize(
  request: Request,
  config: NonNullable<ReturnType<typeof mcpConfig>>,
): Promise<AuthorizationResult> {
  const header = request.headers.get("authorization");
  if (!header) return "missing_token";
  const token = /^Bearer (\S+)$/i.exec(header)?.[1];
  if (!token) return "invalid_token";
  try {
    if (!keys || keyUrl !== config.jwks) {
      keys = createRemoteJWKSet(new URL(config.jwks));
      keyUrl = config.jwks;
    }
    const { payload } = await jwtVerify(token, keys, {
      issuer: config.issuer,
      audience: config.resource,
      subject: config.subject,
      algorithms: ["RS256", "ES256"],
      requiredClaims: ["exp"],
    });
    return typeof payload.scope === "string" &&
      payload.scope.split(" ").includes(scope)
      ? "authorized"
      : "insufficient_scope";
  } catch {
    return "invalid_token";
  }
}
