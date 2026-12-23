# Native printer management

Relay Settings → Printers supports worker-scoped IPP discovery, explicit registration by alias, renaming, removal and one-copy test printing. The database stores the confirmed device identity privately; the worker never needs an alias file for registered devices. Existing local `.relay/printers.json` entries and trusted local driver bundles remain usable by the legacy print helper.

## Rollout

1. Apply `20261223030000_native_printers.sql` after the existing Site file and wake-up migrations, then deploy the API/UI.
2. Update the worker. A worker advertises `native_printers` when `RELAY_CODEX_WORKSPACE` is configured; native jobs run without starting Codex. Keep trusted IPP/Ghostscript/CUPS utilities installed as described in [the worker guide](../worker/README.md). A supported PDF printer needs no PPD. Apple Raster printers need a matching, trusted local case-sensitive Letter/Gray PPD under the existing bundle or configured for that UUID/model in the legacy local file. No driver download or install is automatic.
3. On the signed-in Relay site, open Settings → Printers, select the online worker, discover and register Office. Confirm the physical printer and model. Discovery uses local DNS-SD and existing locally configured printer endpoints, pinning private IPv4 addresses on port 631. If a printer changes IP, remove the old registration and discover/register again. Reserve the IP on the router where possible.
4. Verify a single test page explicitly. Status distinguishes printer acceptance from verified completion. The worker checks job history up to three times; a printer that does not expose history remains accepted, not falsely marked complete.
5. For ChatGPT printing, republish the external private Site connector with the new tool contract below; this repository does not update that separate Site.

## Site bridge tools

All calls use existing owner-checked server-side bridge authentication and JSON bodies sent to `POST /api/site-bridge`. No printer URI, shell command, arbitrary file path or credential is accepted. Users directly authorize each physical print. Printer aliases are unique per owner, case-insensitive. Use `get_printers` to resolve a requested alias to its registered ID; never choose an arbitrary device for an ambiguous request.

- `{"tool":"get_printers"}` returns registered printer IDs, aliases, models, worker IDs and fixed monochrome Letter defaults.
- Stage one PNG, JPEG, WebP or PDF exactly as described in [Site bridge file handoff](site-bridge.md#file-handoff). Use a fresh task/request UUID, original file bytes and digest. The image upload is private, limited to 4 MiB, and bound transactionally to the native job rather than an agent task.
- `{"tool":"print_document","request_id":"<upload request UUID>","attachment_id":"<staged ID>","printer_id":"<registered ID>"}` queues a one-copy, monochrome, single-sided job. Repeat only using identical arguments and request UUID if the API response is lost. Do not generate a replacement ID for an uncertain physical print.
- `{"tool":"get_print_status","job_id":"<request UUID>"}` retrieves the saved job status and printer job ID if available. The external connector should expose direct actions, not run a natural-language agent to print.

## Invariants and limitations

- The printer configuration is owner and worker scoped. Registration accepts only an explicit candidate from that worker's completed discovery within 30 minutes; no arbitrary server-side URL input. The local worker pins private IPv4 addresses, revalidates physical UUID/model and capability/media before submission and never falls back to color.
- Every job is claimed atomically. The worker must obtain an explicit one-time begin transition before calling Print-Job. Lost begin responses stop before printing. An interrupted submission is uncertain and never requeued; even a stale claimed job expires into failed/uncertain state, not a retry. Check physical history before a separately authorized replacement.
- Test pages are fixed single-page Letter documents. Image files are decoded with bounded pixels and embedded as grayscale in a Letter PDF with margins. PDFs use the existing safe validation and grayscale pipeline. Native jobs cap documents at 100 pages and print one copy.
- The browser can discover, register, rename, remove and print test pages; document printing currently goes through the private Site attachment bridge. There is no browser upload UI in this initial version. Default mode is intentionally fixed to monochrome, Letter and simplex; no color or multi-copy controls.
- Network printer configuration is private, not in Git. The worker checks existing local profiles rather than downloading printer-provided drivers. Discovery is bounded to 12 local endpoints per run. IPv6-only printers and other paper sizes are not supported in this version.
- Native jobs share the worker's scheduler and owner wake-up channel but are independent of model usage, agent tasks and their retry mechanism. The normal idle polling fallback remains available. A worker processes at most one native job at a time; other agent jobs may run simultaneously. A dead worker's stale native lease is surfaced when the worker reconnects and claims again.
