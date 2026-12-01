import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Copy } from "../i18n";
import type {
  DiagnosticsLogSettings,
  LauncherApi,
  ResponseParseDetailPayload,
  ResponseParseListSnapshot,
  ResponseParseLogListItem,
  ResponseParseResultKind,
} from "../types";

type DetailTab = "overview" | "extracted" | "normalized" | "parse_result";

const DETAIL_TABS: { id: DetailTab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "extracted", label: "Extracted" },
  { id: "normalized", label: "Normalized" },
  { id: "parse_result", label: "Parse Result" },
];

const KNOWN_PROVIDERS = ["chatgpt", "gemini", "ai-studio", "m365"];
const KNOWN_CATEGORIES = ["parse", "browser", "quota", "loop_guard", "bridge"];
const DEFAULT_STORAGE_SETTINGS: DiagnosticsLogSettings = {
  version: 1,
  enabled: true,
  maxFileMb: 10,
  retentionDays: 7,
  maxRecordKb: 256,
  updatedAt: null,
};
const TIME_RANGES: { id: string; label: string; sinceMs?: number }[] = [
  { id: "all", label: "All retained" },
  { id: "24h", label: "Last 24 hours", sinceMs: 24 * 60 * 60 * 1000 },
  { id: "1h", label: "Last 1 hour", sinceMs: 60 * 60 * 1000 },
];

function formatTime(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : iso;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function resultLabel(kind: ResponseParseResultKind): string {
  if (kind === "protocol_error") return "Parse error";
  if (kind === "runtime_error") return "Runtime error";
  if (kind === "warning") return "Warning";
  if (kind === "tool_calls") return "Tool calls";
  return "Final answer";
}

function CopyTextButton({
  label,
  text,
}: {
  label: string;
  text: string | undefined;
}) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [announcement, setAnnouncement] = useState("");
  const timerRef = useRef<number | undefined>(undefined);
  const lastAnnouncementRef = useRef("");

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    };
  }, []);

  const announce = (ok: boolean) => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    let message = ok ? `${label}: Copied` : `${label}: Copy failed`;
    if (message === lastAnnouncementRef.current) {
      message += "\u00A0";
    }
    lastAnnouncementRef.current = message;
    setStatus(ok ? "copied" : "failed");
    setAnnouncement(message);
    timerRef.current = window.setTimeout(() => {
      setStatus("idle");
      setAnnouncement("");
    }, 2000);
  };

  const handleCopy = async () => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      announce(true);
    } catch {
      const previousFocus = document.activeElement as HTMLElement | null;
      const field = document.createElement("textarea");
      field.value = text;
      field.setAttribute("readonly", "");
      field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
      document.body.append(field);
      field.select();
      try {
        const ok = document.execCommand("copy");
        announce(ok);
      } catch {
        announce(false);
      } finally {
        field.remove();
        previousFocus?.focus?.({ preventScroll: true });
      }
    }
  };

  return (
    <span className="response-parse-copy-wrap">
      <button
        type="button"
        className="button-secondary response-parse-copy-btn"
        disabled={!text}
        data-copied={status === "copied" ? "" : undefined}
        data-failed={status === "failed" ? "" : undefined}
        onClick={() => void handleCopy()}
      >
        {status === "copied" ? "Copied" : status === "failed" ? "Copy failed" : label}
      </button>
      <span className="response-parse-copy-status" role="status">
        {announcement}
      </span>
    </span>
  );
}

