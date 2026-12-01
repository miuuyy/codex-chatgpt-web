"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const SAMPLE_INTERVAL_MS = 2_000;
const FLUSH_INTERVAL_MS = 5_000;
const MAX_SESSIONS = 6;
const MAX_SAMPLES = 1_800;
const MAX_TURNS = 1_000;
const MAX_TAB_EVENTS = 2_000;

const TIMING_FIELDS = [
  "requestToAcquireMs",
  "acquireMs",
  "slotWaitMs",
  "sameKeyWaitMs",
  "tabAllocationMs",
  "pageLoadMs",
  "freshPrewarmMs",
  "cdpConnectionMs",
  "pageSelectionMs",
  "workerInitializationMs",
  "navigationMs",
  "providerPreparationMs",
  "composerReadyMs",
  "composerIdleMs",
  "clipboardSetupMs",
  "modelSelectionMs",
  "baselineCaptureMs",
  "promptInsertionMs",
  "promptSubmissionMs",
  "timeToSubmitMs",
  "timeToFirstTextMs",
  "responseWaitMs",
  "responseExtractionMs",
  "conversationResolutionMs",
  "cleanupMs",
  "totalMs",
];

const RESOURCE_FIELDS = [
  "cpuPercent",
  "workingSetKb",
  "rendererWorkingSetKb",
  "processCount",
  "rendererCount",
  "runningTabs",
  "retainedTabs",
  "warmTabs",
  "preloadedTabs",
  "primaryViews",
  "pendingKeyWaiters",
  "pendingSlotWaiters",
  "maxTabs",
];

const TAB_EVENTS = new Set([
  "created",
  "reused",
  "retained",
  "removed",
  "throttled",
  "initialization_retry",
  "initialization_failed",
  "fresh_prewarm_ready",
  "fresh_prewarm_failed",
  "fresh_prewarm_skipped",
  "fresh_expired",
]);

function identifier(value) {
  return typeof value === "string" && /^[a-zA-Z0-9._:/@+-]{1,160}$/.test(value)
    ? value
    : undefined;
}

function nonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value * 100) / 100
    : undefined;
}

function selectNumbers(raw, fields) {
  const result = {};
  for (const field of fields) {
    const value = nonNegative(raw?.[field]);
    if (value !== undefined) result[field] = value;
  }
  return result;
}

function selectIdentity(raw) {
  const result = {};
  for (const field of ["traceId", "providerId", "profileId", "modelId", "tabId"]) {
    const value = identifier(raw?.[field]);
    if (value !== undefined) result[field] = value;
  }
  if (["codex", "assistant", "raw", "other"].includes(raw?.client)) {
    result.client = raw.client;
  }
  return result;
}

function sanitizeTurn(raw) {
  if (!raw || typeof raw !== "object") return null;
  const identity = selectIdentity(raw);
  if (!identity.traceId || !identity.providerId) return null;
  const result = {
    ...identity,
    timestamp: nonNegative(raw.timestamp) ?? Date.now(),
    timings: selectNumbers(raw.timings, TIMING_FIELDS),
  };
  if (["completed", "failed", "aborted"].includes(raw.status)) {
    result.status = raw.status;
  }
  if (["cold", "fresh_pool", "retained", "preloaded", "local", "unknown"].includes(raw.allocation)) {
    result.allocation = raw.allocation;
  }
  if (["cold", "fresh_pool", "retained"].includes(raw.acquisitionKind)) {
    result.acquisitionKind = raw.acquisitionKind;
  }
  if (["new", "resume", "unknown"].includes(raw.conversationIntent)) {
    result.conversationIntent = raw.conversationIntent;
  }
  const attempt = nonNegative(raw.attempt);
  if (attempt !== undefined) result.attempt = attempt;
  if (typeof raw.reusedCdp === "boolean") result.reusedCdp = raw.reusedCdp;
  if (["hit", "miss", "not-applicable"].includes(raw.capabilityCache)) {
    result.capabilityCache = raw.capabilityCache;
  }
  if (
    (result.capabilityCache === "miss" || result.capabilityCache === "not-applicable")
    && [
      "cold-allocation",
      "missing-conversation",
      "effort-mismatch",
      "document-guard-rejected",
      "picker-unavailable",
      "picker-disabled",
      "unmanaged",
    ].includes(raw.capabilityCacheMissReason)
  ) {
    result.capabilityCacheMissReason = raw.capabilityCacheMissReason;
  }
  if (typeof raw.capabilityCacheArmed === "boolean") {
    result.capabilityCacheArmed = raw.capabilityCacheArmed;
  }
  if (typeof raw.capabilityCacheCommitted === "boolean") {
    result.capabilityCacheCommitted = raw.capabilityCacheCommitted;
  }
  return result;
}

