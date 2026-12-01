import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { Copy } from "../i18n";
import type {
  LauncherApi,
  PerformanceSnapshot,
  PerformanceTurnRecord,
} from "../types";

type View = "overview" | "browser" | "turns" | "benchmarks";

const VIEWS: { id: View; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "browser", label: "Browser & Tabs" },
  { id: "turns", label: "Turn Metrics" },
  { id: "benchmarks", label: "Benchmarks" },
];

const TIMINGS: [string, string][] = [
  ["totalMs", "Total lease duration"],
  ["acquireMs", "Launcher acquisition"],
  ["sameKeyWaitMs", "Same-key wait"],
  ["slotWaitMs", "Available slot wait"],
  ["tabAllocationMs", "Tab allocation"],
  ["pageLoadMs", "Initial page load"],
  ["cdpConnectionMs", "CDP connection & page selection"],
  ["workerInitializationMs", "Worker initialization"],
  ["navigationMs", "Navigation"],
  ["providerPreparationMs", "Provider preparation"],
  ["baselineCaptureMs", "Response baseline"],
  ["promptInsertionMs", "Prompt insertion"],
  ["promptSubmissionMs", "Prompt submission"],
  ["timeToSubmitMs", "Time to first submission"],
  ["timeToFirstTextMs", "Submission to observed text"],
  ["responseWaitMs", "Response wait"],
  ["responseExtractionMs", "Response extraction"],
  ["conversationResolutionMs", "Conversation resolution"],
  ["cleanupMs", "Worker cleanup"],
];

