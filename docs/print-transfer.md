# Native print transfer

The private ChatGPT Site advertises an optional top-level `file` via
`_meta["openai/fileParams"]` on print_document. Provide one host-managed
file, inline bytes with their SHA-256, or a staged attachment from this same
request. Never invent a download URL or send it to the Relay backend.
The Site accepts HTTPS file downloads only from the configured OpenAI
content hosts, with no credentials or redirects, up to 4 MiB. It checks
the file signature and forwards a binary body and digest. If the client
does not support references, retain the existing inline path. For unknown
print outcomes check status and keep the original request ID.

For inline Letter PNG jobs, set media to `na_letter_8.5x11in`. Relay verifies
the original file before automatically compacting large PNGs for the storage
and worker transfer. It retains a smaller rendition only when saving over
10%. The rendition includes the source digest so two inputs with identical
printed pixels remain distinct on replay. The stored rendition's digest
and size drive the existing worker integrity checks. Midtones remain unless
the caller explicitly requests line_art. This does not compress the initial
host download. For local files use scripts/prepare-print-file.mjs before
transfer. Staged attachments, PDFs, labels and photo jobs are unchanged.

Direct grayscale Letter raster jobs use a single isolated child and check
the downloaded digest before decoding. The initial probe overlaps download.
A worker may reuse stable capabilities for the same profile for 60 seconds.
Validate-Job and the final live check of identity, readiness, paper and
capabilities remain mandatory. Compare worker_to_accept_ms and accepted_at
instead of summing overlapping stages.