function sanitizeTabEvent(raw) {
  if (!raw || !TAB_EVENTS.has(raw.event)) return null;
  const result = {
    ...selectIdentity(raw),
    event: raw.event,
    timestamp: nonNegative(raw.timestamp) ?? Date.now(),
    timings: selectNumbers(raw.timings, TIMING_FIELDS),
  };
  if (typeof raw.warm === "boolean") result.warm = raw.warm;
  return result;
}

function sanitizeSample(raw) {
  return {
    timestamp: nonNegative(raw?.timestamp) ?? Date.now(),
    ...selectNumbers(raw, RESOURCE_FIELDS),
  };
}

function appendBounded(session, field, record, max) {
  session[field].push(record);
  if (session[field].length > max) {
    session[field].shift();
    session.dropped[field] += 1;
  }
}

function restoreSession(raw) {
  if (!raw || !identifier(raw.id) || !Number.isFinite(raw.startedAt)) return null;
  const restore = (field, max, sanitize) =>
    (Array.isArray(raw[field]) ? raw[field].slice(-max).map(sanitize).filter(Boolean) : []);
  return {
    id: raw.id,
    name: typeof raw.name === "string" ? raw.name.slice(0, 100) : "Recording",
    startedAt: raw.startedAt,
    endedAt: nonNegative(raw.endedAt) ?? Date.now(),
    interrupted: raw.endedAt == null || raw.interrupted === true,
    samples: restore("samples", MAX_SAMPLES, sanitizeSample),
    turns: restore("turns", MAX_TURNS, sanitizeTurn),
    tabEvents: restore("tabEvents", MAX_TAB_EVENTS, sanitizeTabEvent),
    dropped: {
      samples: nonNegative(raw.dropped?.samples) ?? 0,
      turns: nonNegative(raw.dropped?.turns) ?? 0,
      tabEvents: nonNegative(raw.dropped?.tabEvents) ?? 0,
    },
  };
}

/**
 * Kho metric do Electron Main sở hữu.
 * Chỉ ghi dữ liệu số và metadata định danh đã được allowlist.
 * Không ghi prompt, response, URL, cookie hay thông báo lỗi từ provider.
 * Mọi hot path chỉ cập nhật bộ nhớ; ghi đĩa bất đồng bộ theo batch.
 */
class PerformanceStore {
  constructor(filePath, { collectSample = () => null, logger = null } = {}) {
    this.filePath = filePath;
    this.collectSample = collectSample;
    this.logger = logger;
    this.sessions = [];
    this.active = null;
    this.sampleTimer = null;
    this.flushTimer = null;
    this.dirty = false;
    this.storageError = false;
    this.writeChain = Promise.resolve();
    this.ready = this.load();
  }

