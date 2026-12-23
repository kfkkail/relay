# Private ChatGPT Site bridge

The read-only endpoint `POST /api/site-bridge` is disabled until both server-only Vercel environment variables are set:

- `RELAY_SITE_BRIDGE_OWNER_ID`: the Relay account's Supabase Auth user UUID.
- `RELAY_SITE_BRIDGE_TOKEN_SHA256`: SHA-256 hex digest of a randomly generated 32-byte hex bearer token (hash the 64-character text). Keep the raw token only in the private Site's secret `RELAY_BRIDGE_TOKEN`.

The endpoint permits only `get_tasks`, `get_actions`, and `get_worker_status`, and always scopes reads to the configured owner. No owner override or writes are accepted. The existing OAuth MCP endpoint is unchanged. Remove either Vercel variable and redeploy to disable access. Rotate both sides together to revoke the old token. Never share the Site publicly.