function duration(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return "—";
  return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} s`;
}

function numeric(value?: number, suffix = ""): string {
  return value === undefined || !Number.isFinite(value)
    ? "—"
    : `${Number(value.toFixed(1)).toLocaleString()}${suffix}`;
}

function memory(value?: number): string {
  return value === undefined ? "—" : `${(value / 1024).toFixed(1)} MiB`;
}

function time(value: number): string {
  return new Date(value).toLocaleTimeString();
}

function percentile(values: number[], fraction: number): number | undefined {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] : undefined;
}

function metricValues(turns: PerformanceTurnRecord[], field: string): number[] {
  return turns.flatMap(turn => {
    const value = turn.timings[field];
    return typeof value === "number" && Number.isFinite(value) ? [value] : [];
  });
}

function Metric({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="performance-metric">
      <span>{label}</span>
      <strong>{value}</strong>
      {note ? <small>{note}</small> : null}
    </div>
  );
}

function DataTable({ label, headers, children }: {
  label: string;
  headers: string[];
  children: ReactNode;
}) {
  return (
    <div className="performance-table-wrapper" role="region" aria-label={label} tabIndex={0}>
      <table className="performance-table" aria-label={label}>
        <thead><tr>{headers.map(header => <th key={header} scope="col">{header}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function PerformanceSurface({ api, copy }: { api: LauncherApi; copy: Copy }) {
  const [snapshot, setSnapshot] = useState<PerformanceSnapshot | null>(null);
  const [sessionId, setSessionId] = useState("");
  const [name, setName] = useState("");
  const [view, setView] = useState<View>("overview");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selectedTurnKey, setSelectedTurnKey] = useState("");

  useEffect(() => {
    if (busy) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const result = await api.getPerformance(sessionId || undefined);
        if (!cancelled) {
          setSnapshot(result);
          setError("");
        }
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (!cancelled) timer = setTimeout(refresh, 5000);
      }
    };
    void refresh();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [api, sessionId, busy]);

  const session = snapshot?.selected;
  const recording = Boolean(snapshot?.recordingId);
  const sample = session?.samples.at(-1);
  const turns = useMemo(() => session?.turns ?? [], [session]);
  const completed = useMemo(() => turns.filter(turn => turn.status === "completed"), [turns]);
  const recent = useMemo(() => turns.slice(-100).reverse(), [turns]);
  const events = useMemo(() => session?.tabEvents.slice(-100).reverse() ?? [], [session]);
  const turnKey = (turn: PerformanceTurnRecord) => `${turn.traceId}:${turn.timestamp}`;
  const selectedTurn = recent.find(turn => turnKey(turn) === selectedTurnKey);

  async function toggleRecording() {
    if (busy || !snapshot) return;
    setBusy(true);
    setError("");
    try {
      const result = recording
        ? await api.stopPerformanceRecording()
        : await api.startPerformanceRecording(name.trim());
      setSnapshot(result);
      setSessionId("");
      setSelectedTurnKey("");
      if (!recording) setName("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="content-surface">
      <div className="content-scroll performance-surface">
        <header className="surface-header">
          <span>Diagnostics</span>
          <h1>{copy.performance}</h1>
          <p>Record a baseline of browser resources, tab lifecycle and turn latency before optimizing allocation.</p>
        </header>

        <div className="performance-recording-panel">
          <div className="performance-toolbar">
            <div className="performance-recording-status" role="status">
              <span className={recording ? "performance-dot is-recording" : "performance-dot"} />
              {recording ? "Recording" : snapshot ? "Not recording" : "Loading…"}
            </div>
            <div className="performance-actions">
              {!recording ? (
                <input
                  aria-label="Recording name"
                  placeholder="Session name (optional)"
                  value={name}
                  maxLength={100}
                  onChange={event => setName(event.target.value)}
                  disabled={busy}
                />
              ) : null}
              <button type="button" className="button-primary" disabled={busy || !snapshot} onClick={() => void toggleRecording()}>
                {busy ? "Saving…" : recording ? "Stop recording" : "Start recording"}
              </button>
            </div>
          </div>
          <p className="performance-muted">
            Recording continues when you leave this page. Only diagnostic metadata is collected; no prompts or response text.
          </p>
          <label className="performance-session-picker">
            <span>Recording session</span>
            <select value={sessionId} onChange={event => { setSessionId(event.target.value); setSelectedTurnKey(""); }} disabled={busy}>
              <option value="">Latest / active session</option>
              {snapshot?.sessions.slice().reverse().map(item => (
                <option key={item.id} value={item.id}>
                  {item.name} · {item.turnCount} turns{item.id === snapshot.recordingId ? " · Recording" : ""}
                </option>
              ))}
            </select>
          </label>
        </div>

        {error ? <p className="performance-warning" role="alert">{error}</p> : null}
        {snapshot?.storageError ? <p className="performance-warning" role="alert">Unable to persist performance history. Recording data may be lost after closing the Launcher.</p> : null}
        {session?.interrupted ? <p className="performance-warning">This recording was interrupted by a Launcher restart.</p> : null}
        {session && Object.values(session.dropped).some(count => count > 0) ? (
          <p className="performance-warning">History limit reached. Older records omitted: {session.dropped.samples} samples, {session.dropped.turns} turns, {session.dropped.tabEvents} tab events.</p>
        ) : null}

        <nav className="performance-navigation" aria-label="Performance views">
          {VIEWS.map(item => (
            <button
              key={item.id}
              type="button"
              className={`usage-range-pill${view === item.id ? " is-active" : ""}`}
              aria-pressed={view === item.id}
              onClick={() => setView(item.id)}
            >{item.label}</button>
          ))}
        </nav>

        {!session ? (
          <div className="performance-empty">Start a recording, run your normal browser workflow, then return here to inspect the collected measurements.</div>
        ) : (
          <>
            <p className="performance-muted">
              {session.name} · {new Date(session.startedAt).toLocaleString()} · {session.endedAt ? "Finished" : "In progress"}
            </p>

            {view === "overview" ? (
              <>
                <div className="performance-grid">
                  <Metric label="Electron CPU" value={numeric(sample?.cpuPercent, "%")} note="Sum across Electron processes" />
                  <Metric label="Electron working set" value={memory(sample?.workingSetKb)} note="May include shared memory" />
                  <Metric label="Running tabs" value={sample ? `${numeric(sample.runningTabs)} / ${numeric(sample.maxTabs)}` : "—"} note="Turn tabs only" />
                  <Metric label="Retained tabs" value={numeric(sample?.retainedTabs)} note="Ready conversations" />
                  <Metric label="Recorded turns" value={String(turns.length)} note={`${completed.length} completed · ${turns.filter(t => t.status === "failed").length} failed`} />
                  <Metric label="Median lease duration" value={duration(percentile(metricValues(completed, "totalMs"), 0.5))} note="Completed turns only" />
                </div>
                <h2 className="section-heading">Resource history</h2>
                <p className="performance-muted">Latest 60 samples. Sampling interval: {numeric((snapshot?.sampleIntervalMs ?? 2000) / 1000, " s")}. Refreshing the page is not required.</p>
                <DataTable label="Resource history" headers={["Time", "CPU", "Working set", "Renderer memory", "Running", "Retained"]}>
                  {session.samples.slice(-60).reverse().map((item, index) => (
                    <tr key={`${item.timestamp}:${index}`}>
                      <th scope="row">{time(item.timestamp)}</th>
                      <td>{numeric(item.cpuPercent, "%")}</td>
                      <td>{memory(item.workingSetKb)}</td>
                      <td>{memory(item.rendererWorkingSetKb)}</td>
                      <td>{numeric(item.runningTabs)}</td>
                      <td>{numeric(item.retainedTabs)}</td>
                    </tr>
                  ))}
                </DataTable>
              </>
            ) : null}

            {view === "browser" ? (
              <>
                <div className="performance-grid">
                  <Metric label="Warm retained tabs" value={numeric(sample?.warmTabs)} />
                  <Metric label="Fresh pool tabs" value={numeric(sample?.preloadedTabs)} />
                  <Metric label="Primary views" value={numeric(sample?.primaryViews)} />
                  <Metric label="Renderer processes" value={numeric(sample?.rendererCount)} />
                  <Metric label="Electron processes" value={numeric(sample?.processCount)} />
                  <Metric label="Same-key waiters" value={numeric(sample?.pendingKeyWaiters)} />
                  <Metric label="Slot waiters" value={numeric(sample?.pendingSlotWaiters)} />
                </div>
                <h2 className="section-heading">Tab lifecycle</h2>
                <p className="performance-muted">{session.tabEvents.length} events recorded. Showing the latest 100.</p>
                <DataTable label="Tab lifecycle events" headers={["Time", "Event", "Provider", "Tab", "Warm", "Page load"]}>
                  {events.map((item, index) => (
                    <tr key={`${item.timestamp}:${index}`}>
                      <th scope="row">{time(item.timestamp)}</th>
                      <td>{item.event}</td>
                      <td>{item.providerId ?? "—"}</td>
                      <td>{item.tabId ?? "—"}</td>
                      <td>{item.warm === undefined ? "—" : item.warm ? "Yes" : "No"}</td>
                      <td>{duration(item.timings.pageLoadMs)}</td>
                    </tr>
                  ))}
                </DataTable>
                {!events.length ? <p className="performance-empty">No tab lifecycle events recorded yet.</p> : null}
              </>
            ) : null}

            {view === "turns" ? (
              <>
                <h2 className="section-heading">Browser turns</h2>
                <p className="performance-muted">Latest 100 finished leases. Timing starts at browser acquisition, not at the original HTTP request. A dash means no measurement was collected.</p>
                <DataTable label="Browser turn timings" headers={["Time", "Provider", "Allocation", "Status", "Acquire", "First text", "Total"]}>
                  {recent.map(turn => (
                    <tr key={turnKey(turn)}>
                      <th scope="row">
                        <button type="button" className="text-button" aria-pressed={selectedTurnKey === turnKey(turn)} onClick={() => setSelectedTurnKey(turnKey(turn))}>
                          {time(turn.timestamp)}
                        </button>
                      </th>
                      <td>{turn.providerId}</td>
                      <td>{turn.allocation ?? "—"}</td>
                      <td>{turn.status ?? "—"}</td>
                      <td>{duration(turn.timings.acquireMs)}</td>
                      <td>{duration(turn.timings.timeToFirstTextMs)}</td>
                      <td>{duration(turn.timings.totalMs)}</td>
                    </tr>
                  ))}
                </DataTable>
                {!recent.length ? <p className="performance-empty">No finished turns recorded yet.</p> : null}
                {selectedTurn ? (
                  <div className="performance-details">
                    <h2 className="section-heading">Turn timing breakdown</h2>
                    <p className="performance-muted">{selectedTurn.providerId} · {selectedTurn.modelId ?? "Model not recorded"} · CDP {selectedTurn.reusedCdp === undefined ? "unknown" : selectedTurn.reusedCdp ? "reused" : "new connection"}</p>
                    <code>{selectedTurn.traceId}</code>
                    <dl className="performance-timing-list">
                      {TIMINGS.filter(([field]) => selectedTurn.timings[field] !== undefined).map(([field, label]) => (
                        <div key={field}><dt>{label}</dt><dd>{duration(selectedTurn.timings[field])}</dd></div>
                      ))}
                    </dl>
                    <p className="performance-muted">Some phases are nested and must not be added together. Worker phase durations may accumulate across retries. First text is a browser observation, not server-side TTFT.</p>
                  </div>
                ) : null}
              </>
            ) : null}

            {view === "benchmarks" ? (
              <>
                <h2 className="section-heading">Cold, fresh pool vs retained acquisition</h2>
                <p className="performance-muted">Descriptive baseline from completed turns in this session. Compare equivalent provider/model/workload conditions before attributing differences to tab reuse.</p>
                <DataTable label="Acquisition baseline" headers={["Allocation", "Turns", "Median acquire", "P95 acquire", "Median total", "P95 total"]}>
                  {(["cold", "fresh_pool", "retained"] as const).map(allocation => {
                    const group = completed.filter(turn =>
                      (turn.acquisitionKind ?? turn.allocation) === allocation);
                    const acquisition = metricValues(group, "acquireMs");
                    const total = metricValues(group, "totalMs");
                    return (
                      <tr key={allocation}>
                        <th scope="row">{allocation}</th>
                        <td>{group.length}</td>
                        <td>{duration(percentile(acquisition, 0.5))}</td>
                        <td>{duration(percentile(acquisition, 0.95))}</td>
                        <td>{duration(percentile(total, 0.5))}</td>
                        <td>{duration(percentile(total, 0.95))}</td>
                      </tr>
                    );
                  })}
                </DataTable>
                <p className="performance-muted">Percentiles use nearest-rank estimation. Small sample sizes are not reliable performance benchmarks.</p>
              </>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
