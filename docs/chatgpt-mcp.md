# Connect ChatGPT to Relay

The optional Streamable HTTP endpoint at `/api/mcp` serves one owner. Each call returns at most 20 records.

| Tool                | Returned data                                                                     |
| ------------------- | --------------------------------------------------------------------------------- |
| `get_tasks`         | Recently updated non-chat task IDs, titles, statuses and update times             |
| `get_actions`       | Open action IDs, titles, statuses, due dates and snooze times, earliest due first |
| `get_worker_status` | Non-revoked worker names and latest heartbeat times                               |

A heartbeat reports the last contact. It cannot guarantee that a worker is online. Titles and names may contain personal information and should be treated as untrusted text. Only enable this connection if you want ChatGPT to receive these fields. No tool queues work, prints, changes records or retrieves notes, prompts, results or credentials.

## Setup

1. Deploy Relay on HTTPS with its existing server-side Supabase configuration. Use an OAuth authorization server with discovery, authorization code flow, PKCE S256 and [ChatGPT-compatible client registration](https://developers.openai.com/apps-sdk/build/auth/). Relay serves the protected resource. You supply the authorization server separately. The existing dashboard GitHub login and worker token cannot authorize this endpoint.
2. Register an API with the exact audience `https://YOUR_DOMAIN/api/mcp` and scope `relay.read`. Allow only your account and the intended ChatGPT client. For a predefined client, register the redirect URI specified by ChatGPT. Verify your provider issues signed RS256 or ES256 JWT access tokens with this audience, an expiration, a stable subject and a space-separated `scope` claim. Keep this audience exclusive to Relay access tokens. Ensure the provider accepts the MCP resource indicator (`resource`) in authorization and token requests and issues tokens for that resource.
3. Set the following server environment variables and redeploy. Verify the mapping carefully. The server uses its privileged Supabase client with explicit owner filters, so the configured OAuth subject receives the selected data for the mapped Supabase user.

| Variable             | Value                                                                      |
| -------------------- | -------------------------------------------------------------------------- |
| `RELAY_MCP_ORIGIN`   | Public HTTPS origin without a trailing slash, e.g. `https://relay.example` |
| `RELAY_MCP_ISSUER`   | Exact HTTPS issuer from OAuth discovery, including any trailing slash      |
| `RELAY_MCP_JWKS_URL` | Trusted issuer's HTTPS `jwks_uri`                                          |
| `RELAY_MCP_SUBJECT`  | Your verified access token's `sub`                                         |
| `RELAY_MCP_OWNER_ID` | Your Relay user UUID from Supabase Auth                                    |

## Verification

- Check that an unauthenticated POST to `/api/mcp` returns 401 with a Bearer challenge. The advertised `/.well-known/oauth-protected-resource/api/mcp` should return the resource, issuer, scope and bearer method. Missing or invalid settings return 404. A signed, otherwise valid token without `relay.read` returns 403 with `error="insufficient_scope"`; an invalid or expired token returns 401 with `error="invalid_token"`.
- In a ChatGPT workspace that allows custom apps, enable [developer mode](https://developers.openai.com/api/docs/guides/developer-mode), create an OAuth app pointing at the full MCP URL, and sign in. Check that only the three tools above appear. Ask for recent tasks, open actions and worker heartbeats, then compare with the dashboard.
- To disable access, remove `RELAY_MCP_SUBJECT` and redeploy. Revoke the grant at the provider too. Local JWT verification alone accepts previously issued tokens until expiry, so use short access token lifetimes.