  async load() {
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath, "utf8"));
      if (raw?.version !== 1 || !Array.isArray(raw.sessions)) return;
      this.sessions = raw.sessions.slice(-MAX_SESSIONS).map(restoreSession).filter(Boolean);
    } catch (error) {
      if (error?.code !== "ENOENT") this.storageError = true;
    }
  }

  get recordingId() {
    return this.active?.id ?? null;
  }

  async start(name = "") {
    await this.ready;
    if (this.active) return this.snapshot();
    const now = Date.now();
    const session = {
      id: randomUUID(),
      name: typeof name === "string" && name.trim()
        ? name.trim().slice(0, 100)
        : `Recording ${new Date(now).toISOString()}`,
      startedAt: now,
      endedAt: null,
      interrupted: false,
      samples: [],
      turns: [],
      tabEvents: [],
      dropped: { samples: 0, turns: 0, tabEvents: 0 },
    };
    this.sessions.push(session);
    if (this.sessions.length > MAX_SESSIONS) this.sessions.shift();
    this.active = session;
    this.dirty = true;
    this.sample();
    this.sampleTimer = setInterval(() => this.sample(), SAMPLE_INTERVAL_MS);
    this.sampleTimer.unref?.();
    this.flushTimer = setInterval(() => { void this.flush(); }, FLUSH_INTERVAL_MS);
    this.flushTimer.unref?.();
    void this.flush();
    return this.snapshot();
  }

  sample() {
    if (!this.active) return;
    try {
      const raw = this.collectSample();
      if (!raw || typeof raw !== "object") return;
      appendBounded(this.active, "samples", sanitizeSample(raw), MAX_SAMPLES);
      this.dirty = true;
    } catch {
      // Collector lỗi không được ảnh hưởng hoạt động của Launcher.
    }
  }

  recordTurn(recordingId, raw) {
    if (!this.active || recordingId !== this.active.id) return false;
    const record = sanitizeTurn(raw);
    if (!record) return false;
    appendBounded(this.active, "turns", record, MAX_TURNS);
    this.dirty = true;
    return true;
  }

  recordTab(raw) {
    if (!this.active) return false;
    const record = sanitizeTabEvent(raw);
    if (!record) return false;
    appendBounded(this.active, "tabEvents", record, MAX_TAB_EVENTS);
    this.dirty = true;
    return true;
  }

  async stop() {
    await this.ready;
    if (this.active) {
      this.sample();
      this.active.endedAt = Date.now();
      this.active = null;
      this.dirty = true;
    }
    clearInterval(this.sampleTimer);
    clearInterval(this.flushTimer);
    this.sampleTimer = null;
    this.flushTimer = null;
    await this.flush();
    return this.snapshot();
  }

  async snapshot(sessionId = null) {
    await this.ready;
    const selected = this.sessions.find(session => session.id === sessionId)
      ?? this.active
      ?? this.sessions.at(-1)
      ?? null;
    return {
      recordingId: this.recordingId,
      storageError: this.storageError,
      sampleIntervalMs: SAMPLE_INTERVAL_MS,
      sessions: this.sessions.map(session => ({
        id: session.id,
        name: session.name,
        startedAt: session.startedAt,
        endedAt: session.endedAt,
        interrupted: session.interrupted,
        sampleCount: session.samples.length,
        turnCount: session.turns.length,
        tabEventCount: session.tabEvents.length,
        dropped: { ...session.dropped },
      })),
      selected: selected ? structuredClone(selected) : null,
    };
  }

  flush() {
    if (!this.dirty) return this.writeChain;
    this.dirty = false;
    this.writeChain = this.writeChain.then(async () => {
      const temporary = `${this.filePath}.${process.pid}.tmp`;
      try {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
        const data = JSON.stringify({ version: 1, sessions: this.sessions });
        await fs.writeFile(temporary, data, { encoding: "utf8", mode: 0o600 });
        await fs.rename(temporary, this.filePath);
        this.storageError = false;
      } catch {
        this.storageError = true;
        this.dirty = true;
        await fs.unlink(temporary).catch(() => {});
        this.logger?.warn?.("performance.history_write_failed");
      }
    });
    return this.writeChain;
  }

  async close() {
    await this.stop();
  }
}

module.exports = {
  PerformanceStore,
  SAMPLE_INTERVAL_MS,
  MAX_SESSIONS,
  MAX_SAMPLES,
  MAX_TURNS,
  MAX_TAB_EVENTS,
};
