"use client";
import { continuousRollLabel } from "@/lib/continuous-roll";
import { useEffect, useRef, useState } from "react";
import { Printer, RefreshCw } from "lucide-react";
import { RelayHeader } from "@/components/relay-header";
type Device = {
  uri: string;
  uuid: string;
  model: string;
  media: string;
  supported: boolean;
  format: string;
  reason?: string;
};
type Registered = {
  id: string;
  worker_id: string;
  alias: string;
  device: Device;
};
type Worker = {
  id: string;
  name: string;
  last_seen_at: string | null;
  printer_capable_at: string | null;
};
type Job = {
  id: string;
  kind: string;
  media: string | null;
  worker_id: string;
  printer_id: string | null;
  status: string;
  result?: { devices?: Device[]; message?: string; job_id?: string };
  created_at: string;
  finished_at: string | null;
};
type Dashboard = {
  printers: Registered[];
  workers: Worker[];
  jobs: Job[];
  server_time: number;
};
const empty: Dashboard = {
  printers: [],
  workers: [],
  jobs: [],
  server_time: 0,
};
const labels: Record<string, string> = {
  queued: "Queued",
  working: "Checking",
  submitting: "Submitting",
  accepted: "Accepted — completion unverified",
  completed: "Completed",
  failed: "Failed",
  uncertain: "Uncertain — check printer before retrying",
};
const isPhoto = (device: Device) => device.media === "na_5x7_5x7in";
const modeLabel = (device: Device) =>
  isPhoto(device) ? "Color photo" : "Monochrome";
