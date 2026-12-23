# Relay laptop worker

The worker makes outbound HTTPS requests to Relay. It exposes no remote listening
port; vehicle-browser checks briefly use an authenticated loopback-only proxy
to enforce public-network destinations without replacing Chromium's TLS/HTTP.
An offline laptop simply leaves runs in the queue. A running worker
claims and processes up to five runs at once; additional runs remain queued
until an agent slot becomes available.

## Run it

Use Node.js 22 or newer (`node --version` to check).

Create a worker token in Relay's **Worker setup** panel, then run this command
in an interactive terminal on your worker machine:

```bash
npm run worker:service:install
```

This command handles guided setup, dependency installation, and starting the
background service. If `.env.worker` is missing or incomplete, setup asks for
your Relay URL, worker token, and backend settings and saves them in a
gitignored, owner-readable-only file. Valid existing settings are reused;
you do not need to run `npm run setup` separately.

To change settings later, run `npm run setup -- --mode worker`, then rerun the
service installer. For foreground-only use, run that setup command without
installing the service.

The recommended backend is your locally installed Codex CLI. It reuses your
ChatGPT/Codex login, so it does not require an OpenAI API key or API billing
balance. Authenticate Codex and GitHub as the same local user that will run the
worker:

```bash
codex login
codex login status
gh auth login
gh auth status
```

On a headless Raspberry Pi, use `codex login --device-auth`. Guided setup records
the absolute Codex executable path, your current command search path, and the one
directory the agent may change. Capturing the path ensures background workers
can still find Homebrew and user-installed tools. When `RELAY_CODEX_MODEL` is
unset or empty, Relay omits `--model` and uses the installed Codex CLI's default
model, restoring the behavior from before the forced GPT-6.2 Sol default.
A nonempty `RELAY_CODEX_MODEL` is passed to the CLI as an explicit override.
Because Relay uses `--ignore-user-config`, a model in the user's `config.toml`
does not apply. The built-in default depends on the installed CLI version and
its model catalog; Relay does not assume a particular model name.

If a worker has `RELAY_CODEX_MODEL=gpt-6.2-sol` explicitly configured and reports
a model-access error, clear that setting in the managed checkout's `.env.worker`
and restart the service to return to the CLI default. Use `worker:doctor` to
verify the running user's access before selecting another explicit model.

### Choosing a model