export function ResponseParseSurface({
  api,
  copy,
  setError,
}: {
  api: LauncherApi;
  copy: Copy;
  setError: (error: string | null) => void;
}) {
  const [snapshot, setSnapshot] = useState<ResponseParseListSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [providerFilter, setProviderFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [resultFilter, setResultFilter] = useState("");
  const [errorCodeFilter, setErrorCodeFilter] = useState("");
  const [timeRange, setTimeRange] = useState("all");
  const [onlyRetries, setOnlyRetries] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ResponseParseDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [activeTab, setActiveTab] = useState<DetailTab>("overview");
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [draftSettings, setDraftSettings] = useState<DiagnosticsLogSettings>(DEFAULT_STORAGE_SETTINGS);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsStatus, setSettingsStatus] = useState("");
  const tabRefs = useRef<Record<DetailTab, HTMLButtonElement | null>>({
    overview: null,
    extracted: null,
    normalized: null,
    parse_result: null,
  });

  const sinceMs = useMemo(
    () => TIME_RANGES.find((item) => item.id === timeRange)?.sinceMs,
    [timeRange],
  );

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const next = await api.listResponseParseLogs({
        ...(providerFilter ? { providerId: providerFilter } : {}),
        ...(categoryFilter ? { category: categoryFilter } : {}),
        ...(resultFilter ? { resultKind: resultFilter } : {}),
        ...(errorCodeFilter ? { errorCode: errorCodeFilter } : {}),
        ...(onlyRetries ? { onlyRetries: true } : {}),
        ...(sinceMs !== undefined ? { sinceMs } : {}),
        ...(searchQuery.trim() ? { query: searchQuery.trim() } : {}),
      });
      setSnapshot(next);
      if (next?.settings) {
        setDraftSettings(next.settings);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [api, providerFilter, categoryFilter, resultFilter, errorCodeFilter, onlyRetries, sinceMs, searchQuery, setError]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    void api
      .getResponseParseDetail(selectedId)
      .then((payload) => {
        if (!cancelled) setDetail(payload);
      })
      .catch((cause) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, selectedId, setError]);

  const providerOptions = useMemo(() => {
    const merged = new Set([...KNOWN_PROVIDERS, ...(snapshot?.summary.providers ?? [])]);
    return [...merged].sort();
  }, [snapshot]);

  const categoryOptions = useMemo(() => {
    const merged = new Set([...KNOWN_CATEGORIES, ...(snapshot?.summary.categories ?? [])]);
    return [...merged];
  }, [snapshot]);

  const handleClear = async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setClearing(true);
    try {
      const cleared = await api.clearResponseParseLogs();
      setSnapshot(cleared);
      setSelectedId(null);
      setDetail(null);
      setConfirmClear(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setClearing(false);
    }
  };

  const handleOpenTrace = async () => {
    if (!selectedId) return;
    try {
      await api.openResponseParseTurnTrace(selectedId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleSaveSettings = async (patch?: Partial<DiagnosticsLogSettings>) => {
    setSavingSettings(true);
    setSettingsStatus("");
    try {
      const target = patch ?? draftSettings;
      const updated = await api.saveResponseParseSettings({
        enabled: Boolean(target.enabled),
        maxFileMb: Number(target.maxFileMb) || DEFAULT_STORAGE_SETTINGS.maxFileMb,
        retentionDays: Number(target.retentionDays) || DEFAULT_STORAGE_SETTINGS.retentionDays,
        maxRecordKb: Number(target.maxRecordKb) || DEFAULT_STORAGE_SETTINGS.maxRecordKb,
      });
      setSnapshot(updated);
      if (updated?.settings) {
        setDraftSettings(updated.settings);
      }
      setSettingsStatus(patch ? "Reset to defaults" : "Saved");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingSettings(false);
    }
  };

  const selectTab = (tabId: DetailTab, focusTab = false) => {
    setActiveTab(tabId);
    const el = tabRefs.current[tabId];
    if (el) {
      if (focusTab) el.focus();
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % DETAIL_TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + DETAIL_TABS.length) % DETAIL_TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = DETAIL_TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    selectTab(DETAIL_TABS[nextIndex].id, true);
  };

  const detailRecord = detail?.record;
  const extractedText =
    detailRecord?.extractedResponse ??
    detail?.turnTraceAttempt?.rawWebResponse ??
    detailRecord?.rawResponse;
  const normalizedText =
    detailRecord?.normalizedResponse ??
    detail?.turnTraceAttempt?.sanitizedWebResponse ??
    detailRecord?.rawResponse;
  const rawCopyText =
    detailRecord?.rawResponse ??
    detail?.turnTraceAttempt?.rawWebResponse ??
    detailRecord?.preview;

  return (
    <section className="content-surface">
      <div className="content-scroll response-parse-surface">
        <header className="surface-header response-parse-header">
          <div>
            <span>{copy.monitoring}</span>
            <h1>{copy.responseParser}</h1>
            <p>{copy.responseParserSubtitle}</p>
          </div>
          <div className="response-parse-header-actions">
            <button
              type="button"
              className="button-secondary"
              aria-expanded={showSettings}
              onClick={() => {
                setShowSettings((prev) => !prev);
                setSettingsStatus("");
                if (snapshot?.settings) setDraftSettings(snapshot.settings);
              }}
            >
              Storage settings
            </button>
            <button
              type="button"
              className="button-secondary"
              disabled={loading}
              onClick={() => void loadList()}
            >
              Refresh
            </button>
            {confirmClear ? (
              <>
                <button
                  type="button"
                  className="button-secondary is-danger"
                  disabled={clearing}
                  onClick={() => void handleClear()}
                >
                  {clearing ? "Clearing…" : "Confirm clear all"}
                </button>
                <button
                  type="button"
                  className="button-secondary"
                  disabled={clearing}
                  onClick={() => setConfirmClear(false)}
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className="button-secondary"
                disabled={loading || !snapshot?.summary.total}
                onClick={() => setConfirmClear(true)}
              >
                Clear all
              </button>
            )}
          </div>
        </header>

        {showSettings ? (
          <section className="response-parse-settings-card" aria-label="Diagnostics storage settings">
            <div className="response-parse-settings-meta">
              <strong>Diagnostics Storage</strong>
              <span className="performance-muted">
                Disk usage: {formatBytes(snapshot?.currentDiskBytes ?? 0)} / ~
                {(snapshot?.settings.maxFileMb ?? draftSettings.maxFileMb) * 2} MB max (2 rotated files)
              </span>
            </div>
            <div className="response-parse-settings-grid">
              <label className="response-parse-filter-checkbox">
                <input
                  type="checkbox"
                  checked={draftSettings.enabled}
                  onChange={(event) =>
                    setDraftSettings((prev) => ({ ...prev, enabled: event.target.checked }))
                  }
                />
                <span>Enable diagnostics logging</span>
              </label>

              <label className="response-parse-filter-field">
                <span>Max file size (MB, 1–100)</span>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={draftSettings.maxFileMb}
                  onChange={(event) =>
                    setDraftSettings((prev) => ({
                      ...prev,
                      maxFileMb: Number(event.target.value),
                    }))
                  }
                />
              </label>

              <label className="response-parse-filter-field">
                <span>Retention (days, 1–90)</span>
                <input
                  type="number"
                  min={1}
                  max={90}
                  value={draftSettings.retentionDays}
                  onChange={(event) =>
                    setDraftSettings((prev) => ({
                      ...prev,
                      retentionDays: Number(event.target.value),
                    }))
                  }
                />
              </label>

              <label className="response-parse-filter-field">
                <span>Max payload / field (KB, 32–2048)</span>
                <input
                  type="number"
                  min={32}
                  max={2048}
                  value={draftSettings.maxRecordKb}
                  onChange={(event) =>
                    setDraftSettings((prev) => ({
                      ...prev,
                      maxRecordKb: Number(event.target.value),
                    }))
                  }
                />
              </label>
            </div>
            <div className="response-parse-settings-actions">
              <button
                type="button"
                className="button-secondary"
                disabled={savingSettings}
                onClick={() => void handleSaveSettings()}
              >
                {savingSettings ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                className="button-secondary"
                disabled={savingSettings}
                onClick={() => void handleSaveSettings(DEFAULT_STORAGE_SETTINGS)}
              >
                Reset defaults
              </button>
              <span className="performance-muted" role="status">
                {settingsStatus}
              </span>
            </div>
          </section>
        ) : null}

        {snapshot?.storageError ? (
          <div className="performance-warning">
            Could not read or write diagnostics log file: <code>{snapshot.filePath}</code>
          </div>
        ) : null}

        <div className="performance-grid">
          <div className="performance-metric">
            <span>Total records ({snapshot?.settings.retentionDays ?? 7}d)</span>
            <strong>{snapshot?.summary.total ?? 0}</strong>
          </div>
          <div className="performance-metric">
            <span>Errors</span>
            <strong>{snapshot?.summary.errors ?? 0}</strong>
            <small>
              {snapshot?.summary.last24hErrors ?? 0} in last 24h ·{" "}
              {snapshot?.summary.warnings ?? 0} warnings
            </small>
          </div>
          <div className="performance-metric">
            <span>Tool calls</span>
            <strong>{snapshot?.summary.toolCalls ?? 0}</strong>
          </div>
          <div className="performance-metric">
            <span>Final answers</span>
            <strong>{snapshot?.summary.finalAnswers ?? 0}</strong>
          </div>
        </div>

        <div className="response-parse-filters" role="search" aria-label="Filter response parse logs">
          <label className="response-parse-filter-field">
            <span>Provider</span>
            <select
              aria-label="Provider filter"
              value={providerFilter}
              onChange={(event) => setProviderFilter(event.target.value)}
            >
              <option value="">All providers</option>
              {providerOptions.map((provider) => (
                <option key={provider} value={provider}>
                  {provider}
                </option>
              ))}
            </select>
          </label>

          <label className="response-parse-filter-field">
            <span>Category</span>
            <select
              aria-label="Category filter"
              value={categoryFilter}
              onChange={(event) => setCategoryFilter(event.target.value)}
            >
              <option value="">All categories</option>
              {categoryOptions.map((category) => (
                <option key={category} value={category}>
                  {category}
                </option>
              ))}
            </select>
          </label>

          <label className="response-parse-filter-field">
            <span>Result</span>
            <select
              aria-label="Result filter"
              value={resultFilter}
              onChange={(event) => setResultFilter(event.target.value)}
            >
              <option value="">All results</option>
              <option value="protocol_error">Parse error</option>
              <option value="runtime_error">Runtime error</option>
              <option value="warning">Warning</option>
              <option value="tool_calls">Tool calls</option>
              <option value="final_answer">Final answer</option>
            </select>
          </label>

          <label className="response-parse-filter-field">
            <span>Error code</span>
            <select
              aria-label="Error code filter"
              value={errorCodeFilter}
              onChange={(event) => setErrorCodeFilter(event.target.value)}
            >
              <option value="">All error codes</option>
              {(snapshot?.summary.errorCodes ?? []).map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
          </label>

          <label className="response-parse-filter-field">
            <span>Time range</span>
            <select
              aria-label="Time range filter"
              value={timeRange}
              onChange={(event) => setTimeRange(event.target.value)}
            >
              {TIME_RANGES.map((range) => (
                <option key={range.id} value={range.id}>
                  {range.label}
                </option>
              ))}
            </select>
          </label>

          <label className="response-parse-filter-field response-parse-filter-search">
            <span>Search</span>
            <input
              type="search"
              placeholder="Trace ID, conversation ID, error…"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
          </label>

          <label className="response-parse-filter-checkbox">
            <input
              type="checkbox"
              checked={onlyRetries}
              onChange={(event) => setOnlyRetries(event.target.checked)}
            />
            <span>Retries only</span>
          </label>
        </div>

        {!loading && (!snapshot || snapshot.records.length === 0) ? (
          <div className="performance-empty">
            No response parse records match the current filters. Full payloads are automatically captured whenever a strict protocol error occurs.
          </div>
        ) : (
          <div
            className="response-parse-table-wrapper"
            role="region"
            aria-label="Response parse records"
            tabIndex={0}
          >
            <table className="response-parse-table" aria-label="Response parse records">
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">Provider</th>
                  <th scope="col">Category</th>
                  <th scope="col">Result</th>
                  <th scope="col">Error code</th>
                  <th scope="col">Attempt</th>
                  <th scope="col">Source</th>
                  <th scope="col">Raw size</th>
                  <th scope="col">Trace ID</th>
                </tr>
              </thead>
              <tbody>
                {(snapshot?.records ?? []).map((item: ResponseParseLogListItem) => {
                  const selected = item.id === selectedId;
                  return (
                    <tr key={item.id} className={selected ? "is-selected" : undefined}>
                      <th scope="row">
                        <button
                          type="button"
                          className="text-button response-parse-row-btn"
                          aria-current={selected ? "true" : undefined}
                          onClick={() => setSelectedId(selected ? null : item.id)}
                        >
                          {formatTime(item.timestamp)}
                        </button>
                      </th>
                      <td>{item.providerId}</td>
                      <td>
                        <span className="response-parse-category-badge">
                          {item.category || "parse"}
                        </span>
                      </td>
                      <td>
                        <span className={`response-parse-badge is-${item.resultKind}`}>
                          {resultLabel(item.resultKind)}
                        </span>
                      </td>
                      <td>
                        <code>{item.errorCode || "—"}</code>
                      </td>
                      <td>{item.attempt ?? "—"}</td>
                      <td>{item.source}</td>
                      <td>{formatBytes(item.rawLength)}</td>
                      <td>
                        <code className="response-parse-trace-id">{item.traceId || "—"}</code>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {selectedId ? (
          <section className="response-parse-detail-card" aria-label="Selected record details">
            <div className="response-parse-detail-toolbar">
              <div className="response-parse-detail-title">
                <strong>Record Detail</strong>
                {detailRecord ? <code>{detailRecord.id}</code> : null}
              </div>
              <div className="response-parse-detail-actions">
                <CopyTextButton label="Copy raw" text={rawCopyText} />
                <CopyTextButton label="Copy normalized" text={normalizedText} />
                <button
                  type="button"
                  className="button-secondary"
                  disabled={!detail?.turnTraceAvailable}
                  onClick={() => void handleOpenTrace()}
                  title={
                    detail?.turnTraceAvailable
                      ? detail.turnTracePath ?? undefined
                      : "Turn Trace file is not available for this record"
                  }
                >
                  Open Turn Trace
                </button>
              </div>
            </div>

            {detailLoading ? (
              <div className="performance-empty">Loading record details…</div>
            ) : !detailRecord ? (
              <div className="performance-empty">Record is no longer available.</div>
            ) : (
              <>
                <div
                  className="response-parse-tablist"
                  role="tablist"
                  aria-label="Response parse detail views"
                >
                  {DETAIL_TABS.map((tab, index) => {
                    const isSelected = activeTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        ref={(node) => {
                          tabRefs.current[tab.id] = node;
                        }}
                        type="button"
                        role="tab"
                        id={`rp-tab-${tab.id}`}
                        aria-selected={isSelected}
                        tabIndex={isSelected ? 0 : -1}
                        className="response-parse-tab"
                        onClick={() => selectTab(tab.id)}
                        onKeyDown={(event) => handleTabKeyDown(event, index)}
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                </div>

                {DETAIL_TABS.map((tab) => {
                  const isSelected = activeTab === tab.id;
                  return (
                    <div
                      key={tab.id}
                      role="tabpanel"
                      id={`rp-panel-${tab.id}`}
                      aria-labelledby={`rp-tab-${tab.id}`}
                      tabIndex={isSelected ? 0 : undefined}
                      hidden={!isSelected}
                    >
                      <div className="response-parse-tabpanel-body">
                        {tab.id === "overview" ? (
                          <div className="response-parse-overview">
                            <dl className="performance-timing-list">
                              <div>
                                <dt>Provider</dt>
                                <dd>{detailRecord.providerId}</dd>
                              </div>
                              <div>
                                <dt>Category / Severity</dt>
                                <dd>
                                  <code>{detailRecord.category || "parse"}</code> ·{" "}
                                  <code>{detailRecord.severity || "info"}</code>
                                </dd>
                              </div>
                              <div>
                                <dt>Result</dt>
                                <dd>{detailRecord.resultKind}</dd>
                              </div>
                              <div>
                                <dt>Error code</dt>
                                <dd><code>{detailRecord.errorCode || "—"}</code></dd>
                              </div>
                              <div>
                                <dt>Error message</dt>
                                <dd>{detailRecord.errorMessage || "—"}</dd>
                              </div>
                              <div>
                                <dt>Attempt / Source</dt>
                                <dd>
                                  Attempt {detailRecord.attempt ?? "—"} · {detailRecord.source}
                                </dd>
                              </div>
                              <div>
                                <dt>Raw length / Parser time</dt>
                                <dd>
                                  {formatBytes(detailRecord.rawLength)} ·{" "}
                                  {detailRecord.parserDurationMs !== undefined
                                    ? `${detailRecord.parserDurationMs} ms`
                                    : "—"}
                                </dd>
                              </div>
                              <div>
                                <dt>Trace ID</dt>
                                <dd><code>{detailRecord.traceId || "—"}</code></dd>
                              </div>
                              <div>
                                <dt>Conversation ID</dt>
                                <dd><code>{detailRecord.conversationId || "—"}</code></dd>
                              </div>
                              <div>
                                <dt>Turn Trace link</dt>
                                <dd>
                                  {detail.turnTraceAvailable ? (
                                    <code>{detail.turnTracePath}</code>
                                  ) : (
                                    "Not captured (enable CODEX_WEB_TURN_TRACE=1 for full turn traces)"
                                  )}
                                </dd>
                              </div>
                            </dl>
                            {detailRecord.truncated ? (
                              <p className="performance-muted">
                                Payload exceeded 256 KB per-record cap and was truncated before storage.
                              </p>
                            ) : null}
                            {detailRecord.resultKind !== "protocol_error" &&
                            detailRecord.resultKind !== "runtime_error" &&
                            detailRecord.resultKind !== "warning" &&
                            !detailRecord.rawResponse &&
                            !detail.turnTraceAvailable ? (
                              <p className="performance-muted">
                                Successful parses store only metadata + 500-char preview unless a matching Turn Trace file exists.
                              </p>
                            ) : null}
                            <pre className="response-parse-code">
                              <code>{detailRecord.preview || "(empty preview)"}</code>
                            </pre>
                            {detailRecord.stack ? (
                              <pre className="response-parse-code">
                                <code>{detailRecord.stack}</code>
                              </pre>
                            ) : null}
                          </div>
                        ) : null}

                        {tab.id === "extracted" ? (
                          <pre className="response-parse-code">
                            <code>
                              {extractedText ??
                                "Extracted snapshot is unavailable for this record."}
                            </code>
                          </pre>
                        ) : null}

                        {tab.id === "normalized" ? (
                          <pre className="response-parse-code">
                            <code>
                              {normalizedText ??
                                "Normalized snapshot is unavailable for this record."}
                            </code>
                          </pre>
                        ) : null}

                        {tab.id === "parse_result" ? (
                          <pre className="response-parse-code">
                            <code>
                              {JSON.stringify(
                                {
                                  resultKind: detailRecord.resultKind,
                                  errorCode: detailRecord.errorCode ?? null,
                                  errorMessage: detailRecord.errorMessage ?? null,
                                  parserDurationMs: detailRecord.parserDurationMs ?? null,
                                  turnTraceParsedProtocolResult:
                                    detail.turnTraceAttempt?.parsedProtocolResult ?? null,
                                },
                                null,
                                2,
                              )}
                            </code>
                          </pre>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </>
            )}
          </section>
        ) : null}
      </div>
    </section>
  );
}
