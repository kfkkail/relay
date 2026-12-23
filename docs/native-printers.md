# Native printer management

See [fast print](fast-print.md) for alias submission, combined uploads, deployment and measurements.

Relay Settings → Printers supports worker-scoped IPP discovery, explicit registration by alias even if setup is incomplete, non-printing local setup checks, renaming, removal and one-copy test printing. The database stores the confirmed device identity privately; the worker never needs an alias file for registered devices. Existing local `.relay/printers.json` entries and trusted local driver bundles remain usable by the legacy print helper.

## Rollout

1. Apply `20261223030000_native_printers.sql` after the existing Site file and wake-up migrations, followed by the printer setup, driverless labels and `20261223060000_color_photos.sql` migrations in order. Deploy the API/UI and worker together.
2. Update the worker. A worker advertises `native_printers` when `RELAY_CODEX_WORKSPACE` is configured; native jobs run without starting Codex. Keep trusted IPP/Ghostscript/CUPS utilities installed as described in [the worker guide](../worker/README.md). A supported PDF printer needs no PPD. Apple Raster printers can use the existing trusted PPD or the direct local Ghostscript URF renderer when the printer advertises W8 and a supported resolution. Direct mode does not generate, download or install a printer-specific driver. A worker still needs IPP utilities and Ghostscript with URF support (e.g. install the distribution-signed cups-ipp-utils and ghostscript packages on Debian-based hosts if missing; no cloud-initiated sudo).
3. On the signed-in Relay site, open Settings → Printers, select the online worker, discover and register Office. Confirm the physical printer and model. Discovery uses local DNS-SD and existing locally configured printer endpoints, pinning private IPv4 addresses on port 631. If a printer changes IP, remove the old registration and discover/register again. Reserve the IP on the router where possible.
4. Select **Set up printer** if readiness is incomplete. Relay searches the existing workspace profiles (including .relay and the extracted bundle), tries the verified local IPPS endpoint and validates a generated test document without submitting it. Relay prefers advertised direct grayscale URF to a PPD for raster devices, with strict grayscale, dimensions, resolution, simplex, and page-count verification. If the required local utilities are absent, install them from the worker’s trusted OS package repository and recheck. Verify a single test page explicitly. Status distinguishes printer acceptance from verified completion. The worker records acceptance immediately and checks job history once; a printer that does not expose history remains accepted, not falsely marked complete.
5. For ChatGPT printing, republish the external private Site connector with the new tool contract below; this repository does not update that separate Site.

## Site bridge tools

All calls use existing owner-checked server-side bridge authentication and JSON bodies sent to `POST /api/site-bridge`. No printer URI, shell command, arbitrary file path or credential is accepted. Users directly authorize each physical print. Printer aliases are unique per owner, case-insensitive. Use `get_printers` to resolve a requested alias to its registered ID; never choose an arbitrary device for an ambiguous request.