function mediaLabel(device: Device) {
  if (isPhoto(device)) return "5 × 7 in glossy";
  const roll = continuousRollLabel(device.media);
  if (roll) return roll;
  if (device.media === "na_letter_8.5x11in")
    return /^brother\s+ql-810wc?(?:\s+series)?$/i.test(device.model)
      ? "Roll not detected"
      : "Letter";
  return (
    device.media.match(/_(\d+(?:\.\d+)?x\d+(?:\.\d+)?(?:mm|in))$/)?.[1] ??
    device.media
  );
}
function workerOnline(worker: Worker, now: number) {
  return (
    !!worker.printer_capable_at &&
    !!worker.last_seen_at &&
    now - Date.parse(worker.last_seen_at) < 180_000 &&
    now - Date.parse(worker.printer_capable_at) < 180_000
  );
}
export function Printers({ userEmail }: { userEmail: string }) {
  const [data, setData] = useState(empty);
  const now = data.server_time;
  const [worker, setWorker] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [aliases, setAliases] = useState<Record<string, string>>({});
  const requests = useRef(new Map<string, string>());
  const lock = useRef(false);
  const refresh = async () => {
    const res = await fetch("/api/printers", { cache: "no-store" });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || "Printer settings unavailable.");
    setData(body);
    setWorker((prev) => prev || body.workers[0]?.id || "");
    setLoading(false);
  };
  useEffect(() => {
    let active = true;
    let inFlight = false;
    async function load() {
      if (inFlight) return;
      inFlight = true;
      try {
        const res = await fetch("/api/printers", { cache: "no-store" });
        const body = await res.json();
        if (!res.ok)
          throw new Error(body.error || "Printer settings unavailable.");
        if (active) {
          setData(body);
          setWorker((prev) => prev || body.workers[0]?.id || "");
          setLoading(false);
        }
      } catch (e) {
        if (active) {
          setError(
            e instanceof Error ? e.message : "Printer settings unavailable.",
          );
          setLoading(false);
        }
      } finally {
        inFlight = false;
      }
    }
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  async function action(body: Record<string, unknown>, requestKey?: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    if (requestKey) {
      let id = requests.current.get(requestKey);
      if (!id) {
        id = crypto.randomUUID();
        requests.current.set(requestKey, id);
      }
      body = { ...body, request_id: id };
    }
    try {
      const res = await fetch("/api/printers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!res.ok) {
        if (requestKey && res.status >= 400 && res.status < 500)
          requests.current.delete(requestKey);
        throw new Error(json.error || "Printer operation failed.");
      }
      await refresh();
      if (requestKey) requests.current.delete(requestKey);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Printer operation failed.");
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }
  const latestDiscovery = data.jobs.find(
    (j) =>
      j.kind === "discover" &&
      j.worker_id === worker &&
      j.status === "completed" &&
      j.finished_at &&
      now - Date.parse(j.finished_at) < 1800_000,
  );
  const discoveryPending = data.jobs.some(
    (j) =>
      j.kind === "discover" &&
      j.worker_id === worker &&
      ["queued", "working"].includes(j.status),
  );
  return (
    <main className="app-shell">
      <RelayHeader userEmail={userEmail} />
      <section className="printers-content">
        <header className="printers-heading">
          <div>
            <h1>Printers</h1>
            <p>Manage printers available to your Relay workers.</p>
          </div>
          <button
            className="printer-button secondary"
            disabled={busy}
            onClick={() => void refresh().catch((e) => setError(e.message))}
          >
            <RefreshCw size={16} /> Refresh
          </button>
        </header>
        {error && (
          <p role="alert" className="printer-error">
            {error}
          </p>
        )}
        <section className="printer-section">
          <h2>Registered printers</h2>
          {loading ? (
            <p>Loading printers…</p>
          ) : data.printers.length === 0 ? (
            <p>
              No registered printers. Discover a printer below to get started.
            </p>
          ) : null}
          <div className="printer-grid">
            {data.printers.map((p) => {
              const w = data.workers.find((x) => x.id === p.worker_id);
              return (
                <article key={p.id} className="printer-card">
                  <div className="printer-card-header">
                    <Printer size={24} />
                    <div>
                      <h3>{p.alias}</h3>
                      <p>{p.device.model}</p>
                    </div>
                    <span className="printer-worker">
                      {w && workerOnline(w, now)
                        ? "Worker online"
                        : "Worker unavailable"}
                    </span>
                  </div>
                  <p className="printer-muted">{p.device.uri}</p>
                  <dl className="printer-details">
                    <dt>Worker</dt>
                    <dd>{w?.name ?? "Unknown worker"}</dd>
                    <dt>Defaults</dt>
                    <dd>
                      {modeLabel(p.device)} · {mediaLabel(p.device)} · One-sided
                    </dd>
                    <dt>Status</dt>
                    <dd>
                      {p.device.supported ? "Ready to print" : "Setup required"}
                    </dd>
                    <dt>Format</dt>
                    <dd>
                      {p.device.format === "unsupported"
                        ? "Not verified"
                        : p.device.format.toUpperCase()}
                    </dd>
                  </dl>
                  {!p.device.supported && (
                    <p className="printer-muted">
                      {p.device.reason ||
                        "Check the local printer driver and settings."}
                    </p>
                  )}
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void action({
                        action: "rename",
                        printer_id: p.id,
                        alias: aliases[p.id] ?? p.alias,
                      });
                    }}
                    className="printer-form"
                  >
                    <label>
                      Alias
                      <input
                        maxLength={40}
                        value={aliases[p.id] ?? p.alias}
                        onChange={(e) =>
                          setAliases((a) => ({ ...a, [p.id]: e.target.value }))
                        }
                      />
                    </label>
                    <button
                      className="printer-button secondary"
                      disabled={
                        busy || !aliases[p.id] || aliases[p.id] === p.alias
                      }
                    >
                      Save
                    </button>
                  </form>
                  <div className="printer-actions">
                    <button
                      className="printer-button secondary"
                      disabled={
                        busy ||
                        !w ||
                        !workerOnline(w, now) ||
                        data.jobs.some(
                          (j) =>
                            j.printer_id === p.id &&
                            ["queued", "working", "submitting"].includes(
                              j.status,
                            ),
                        )
                      }
                      onClick={() =>
                        void action(
                          { action: "setup", printer_id: p.id },
                          "setup:" + p.id,
                        )
                      }
                    >
                      {data.jobs.some(
                        (j) =>
                          j.printer_id === p.id &&
                          j.kind === "setup" &&
                          ["queued", "working"].includes(j.status),
                      )
                        ? "Checking setup…"
                        : p.device.supported
                          ? "Recheck setup"
                          : "Set up printer"}
                    </button>
                    <button
                      className="printer-button"
                      disabled={
                        busy ||
                        !p.device.supported ||
                        !w ||
                        !workerOnline(w, now) ||
                        data.jobs.some(
                          (j) =>
                            j.printer_id === p.id &&
                            ["queued", "working", "submitting"].includes(
                              j.status,
                            ),
                        )
                      }
                      onClick={() => {
                        if (
                          window.confirm(
                            "Print one " +
                              modeLabel(p.device).toLowerCase() +
                              " test on " +
                              p.alias +
                              " (" +
                              mediaLabel(p.device) +
                              ")?",
                          )
                        )
                          void action(
                            {
                              action: isPhoto(p.device) ? "photo_test" : "test",
                              printer_id: p.id,
                            },
                            modeLabel(p.device) + ":test:" + p.id,
                          );
                      }}
                    >
                      {isPhoto(p.device)
                        ? "Print color test photo"
                        : p.device.media === "na_letter_8.5x11in"
                          ? "Print test page"
                          : "Print test label"}
                    </button>
                    <button
                      className="printer-button secondary"
                      disabled={busy}
                      onClick={() => {
                        if (
                          window.confirm("Remove " + p.alias + " from Relay?")
                        )
                          void action({ action: "remove", printer_id: p.id });
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
        <section className="printer-section">
          <h2>Discover printers</h2>
          <div className="printer-form">
            <label>
              Worker
              <select
                value={worker}
                onChange={(e) => setWorker(e.target.value)}
              >
                <option value="" disabled>
                  Select a worker
                </option>
                {data.workers.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} ({workerOnline(w, now) ? "online" : "unavailable"})
                  </option>
                ))}
              </select>
            </label>
            <button
              className="printer-button"
              disabled={
                busy ||
                !worker ||
                discoveryPending ||
                !data.workers.some(
                  (w) => w.id === worker && workerOnline(w, now),
                )
              }
              onClick={() =>
                void action(
                  { action: "discover", worker_id: worker },
                  "discover:" + worker,
                )
              }
            >
              {discoveryPending ? "Discovering…" : "Discover network printers"}
            </button>
          </div>
          {latestDiscovery && (
            <div className="printer-grid">
              {(latestDiscovery.result?.devices ?? []).length === 0 ? (
                <p>
                  No network printers discovered. Check the worker’s local
                  network and IPP utilities.
                </p>
              ) : null}
              {latestDiscovery.result?.devices?.map((device, i) => {
                const id = latestDiscovery.id + ":" + i,
                  registered = data.printers.some(
                    (p) =>
                      p.worker_id === worker && p.device.uuid === device.uuid,
                  );
                return (
                  <article className="printer-card" key={id}>
                    <h3>{device.model}</h3>
                    <p className="printer-muted">{device.uri}</p>
                    <p>
                      {registered
                        ? "Registered"
                        : device.supported
                          ? modeLabel(device) +
                            " / " +
                            mediaLabel(device) +
                            " supported"
                          : "Setup required"}
                    </p>
                    {!registered && !device.supported && (
                      <p className="printer-muted">
                        {device.reason ||
                          "Register an alias, then run printer setup."}
                      </p>
                    )}
                    {!registered && (
                      <form
                        className="printer-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void action({
                            action: "register",
                            discovery_id: latestDiscovery.id,
                            candidate: i,
                            alias: aliases[id] ?? "",
                          });
                        }}
                      >
                        <label>
                          Printer alias
                          <input
                            required
                            maxLength={40}
                            placeholder="Office"
                            value={aliases[id] ?? ""}
                            onChange={(e) =>
                              setAliases((a) => ({
                                ...a,
                                [id]: e.target.value,
                              }))
                            }
                          />
                        </label>
                        <button disabled={busy} className="printer-button">
                          {device.supported
                            ? "Register printer"
                            : "Register alias"}
                        </button>
                      </form>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
        <section className="printer-section">
          <h2>Recent activity</h2>
          {data.jobs.length === 0 ? (
            <p>No printer jobs yet.</p>
          ) : (
            <ul className="printer-history">
              {data.jobs.map((j) => (
                <li key={j.id}>
                  <div>
                    <strong>
                      {j.kind === "discover"
                        ? "Printer discovery"
                        : j.kind === "setup"
                          ? "Printer setup"
                          : j.kind === "test"
                            ? j.media === "na_5x7_5x7in"
                              ? "Color test photo"
                              : "Test page"
                            : j.media === "na_5x7_5x7in"
                              ? "Color photo"
                              : "Print document"}
                    </strong>
                    <p>
                      {new Date(j.created_at).toLocaleString()}{" "}
                      {j.result?.job_id
                        ? " · Printer job #" + j.result.job_id
                        : ""}
                    </p>
                    {j.result?.message && <p>{j.result.message}</p>}
                  </div>
                  <span className="printer-status" data-status={j.status}>
                    {labels[j.status] ?? j.status}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </section>
    </main>
  );
}
