# Private ChatGPT Site bridge

For direct monochrome printing, use [print_document](fast-print.md).

The endpoint `POST /api/site-bridge` is disabled until both server-only Vercel environment variables are set:

- `RELAY_SITE_BRIDGE_OWNER_ID`: the Relay account's Supabase Auth user UUID.
- `RELAY_SITE_BRIDGE_TOKEN_SHA256`: SHA-256 hex digest of a randomly generated 32-byte hex bearer token (hash the 64-character text). Keep the raw token only in the private Site's secret `RELAY_BRIDGE_TOKEN`.

The endpoint always scopes operations to that owner. The existing OAuth MCP endpoint is unchanged. Remove either Vercel variable and redeploy to disable access. Rotate both sides together to revoke the old token. Never share the Site publicly.

## Tools

- `get_tasks`, `get_actions`, `get_worker_status`: read-only, no arguments.
- `submit_task`: creates a normal task and queues its first run in one transaction. Supply `request_id` (UUID; reuse on retry), `title`, `instructions`, and `deliverable` (`investigation`, `proposal`, or `implementation_pr`). Optionally include an ordered `attachment_ids` array (see below). Chat messages, caller-selected owner and rerun are unsupported. This can cause worker-side operations, so submit only directly requested work. A repeated request with the same ID and identical normalized payload does not queue a second run; conflicting reuse returns 409.
- `get_task_result`: supply `task_id`, optional `source` (`latest` or `accepted`), and optional character `offset`. Returns task and latest run metadata, document metadata (up to 20), and at most 12,000 characters of result text. Use `next_offset` to request the next page; if the latest run changes, restart pagination. Document bytes are not exposed.

Apply the Supabase migration before testing submissions. The migration restricts its atomic RPC to the service role. The Site should remain owner-only and verify the signed-in owner's email for task submissions.

## File handoff

The production tool is served by a separate private ChatGPT Site. Its inspected `submit_task` schema exposes only `request_id`, `title`, `instructions` and `deliverable`. There is no upload tool, binary input or resolvable file handle in that connection. The Sites MCP interface documents JSON arguments. I found no documented way for this tool to read a generated ChatGPT file. The optional OAuth endpoint at `/api/mcp` is independently read-only.

**Automatic forwarding requires an external change.** Update the private Site's tools/list and tools/call handlers, enforce the verified owner identity on upload and submission, then republish and check the refreshed tool schema. Extend the existing submission input properties with the following optional field and forward it unchanged.

```json
{
  "attachment_ids": {
    "type": "array",
    "maxItems": 4,
    "uniqueItems": true,
    "items": { "type": "string", "format": "uuid" }
  }
}
```

Use a platform-supported file picker or owner-authorized generated-file handle with a documented server-side byte resolver if available. Until then, an owner-only Site form can accept saved files and forward them server-side. In either case generate the task UUID first. Never accept arbitrary fetch URLs or local paths, expose the bridge token to browser code, put file contents in instructions, or log headers, bytes, signed links or handles.

1. From the Site server, POST each original file as the raw body to `/api/site-bridge/attachments`. Use the same bearer credential as the JSON bridge. Set `X-Request-Id` to the task UUID, `X-File-Name` to an ASCII display name (1–255 characters), `Content-Type` to exactly `image/png`, `image/jpeg`, `image/webp` or `application/pdf`, and `X-Content-SHA256` to the lowercase hex digest of the body. Send a fixed-length body so the HTTP client supplies Content-Length. Each file must be 1–4,194,304 bytes. This keeps both directions below Vercel's 4.5 MB limit and allows validation before private storage without handing out signed URLs.
2. On 201 retain `data[0].id`. The response includes sanitized `file_name`, `mime_type`, `byte_size`, `sha256` and staging `expires_at`. Images pass the existing bounded decoder. PDFs pass header, cross-reference offset and EOF checks. These checks cannot guarantee safe rendering. Treat all files as untrusted.
3. POST JSON to `/api/site-bridge` with the usual authorization and the ordered IDs. For example, substitute the actual request and returned file IDs.

```json
{
  "tool": "submit_task",
  "request_id": "1507f99a-3be1-42bb-ac3a-378c0a0effa8",
  "title": "Check the supplied files",
  "instructions": "Report file sizes and SHA-256 digests. Do not print.",
  "deliverable": "investigation",
  "attachment_ids": ["222a8afc-e776-487c-82da-fdd1e2b64bfc"]
}
```

An upload creates a new ID. If its response is lost, repeat that upload before submitting. Abandoned copies expire. Once submission starts, retry with the identical task UUID, content and ordered IDs, including after a 503. A changed list returns 409. Missing, expired, duplicate, foreign or wrong-task inputs fail atomically. Omitted and empty lists are equivalent.

## Deployment and retention

1. Apply `20261223020000_site_files.sql` after the Site submission migration through the existing Supabase workflow. Verify the `site-inputs` bucket is private with no client policies. The migration preserves old claim signatures and keeps file jobs off legacy workers.
2. Configure a strong random server-only Vercel `CRON_SECRET` (separate from the bridge bearer) and deploy the API and `vercel.json`. Check the daily 04:17 UTC cleanup job. GET `/api/site-bridge/cleanup` requires that bearer. It processes up to 100 expired records and retries storage failures on later sweeps. Monitor backlog and repeat the authenticated sweep if necessary. Unbound uploads expire in one hour and bound files seven days after submission, even if queued or the task has been deleted. Access ends at expiry. Physical deletion follows on a successful sweep. Task metadata remains for idempotency. An expired rerun fails closed and needs a new task and uploads.
3. Update and restart a Codex worker with `RELAY_CODEX_WORKSPACE` set. Only the Codex backend advertises `site_files`. Verify a PNG and PDF by comparing the worker's reported sizes and digests with the originals before enabling the Site changes. Disable file submission on the Site first if rolling back. Drain outstanding file tasks and retain cleanup until storage is empty.

The worker downloads through its bearer-authenticated active run route. The task prompt includes only a JSON file list with path, sanitized display name, MIME type, byte count and digest. Use the verified path directly for an explicitly requested operation such as the separate [IPP helper](https://github.com/kfkkail/relay/pull/143). No print operation is automatic. Private workspace directories named `.relay-input-*` are removed on success and failure. After a hard kill, review stale directories with workers stopped. The workspace is shared by runs under the same OS identity.

## Native printing

The printer management feature adds owner-scoped `get_printers`,
`print_document`, `print_photo`, and `get_print_status` operations. See
[native printer management](native-printers.md#site-bridge-tools) for their
exact JSON schemas and rollout requirements. These operations use a native worker
queue rather than an agent task.
