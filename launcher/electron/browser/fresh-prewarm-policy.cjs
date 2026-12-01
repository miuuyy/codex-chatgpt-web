"use strict";

const DEFAULT_PREWARM_BACKOFF_BASE_MS = 30_000;
const DEFAULT_PREWARM_BACKOFF_MAX_MS = 300_000;
const DEFAULT_MAX_TOTAL_WORKING_SET_MB = 2048;
const DEFAULT_MAX_RENDERER_WORKING_SET_MB = 1536;

function parseMemoryBudgetEnv(name, fallbackMb) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallbackMb;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_536) return fallbackMb;
  return parsed;
}

function backoffKey(providerId, profileId) {
  return `${providerId}:${profileId || "default"}`;
}

/**
 * Policy quản lý backoff khi prewarm thất bại liên tiếp và guard RAM
 * trước khi mở rộng fresh surface pool ở background.
 */
class FreshPrewarmPolicy {
  constructor({
    baseBackoffMs = DEFAULT_PREWARM_BACKOFF_BASE_MS,
    maxBackoffMs = DEFAULT_PREWARM_BACKOFF_MAX_MS,
    maxTotalWorkingSetMb = parseMemoryBudgetEnv(
      "CODEX_WEB_GPT_FRESH_POOL_MAX_MEMORY_MB",
      DEFAULT_MAX_TOTAL_WORKING_SET_MB,
    ),
    maxRendererWorkingSetMb = parseMemoryBudgetEnv(
      "CODEX_WEB_GPT_FRESH_POOL_MAX_RENDERER_MEMORY_MB",
      DEFAULT_MAX_RENDERER_WORKING_SET_MB,
    ),
    readMemorySnapshot = null,
    now = Date.now,
  } = {}) {
    if (!Number.isFinite(baseBackoffMs) || baseBackoffMs <= 0) {
      throw new RangeError("Invalid prewarm base backoff");
    }
    if (!Number.isFinite(maxBackoffMs) || maxBackoffMs < baseBackoffMs) {
      throw new RangeError("Invalid prewarm max backoff");
    }
    this.baseBackoffMs = baseBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.maxTotalWorkingSetMb = Number.isFinite(maxTotalWorkingSetMb) && maxTotalWorkingSetMb > 0
      ? maxTotalWorkingSetMb
      : 0;
    this.maxRendererWorkingSetMb = Number.isFinite(maxRendererWorkingSetMb) && maxRendererWorkingSetMb > 0
      ? maxRendererWorkingSetMb
      : 0;
    this.readMemorySnapshot = typeof readMemorySnapshot === "function" ? readMemorySnapshot : null;
    this.now = now;
    this.backoffByTarget = new Map();
  }

  _readSnapshotSafely() {
    if (!this.readMemorySnapshot) return null;
    try {
      const snapshot = this.readMemorySnapshot();
      return snapshot && typeof snapshot === "object" ? snapshot : null;
    } catch {
      return null;
    }
  }

  _evaluateMemoryPressure() {
    if (this.maxTotalWorkingSetMb <= 0 && this.maxRendererWorkingSetMb <= 0) {
      return { underPressure: false };
    }
    const snapshot = this._readSnapshotSafely();
    if (!snapshot) return { underPressure: false };

    if (this.maxTotalWorkingSetMb > 0 && Number.isFinite(snapshot.workingSetKb) && snapshot.workingSetKb >= 0) {
      const workingSetMb = Math.round(snapshot.workingSetKb / 1024);
      if (snapshot.workingSetKb / 1024 >= this.maxTotalWorkingSetMb) {
        return { underPressure: true, workingSetMb };
      }
    }
    if (this.maxRendererWorkingSetMb > 0
      && Number.isFinite(snapshot.rendererWorkingSetKb)
      && snapshot.rendererWorkingSetKb >= 0) {
      const rendererWorkingSetMb = Math.round(snapshot.rendererWorkingSetKb / 1024);
      if (snapshot.rendererWorkingSetKb / 1024 >= this.maxRendererWorkingSetMb) {
        return { underPressure: true, rendererWorkingSetMb };
      }
    }
    return { underPressure: false };
  }

  canPrewarm(providerId, profileId, now = this.now()) {
    const key = backoffKey(providerId, profileId);
    const state = this.backoffByTarget.get(key);
    if (state && now < state.blockedUntil) {
      return {
        allowed: false,
        reason: "backoff",
        retryAfterMs: state.blockedUntil - now,
        consecutiveFailures: state.consecutiveFailures,
      };
    }

    const memory = this._evaluateMemoryPressure();
    if (memory.underPressure) {
      return {
        allowed: false,
        reason: "memory_pressure",
        ...(memory.workingSetMb !== undefined ? { workingSetMb: memory.workingSetMb } : {}),
        ...(memory.rendererWorkingSetMb !== undefined
          ? { rendererWorkingSetMb: memory.rendererWorkingSetMb }
          : {}),
      };
    }

    return { allowed: true };
  }

  isUnderMemoryPressure() {
    return this._evaluateMemoryPressure().underPressure === true;
  }

  recordFailure(providerId, profileId, reason = "prewarm_failed", now = this.now()) {
    const key = backoffKey(providerId, profileId);
    const prev = this.backoffByTarget.get(key);
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    const backoffMs = Math.min(
      this.baseBackoffMs * Math.pow(2, consecutiveFailures - 1),
      this.maxBackoffMs,
    );
    const next = {
      providerId,
      profileId: profileId || "default",
      consecutiveFailures,
      backoffMs,
      blockedUntil: now + backoffMs,
      lastReason: typeof reason === "string" && reason.trim() ? reason.trim() : "prewarm_failed",
      updatedAt: now,
    };
    this.backoffByTarget.set(key, next);
    return { ...next };
  }

  recordSuccess(providerId, profileId) {
    this.backoffByTarget.delete(backoffKey(providerId, profileId));
  }

  reset(predicate = null) {
    if (typeof predicate !== "function") {
      this.backoffByTarget.clear();
      return;
    }
    for (const [key, state] of [...this.backoffByTarget.entries()]) {
      if (predicate({ providerId: state.providerId, profileId: state.profileId })) {
        this.backoffByTarget.delete(key);
      }
    }
  }

  getBackoffState(providerId, profileId) {
    const state = this.backoffByTarget.get(backoffKey(providerId, profileId));
    return state ? { ...state } : null;
  }
}

module.exports = {
  DEFAULT_MAX_RENDERER_WORKING_SET_MB,
  DEFAULT_MAX_TOTAL_WORKING_SET_MB,
  DEFAULT_PREWARM_BACKOFF_BASE_MS,
  DEFAULT_PREWARM_BACKOFF_MAX_MS,
  FreshPrewarmPolicy,
};