- `{"tool":"get_printers"}` returns registered printer IDs, aliases, models, worker IDs, readiness and reason, and the current mode and detected media. Do not submit a print for a printer with supported=false; ask the owner to run setup.
- Stage one PNG, JPEG, WebP or PDF exactly as described in [Site bridge file handoff](site-bridge.md#file-handoff). Use a fresh task/request UUID, original file bytes and digest. The image upload is private, limited to 4 MiB, and bound transactionally to the native job rather than an agent task.
- `{"tool":"print_document","request_id":"<upload request UUID>","attachment_id":"<staged ID>","printer_id":"<registered ID>"}` queues a one-copy, monochrome, single-sided job. Repeat only using identical arguments and request UUID if the API response is lost. Do not generate a replacement ID for an uncertain physical print.
- `{"tool":"get_print_status","job_id":"<request UUID>"}` retrieves the saved job status and printer job ID if available. The external connector should expose direct actions, not run a natural-language agent to print.

## Invariants and limitations

- The printer configuration is owner and worker scoped. Registration accepts only an explicit candidate from that worker's completed discovery within 30 minutes; no arbitrary server-side URL input. The local worker pins private IPv4 addresses, revalidates physical UUID/model and capability/media before submission and never falls back to color.
- Every job is claimed atomically. The worker must obtain an explicit one-time begin transition before calling Print-Job. Lost begin responses stop before printing. An interrupted submission is uncertain and never requeued; even a stale claimed job expires into failed/uncertain state, not a retry. Check physical history before a separately authorized replacement.
- Office test pages are single-page Letter documents; supported Brother label tests use detected media. A label attachment is restricted to one page. Image files are decoded with bounded pixels and embedded as grayscale in a Letter PDF with margins. PDFs use the existing safe validation and grayscale pipeline. Native jobs cap documents at 100 pages and print one copy.
- The browser can discover, register, rename, remove, check local setup and print test pages; document printing currently goes through the private Site attachment bridge. There is no browser upload UI in this initial version. Default mode is monochrome and simplex, using Letter for office printers or detected label media. Color is reserved for explicit photo requests.
- Network printer configuration is private, not in Git. The worker checks existing local profiles rather than downloading printer-provided drivers. Discovery is bounded to 12 local endpoints per run. IPv6-only printers and office paper sizes other than Letter remain unsupported.
- Native jobs share the worker's scheduler and owner wake-up channel but are independent of model usage, agent tasks and their retry mechanism. The normal idle polling fallback remains available. A worker processes at most one native job at a time; other agent jobs may run simultaneously. A dead worker's stale native lease is surfaced when the worker reconnects and claims again.

## 5 × 7 glossy color photos

Load glossy paper and set the printer to 5 × 7 in and glossy. Discover or recheck setup in Settings → Printers. Confirm **Color photo · 5 × 7 in glossy**. Setup uses Validate-Job without submitting a page. **Print color test photo** separately confirms one physical sheet with RGB bars. After switching back to Letter, recheck setup before printing documents.

Expose `print_photo` in the private Site connector and require an explicit request for a color photo on the selected printer. Use the same staged upload and status flow as documents with this body:

```json
{
  "tool": "print_photo",
  "request_id": "<upload request UUID>",
  "attachment_id": "<staged ID>",
  "printer_id": "<registered ID>"
}
```

Relay accepts one JPEG, PNG or WebP up to 4 MiB and 25 megapixels. It applies EXIF orientation, flattens transparency on white and centers the entire image with a minimum 12-point margin. Landscape images rotate to fit. Cropping, borderless output, PDFs and multiple copies are unavailable in this mode. The local CLI stays monochrome.

The printer must report a single loaded `na_5x7_5x7in` with 127 × 177.8 mm dimensions and `photographic-glossy` stock, color mode and SRGB24 URF at a supported resolution. Relay checks those values again for submission and requests exact size and type with IPP fidelity. A stock or mode mismatch blocks the job. No hardware-specific color calibration is applied.

## Brother QL-810W / QL-810Wc

Setup detects the reported loaded roll rather than the printer default. For an unambiguous fixed-size label with a supported keyword, Relay uses its reported dimensions (10–63 mm width, 10–300 mm length). On the Brother 62 mm continuous roll (`roll_current_62x0mm`), send a **one-page PDF with a 62 mm page width**. The page height sets the cut length. For example, a 62 × 24 mm PDF requests a 24 mm cut. Use the page size, including margins, rather than the bounding box of the artwork. Relay accepts width rounding within 0.2 mm and rounds the height to the nearest 0.01 mm. Images, setup tests and PDFs with other widths retain the 50 mm default.

The loaded roll must advertise support for the 50 mm setup size and the requested cut. Relay restricts lengths to 10–300 mm within that advertised range. It checks the range again after authorization, before sending the single grayscale URF page. Unsupported cuts fail instead of silently resizing. Leave room for the printer margins below. Deploy the worker before using variable lengths. Older workers fit every page to 50 mm. No database or print request schema change is required.

The Office WF-3720 and Brother advertised W8/300 dpi; Relay Pi's Ghostscript 10.05.1 can generate URF. The verified Brother 62 × 50 mm request uses source main, media type roll, top/bottom margins 3.03 mm and left/right margins 1.54 mm. These values are scoped to the exact supported roll keyword, with IPP fidelity required.