For routine Relay coding and document tasks, start by evaluating GPT-6.2 Sol
(`gpt-6.2-sol`). For difficult debugging across services or larger changes,
evaluate GPT-6.2 Astra (`gpt-6.2-astra`). This follows the
[official OpenAI model guidance](https://developers.openai.com/codex/models/)
reviewed on November 18, 2026. Availability depends on the account and client;
these recommendations do not establish access for this worker.

Next, confirm the candidate is available to the worker's authenticated Codex
client and compare a few representative tasks for correctness, completion time,
and usage. Start with the client's default reasoning effort. After a successful
trial, explicitly set `RELAY_CODEX_MODEL=gpt-6.2-sol` in the worker environment
and restart the worker at a suitable time. Keep the previous setting for rollback.
This is a recommendation, not a change to the running worker.

An empty `RELAY_CODEX_MODEL` omits `--model`, leaving selection to Codex. It does
not guarantee a particular GPT version over time. Pinning a tested model makes
selection explicit, although it does not freeze the model's implementation.
Recheck availability and quality before future upgrades. The current worker
setting applies to every task; automatic routing between Sol and Astra would
require a separate change.

The OpenAI Responses API remains available by choosing it during setup or by
setting `RELAY_WORKER_BACKEND=openai`; that backend still requires
`OPENAI_API_KEY`.

Start the poller in the foreground with:

```bash
node --env-file=.env.worker worker/index.mjs
```

Once setup and installation finish, the command exits and returns your shell
prompt. The worker runs independently in the background; you can close the
terminal or disconnect SSH. The installer does not keep streaming worker logs.

The service installer supports macOS and Linux (including Raspberry Pi OS).
Node.js 22+, Git, npm, and any selected backend tools must already be installed.
Cancelling setup or leaving it incomplete stops installation.

The installer checks the Node version, `.env.worker`, required tools, and (for
Codex) the executable and workspace paths before downloading anything. In a
noninteractive session, missing configuration produces instructions instead of
waiting for input. Git and npm output is shown while installing; dependency
installation can take several minutes on a Pi and times out after ten minutes
if it does not finish.

The managed install also downloads Playwright's Chromium build and launches a
local smoke-test page before starting the service. Automatic updates repeat
browser provisioning when dependencies change and refuse to restart into a
browser version that cannot launch. On Linux, a failed launch may require the
host packages reported by Playwright; install those once and rerun worker setup.

The first vehicle configuration check also downloads Chromium if it is missing,
covering upgrades performed by an older updater that only installed the npm
package. Concurrent checks share that download. There is no service reinstall
required for this case. If the launch reports missing Linux libraries, run
`npx playwright install-deps chromium` from the managed worker checkout (this may
ask for `sudo`), then retry **Check battery & motor**. Use the same OS user who
runs the worker service. Browser login is unnecessary.

On Linux, including Raspberry Pi OS, installation checks that systemd lingering
is enabled for the current user and enables it when necessary. That one-time
change may prompt for `sudo`; it is required for the user service to survive the
last SSH logout and start again at boot. Verify both the service and persistence
setting with (status prints full lines without a pager):

```bash
npm run worker:service:status
```

If lingering is disabled in a noninteractive session, the installer exits with
instructions to run `sudo loginctl enable-linger "$USER"` and retry. It also
checks that the systemd user session is available before installing dependencies.

To repair an older service reporting `Loaded: bad-setting`, update your checkout
to the latest `main`, ensure Node.js 22 or newer is active, and rerun
`npm run worker:service:install` to regenerate the unit.

The service installer creates a dedicated worker clone, separate from your
project workspaces and the checkout used to install it. While idle, that clone
checks `origin/main` every five minutes. A clean fast-forward is applied and the
native service restarts the worker, so merged worker changes require no manual
update. Active runs are never interrupted.

Set `RELAY_WORKER_AUTO_UPDATE=off` in `.env.worker` before installing to disable
updates. Run `npm run worker:service:update` from the managed clone to check
immediately. Updates are refused if the clone is dirty or diverged; network and
validation failures leave the current process running and retry later.
Dependency-changing automatic updates allow npm up to ten minutes on slower
workers; other update commands retain a one-minute timeout.

While idle, Relay also updates the Codex CLI on worker startup and every 24 hours
afterward. It runs maintenance before claiming new work, waits for active tasks
to finish, and verifies the configured executable's version after updating.
Global npm installations are detected through `RELAY_CODEX_PATH` and upgraded
with `@openai/codex@latest` at their owning prefix, including older CLIs without
`codex update`. Other installations use native `codex update`.

Codex updates inherit `RELAY_WORKER_AUTO_UPDATE=on` from the managed service.
Set `RELAY_CODEX_AUTO_UPDATE=off` in the managed checkout's `.env.worker` and
restart the service to disable only Codex updates. A foreground worker can opt
in with `RELAY_CODEX_AUTO_UPDATE=on`. Existing model overrides and logins are
preserved. A blank `RELAY_CODEX_MODEL` continues to use the installed CLI default.

Updates run as the worker service user with closed stdin and a ten-minute
deadline. Failure, unsupported installation methods, or insufficient permissions
produce a bounded log message and leave the worker polling. Relay does not use
sudo or upgrade project-local npm installations. The next daily check retries
failed updates; restarting the worker also triggers a fresh check. Installer
output, task contents, and credentials are not logged. Post-update validation
checks executable startup/version; use `worker:doctor` to verify account/model
access if replies still fail.

`npm run worker` remains available when the required values are already
exported into the current shell or supplied by another secret manager.

The API backend is text-only and declares no tools. The Codex backend launches
the installed `codex` executable directly as the local user, from the configured
workspace. That gives tasks the machine's normal Git, GitHub CLI, package
managers, language toolchains, network, credential helpers, and keychain access.
It also explicitly enables the Google Calendar plugin while continuing to ignore
the rest of the user's Codex configuration. Connect and authorize Google Calendar
in Codex once; Relay can then read calendar context and carry out explicitly
requested event changes without asking for a second confirmation. New events
default to the writable **Keusch** calendar unless the task names another one.

Timed calendar events and downloadable `.ics` suggestions default to two hours
when the date and start time are confirmed but no end time or duration is given.
The worker notes when this default is used so the owner can adjust it. Explicit
end times and durations are preserved; missing dates or start times and
conflicting times still require clarification. Date-only deadlines remain all-day.

Relay starts `codex exec` with Codex's built-in `workspace-write` sandbox,
automatic approval review, and network access. Approval-gated connector writes
are reviewed against the task instead of being rejected by a non-interactive
`never` policy. Project files can only be changed inside the primary workspace
set by `RELAY_CODEX_WORKSPACE`; normal operating-system temporary directories
remain available so developer tools work. Tools that keep required state
elsewhere can be granted narrowly scoped writable directories with the optional,
path-delimited `RELAY_CODEX_ADDITIONAL_WRITABLE_DIRS` setting (`:` on macOS and
Linux, `;` on Windows). For example:

```dotenv
RELAY_CODEX_ADDITIONAL_WRITABLE_DIRS=/home/pi/.config/hey-cli
```

Relay resolves and validates every configured directory before launching Codex,
then passes each one as `codex exec --add-dir <DIR>`. These directories are only
for installed tools that require their external state; project files,
worktrees, deliverables, and result documents must remain in
`RELAY_CODEX_WORKSPACE`. This is deliberately not
`danger-full-access`. User Codex configuration, web search, and custom execution
rules are ignored so they cannot silently widen the worker's permissions; Google
Calendar is the sole explicitly enabled user plugin.

The worker token and API/database secrets are removed before Codex starts. Other
local environment and credential-helper access are preserved intentionally for
this personal, single-user worker. Tasks can inspect Actions, push, and create
pull requests with the existing `gh auth login` identity. External changes are
still prompt-governed: the worker policy tells Codex to make them only when the
task asks.

Only the run ID, status, and bounded error category are written to stdout; task
instructions, results, credentials, model responses, and raw Codex diagnostics
are not logged.

### Immediate Codex failures

If a reply immediately fails, run this from the managed worker checkout as the
same OS user that runs the worker service:

```bash
npm run worker:doctor
```

The command loads that checkout's `.env.worker`, checks the configured Codex
version, and sends a fixed diagnostic prompt through the same workspace,
environment, login and model settings as normal tasks and chat. It makes one
model request with a 30-second deadline, asks for no tool use or external actions,
and does not replay the failed message. The report includes the selected model,
CLI version, and a redacted terminal error from this probe. It does not change
configuration, refresh logins, or fall back to another model.

Normal run errors now distinguish model access, expired authentication,
unsupported CLI flags, unwritable state, full disks, configuration errors,
context limits, lost connections, and process termination. Unknown errors point
to this command. Earlier failures keep their original stored error; retry after
the worker updates to get a new category.

Codex run errors include a suffix such as
`[Codex 0.167.0; Relay a1b2c3d4e5f6; model CLI default]`. This identifies the
actual executable version, worker source revision, and explicit model or CLI
default selection. A failed version lookup reports `unavailable` or `unknown`
while preserving the original error. The CLI default label is not a claim about
the resolved model name; that depends on the installed CLI and its catalog.

## Long-running tasks and heartbeats

Agent runs renew their heartbeat every 30 seconds, including while Codex runs,
documents upload, and the completion or failure request finishes. Each Relay
request has a 30-second deadline covering both response headers and body.
A stalled heartbeat times out so the next interval can renew the run; slow
requests do not accumulate queued renewals. These deadlines do not limit the
total task duration.

Relay marks a run failed when its last heartbeat is over five minutes old. The
message **Worker heartbeat expired** means renewals stopped reaching Relay;
it is independent of the Codex execution limit. Codex defaults to 15 minutes per
task, configurable with `RELAY_CODEX_TIMEOUT_MS` in `.env.worker`. Reaching that
limit reports **Codex CLI timed out** instead. Increasing that setting does not
fix heartbeat failures.

For an expired run, check worker service logs for **Heartbeat failed for** and
verify the worker is on the current revision. A sleeping/offline machine or
stopped worker cannot renew a run. Review any partial external changes before
retrying because expiration does not undo them.

## Task results

Relay displays a text/Markdown result for each run. Codex-backed workers may
also declare up to 10 private result documents from inside their configured
workspace: Markdown, plain text, PDF, CSV, JSON, or iCalendar (`.ics`). Each document is limited to
10 MB and all documents together are limited to 25 MB. Agents include important
deliverables, validation, and limitations directly in Markdown even when they
attach documents. The direct OpenAI backend remains Markdown-only.
Normal `http` and `https` links work, including links to websites, commits, and
pull requests. Local paths are never shown in Relay; uploaded documents appear
under the result with authenticated download controls.

For branch-based repository tasks, agents create a dedicated branch and linked
worktree inside the configured workspace before editing. They first inspect the
current checkout and existing worktrees, and do not reuse a checkout containing
changes from another task or pull request.

## Protocol

All endpoints use `Authorization: Bearer <worker token>`.

- `POST /api/worker/runs/claim` atomically claims the oldest queued run for the
  token owner, or returns `204` when no work is available.
- `POST /api/worker/runs/:id/heartbeat` renews the worker's active agent run.
- `POST /api/worker/runs/:id/documents` stages a validated document for the
  worker's active run.
- `POST /api/worker/runs/:id/complete` accepts a Markdown result, optional
  structured artifacts, and the exact IDs of successfully staged documents.
- `POST /api/worker/runs/:id/fail` records a bounded error message.

Software tasks can edit repositories and use GitHub from the configured
workspace today. Structured `branch`, `commit`, `pull_request`, and `check`
artifacts remain future work; current tasks return those details in Markdown.

### Codex tool suggestions

Relay passes `-c features.tool_suggest=false` to both the warm app server and
`codex exec` by default. This skips suggestions for additional tools. With
Codex 0.179.0 it avoids repeatedly reading a large remote plugin catalog
during turns. Connected tools, Google Calendar and shell access remain enabled.

To restore the previous behavior, set `RELAY_CODEX_TOOL_SUGGEST=on` in the
worker environment and restart the worker. This omits the override so Codex
uses its own settings. Remove the variable and restart to reapply Relay's default.

### Warm Codex chat

The Codex worker uses a persistent local Codex app server over stdio by default
for text chats at every reasoning effort. No environment change is needed. Set
`RELAY_CODEX_WARM_CHAT=off` and restart the worker to opt out.
Review the service account's Codex configuration, rules, hooks and plugins.
The experimental app server can load local settings because it lacks the
`exec` flags that ignore user configuration and rules. Use a trusted configuration.
The worker checks the workspace, writable roots, sandbox mode, approval policy
and reviewer before sending the prompt.

The first text chat starts the server. Each chat gets a new ephemeral thread
and releases it on completion. Greetings and simple replies request low effort.
Ordinary follow-ups retain the configured reasoning effort. Both request Fast
service, including on CLI fallback, which may increase usage. High-effort
requests reuse the server without requesting Fast. Concurrent chats, images
and non-chat tasks use the existing CLI. Startup or configuration
failures fall back to the CLI within the remaining time budget and skip warm
setup for the next 60 seconds. A later eligible chat retries setup. After turn
submission Relay never retries automatically through the CLI, since a tool may
already have run. A turn failure or Codex update discards the server.

Compare the same sequence of greetings and follow-ups with warm mode on and
off. In the browser debug console, compare median `sendToFirstAnswerMs` for
runs with answer text. This measures the first render containing result Markdown,
which currently arrives with the completed reply. Progress updates do not count.
In the worker's `Chat latency` log, separate the cold start from runs with
`codex.reused=true`. Compare median `runnerMs` and `totalMs`. Both paths log
requested effort and Fast mode. The server path also records thread settings
(`effectiveEffort`, `fast`), setup durations (`readyMs`, `threadMs`), elapsed
time to the first agent text delta including commentary (`firstTextMs`, when
available), and `turnMs`. A setup fallback records `fallbackMs` and a fixed
`fallbackReason` (e.g. `initialize`, `thread-start`, `thread-config` or
`setup-timeout`) with `transport=exec`. Skipped warm attempts record
`warmSkipped=busy` or `warmSkipped=cooldown`. Post-submission failures record
`warmFailureReason`; a failed unsubscribe records `warmCleanupFailed=true`
without dropping a completed reply. These codes contain no raw RPC errors,
stderr, task text or paths. Timings exclude queue and browser rendering time.
Set the option back to `off` and restart to revert.

## Optional direct monochrome printing

The managed install clones the full repository and updates fast-forward it.
Both include `worker/print.mjs`. Codex runs receive its absolute path in
`RELAY_PRINT_HELPER`, even when the task workspace is a separate checkout.
Run the commands below from the configured workspace. For manual use set
`RELAY_PRINT_HELPER` to the absolute path of that script first.

Use trusted local tools. Direct PDF printing needs Node, Ghostscript and CUPS
`ipptool` (Debian packages `ghostscript` and `cups-ipp-utils`). Optional DNS-SD
discovery uses `ippfind`. Skip discovery if multicast is unavailable. No local
queue, running cupsd, service installation or printer default changes are needed.

```bash
node "$RELAY_PRINT_HELPER" discover
node "$RELAY_PRINT_HELPER" inspect ipps://printer.example/ipp/print
```

Discovery only lists endpoints. Verify the physical device and prefer IPPS.
Record the exact URI, printer-uuid, printer-make-and-model and a media-ready
keyword from inspection in a private workspace file `.relay/printers.json`.
Keep a separate backup for a new machine. Never commit device data, pass
credentials in a URI or accept printer mappings from task attachments.

```json
{
  "printers": [
    {
      "alias": "Desk",
      "uri": "ipps://printer.example/ipp/print",
      "uuid": "urn:uuid:11111111-2222-3333-4444-555555555555",
      "model": "Example Printer",
      "media": "na_letter_8.5x11in"
    }
  ]
}
```

For printers using Apple Raster (`image/urf`), add `"ppd": ".relay/device.ppd"`
and `"pageSize": "Letter"` to the printer entry. Use a trusted matching PPD
with Gray support and a page size matching the media. Linux rendering uses
Bash, Ghostscript and the cups-filters pipeline under `/usr/lib/cups/filter`
(pdftopdf, gstoraster and rastertopwg). Every URF page must be 8-bit grayscale,
with complete raster data and a page count matching the validated PDF. Without
a PPD the printer must accept PDF directly.

To reuse an existing trusted extracted Linux toolset, set `"bundle": true`
alongside `"printers"` before inspection. The helper looks in workspace
`.relay-print/usr` for bin, lib (including multiarch libraries and CUPS
filters) and share (one Ghostscript version and fonts). The PPD can point
to `.relay-print/etc/cups/ppd/<device>.ppd`. Tools, profiles and private
configuration stay in the workspace across managed updates. Fresh machines
need these local prerequisites provisioned separately, including Ghostscript
for both PDF and URF validation.

```bash
# Check capabilities and Validate-Job without submitting a document
node "$RELAY_PRINT_HELPER" check Desk document.pdf

# Only after explicit authorization for one monochrome copy
node "$RELAY_PRINT_HELPER" --print Desk document.pdf
```

The alias must resolve uniquely, ignoring case. Both commands verify identity,
readiness, format, media, copies, sides and explicit monochrome support.
Ghostscript interprets every PDF page without generating output, rejecting
PDF errors and warnings before job validation or submission.
Validate-Job and Print-Job require exact success with IPP attribute fidelity,
one copy, one-sided output and print-color-mode=monochrome. A multi-page
PDF still prints all pages. There is no color fallback. Monochrome cannot
guarantee which ink cartridges the device uses.

An accepted job ID confirms submission only. Check printer job history for
completion. If the command times out, loses its receipt or otherwise fails
during submission, **do not retry**. Check the device before considering
another separately authorized job.

### Managed printer aliases

The signed-in Relay **Settings → Printers** page registers a verified printer
to a particular worker and submits deterministic print jobs without Codex.
See [native printer management](../docs/native-printers.md) for prerequisites,
owner-scoped alias registration, Site bridge operations and recovery rules.
The local file instructions above remain supported for manual printing and
pre-provisioned trusted driver profiles.
