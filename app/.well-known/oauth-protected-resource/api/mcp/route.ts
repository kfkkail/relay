import { mcpConfig, scope } from "@/lib/mcp-auth";

export function GET() {
  const config = mcpConfig();
  if (!config) return new Response(null, { status: 404 });
  return Response.json({
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: [scope],
    bearer_methods_supported: ["header"],
  });
}
