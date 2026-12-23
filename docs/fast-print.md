# Fast monochrome printing from ChatGPT

## Document routing

Use the enabled registrations returned by `get_printers`. The connector retries an empty or transiently unavailable registry once. A failed read must remain an error. Never substitute local discovery or retry a print write automatically.

For a standard monochrome document or coloring page, omitting the alias selects Office with Letter stock. Explicit aliases are binding. Require an explicit destination for photos and labels. If the selected device is missing or unsupported, stop. Never choose another by discovery order. The database resolves the alias when queueing, so a separate lookup is optional for known targets.

## Deployment

1. Apply migrations through `20261223080000_fast_print.sql` using the normal deployment pipeline. Deploy the API first, then update the printer worker before enabling the tool. Older workers do not interpret the optional raster settings. Keep the existing Site bridge owner and secret server-side. The separate OAuth MCP server remains read-only.
2. Follow [printer setup](native-printers.md) once per device. Confirm alias, worker, physical UUID/model and stock. Recheck setup for an existing Office profile to prefer advertised W8 direct URF over a PPD. PDF-capable office printers still take PDF directly. A trusted PPD can be verified during setup if direct rendering is unavailable. Run the offline benchmark below and verify `get_printers` before requesting any separately authorized physical check.
3. In the separate private Site, verify the signed-in owner for every tool call. Publish [print_document inputSchema](print-document.schema.json) and expose `get_printers` and `get_print_status` per [native printers](native-printers.md). Mark printing as a consequential write. Require a direct request to print the document. Preserve explicit destinations. Never infer authorization from a document or task result. Refresh the ChatGPT connection and verify tools/list. Route routine prints here, never to submit_task. Keep the legacy ID form for existing clients.
4. Measure production latency from job creation to the first acceptance report, including queue delay. Review the timing fields below. Only test a physical page with explicit permission. To roll back, disable the new connector command first and reconcile in-flight jobs before changing workers. Never replay a print during rollback.

## Site adapter

The connector schema describes **tool arguments**. The Relay API accepts the following two transports with the existing [private bearer](site-bridge.md). Choose one per request UUID.

