# Private ChatGPT Site bridge

The endpoint `POST /api/site-bridge` is disabled until both server-only Vercel environment variables are set:

- `RELAY_SITE_BRIDGE_OWNER_ID`: the Relay account's Supabase Auth user UUID.
- `RELAY_SITE_BRIDGE_TOKEN_SHA256`: SHA-256 hex digest of a randomly generated 32-byte hex bearer token (hash the 64-character text). Keep the raw token only in the private Site's secret `RELAY_BRIDGE_TOKEN`.

The endpoint always scopes operations to that owner. The existing OAuth MCP endpoint is unchanged. Remove either Vercel variable and redeploy to disable access. Rotate both sides together to revoke the old token. Never share the Site publicly.

## Tools

- `get_tasks`, `get_actions`, `get_worker_status`: read-only, no arguments.
- `submit_task`: creates a normal task and queues its first run in one transaction. Supply `request_id` (UUID; reuse on retry), `title`, `instructions`, and `deliverable` (`investigation`, `proposal`, or `implementation_pr`). No attachments, chat messages, caller-selected owner, or rerun are supported. This can cause worker-side operations, so submit only directly requested work. A repeated request with the same ID and identical normalized payload does not queue a second run; conflicting reuse returns 409.
- `get_task_result`: supply `task_id`, optional `source` (`latest` or `accepted`), and optional character `offset`. Returns task and latest run metadata, document metadata (up to 20), and at most 12,000 characters of result text. Use `next_offset` to request the next page; if the latest run changes, restart pagination. Document bytes are not exposed.

Apply the Supabase migration before testing submissions. The migration restricts its atomic RPC to the service role. The Site should remain owner-only and verify the signed-in owner's email for task submissions.