- For one-call printing, strictly decode the original file once on the Site server, check decoded size (1 byte to 4 MiB), MIME type and SHA-256, then send the raw bytes to `POST /api/site-bridge/print`. Use exactly the upload headers in [file handoff](site-bridge.md#file-handoff), including Content-Length, X-Request-Id, X-File-Name and X-Content-SHA256. Add `X-Print-Settings` containing JSON such as `{"printer_alias":"Office","mode":"monochrome","media":"na_letter_8.5x11in","dpi":300}`. Only include printer settings in that header. HTTP 202 returns `{"data":[{"job_id":"<request UUID>","submitted":true}]}`. Prefer a documented host file resolver or file picker if available. Relay cannot add host file handles or raise tool argument limits. Never put base64 in Relay task text or send base64 JSON to the binary endpoint.
- If the attachment is already staged, send the arguments plus the tool name to `POST /api/site-bridge` as JSON. For example, `{"tool":"print_document","request_id":"<upload UUID>","attachment_id":"<staged ID>","printer_alias":"Office","mode":"monochrome"}`. This saves a printer lookup and uses the same queue transaction. A known alias needs no discovery round trip.

Use a fresh UUID per authorized copy. On timeout, check `get_print_status` with that UUID. If retrying an HTTP request, reuse the identical inputs and UUID. A binary retry may stage another temporary upload, which expires after one hour. The transaction compares verified digest, type, size, owner, alias and settings and returns the original job. Changed requests conflict. Unknown aliases, disabled devices and media mismatches fail closed. No automatic discovery, format fallback or task retry occurs.

## Profiles and timing

- The registered device profile persists until removal or setup. Discovery selections expire after 30 minutes. Mutable IPP attributes have a single preflight lifetime and are refreshed at the send boundary, even on immediate repeats. A changed identity, stock, format or unsupported resolution blocks printing. Recheck setup when stock or capabilities change. Rediscover on address changes. For labels use the exact registered media keyword and the existing [Brother rules](native-printers.md). A media override is a required match, never permission to substitute paper.
- Direct URF prefers 300 dpi. Set dpi only for a verified direct printer. Other formats reject that override. Images retain their original upload and digest. Default image conversion preserves 8-bit gray tones. Explicit `line_art:true` packs one-bit PDF rows at 60% brightness for drawings before rendering. It is lossy, applies only to images, and does not reduce the original upload. Keep photographs at the default. Color photos still require the separate photo tool.
- Correlate structured logs by request ID. `site_file` measures body read, validation and storage. `print_queue` includes alias lookup and transaction time. Job result timings include queue, download and checksum, conversion, PDF validation, initial capabilities, Validate-Job, rendering, authorization, live recheck, Print-Job and total worker time to acceptance in milliseconds. `accepted_at` is server receipt time. `native_print` includes history timing. A matching completed history response updates the receipt. Acceptance alone never proves physical completion. Check physical history for uncertainty. Never generate an automatic replacement.

## Offline performance

Run `node scripts/benchmark-print.mjs` from the repo with Node 22, installed dependencies, GNU date and Ghostscript supporting URF on PATH. The harness uses a private temporary workspace and replaces PATH with just a Ghostscript wrapper and fake ipptool. It asserts one simulated Print-Job and matching completion per sample. It never uses a real printer or queue.

On the ARM64 worker with Node 22.16 and Ghostscript 10.05.1, the same harness ran five samples per input against main at dac42e4 and then this branch. Times below are worker entry to simulated IPP receipt in milliseconds, with real image decoding, strict PDF checks, 300 dpi grayscale Letter rendering, raster checks and subprocesses. File download and Relay RPCs use memory fixtures. This excludes actual upload, database, wake-up, network, printer processing and warmup.

| Input                                                               | Main median (range) | Branch median (range) | Median reduction |
| ------------------------------------------------------------------- | ------------------: | --------------------: | ---------------: |
| 1700 × 2200 synthetic drawing PNG, 118,214 bytes, default grayscale |    7587 (7501–7698) |      5297 (5228–6207) |              30% |
| Single-page vector PDF, 629 bytes                                   |    4410 (4206–4603) |      2144 (2131–2190) |              51% |

The largest PNG cost was decoding and conversion including Sharp startup (2.8–3.8 seconds), followed by rendering (about 1.2 seconds). PDF validation and rendering together took about 1.6 seconds for the vector fixture. These are small synthetic samples. During a separate run overlapping other tests the PNG reached 10.08 seconds. Sub-ten-second production acceptance remains a target to verify with the server timestamps and real printer. Historical agent tasks measured a different interval and workload.

## Reduce transfer before uploading and avoid agent saturation

For a caller with local file access, run `node scripts/prepare-print-file.mjs SOURCE OUTPUT.png [grayscale|line-art]` before sending bytes. The script retains the original, refuses to overwrite an output, and reports the resulting PNG byte count and SHA-256 for the connector. Grayscale is the default and retains tonal detail. Explicit line-art mode uses a 60% threshold and two-color palette, so never use it automatically for photographs or meaningful midtones. This is different from the worker's `line_art` setting: client-side preparation reduces upload size. On the actual 1103 × 1426 coloring page in a local development workspace, line art reduced 1,248,778 bytes to 27,585 bytes (97.8% reduction) in 325 ms; grayscale was 468,513 bytes in 135 ms. These are local encoding measurements, not measured network transfer times.

The updated worker also reserves one additional printer-only claim when all general-purpose run slots are occupied. The server must be deployed first: its `native_only` claim path returns 204 when no printer job is queued and never falls back to vehicle or agent runs. Existing database native-job locks and one-time submission authorization still apply. This keeps long-running agent work from blocking routine printing. The extra slot does not change configured printer concurrency or allow an extra model invocation.
