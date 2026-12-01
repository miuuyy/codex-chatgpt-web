"use strict";

const DEFAULT_FRESH_POOL_TTL_MS = 60_000;
const DEFAULT_FRESH_POOL_LIMIT = 2;

function identityKey(identity) {
  if (!identity || identity.surfaceKind !== "text-chat") return null;
  const fields = [
    identity.providerId,
    identity.profileId,
    identity.partition,
    identity.surfaceKind,
    identity.bootstrapTarget,
  ];
  if (fields.some(value => typeof value !== "string" || !value.trim())) return null;
  return JSON.stringify(fields);
}

/**
 * Registry for unclaimed surfaces only.
 * TurnTabManager remains responsible for shared capacity and real turn ownership.
 * No request metadata, browser navigation or provider-specific readiness belongs here.
 */
class FreshSurfacePool {
  constructor({
    enabled = false,
    maxEntries = DEFAULT_FRESH_POOL_LIMIT,
    ttlMs = DEFAULT_FRESH_POOL_TTL_MS,
    now = Date.now,
    dispose,
    onReleased = () => {},
  } = {}) {
    if (typeof dispose !== "function") {
      throw new TypeError("FreshSurfacePool requires a surface disposer");
    }
    if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > DEFAULT_FRESH_POOL_LIMIT) {
      throw new RangeError("Invalid fresh pool capacity");
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError("Invalid fresh pool TTL");
    }
    this.enabled = enabled === true;
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.now = now;
    this.dispose = dispose;
    this.onReleased = onReleased;
    this.entries = new Map();
    this.unusedExpiredCount = 0;
    this.destroyed = false;
  }

  stats() {
    return {
      entries: this.entries.size,
      unusedExpired: this.unusedExpiredCount,
    };
  }

  count(providerId = null) {
    return [...this.entries.values()].filter(entry =>
      !providerId || entry.identity.providerId === providerId,
    ).length;
  }

  reserve(identity) {
    const key = identityKey(identity);
    if (!this.enabled || this.destroyed || !key) return null;
    if (this.entries.size >= this.maxEntries) return null;
    for (const entry of this.entries.values()) {
      if (entry.state === "prewarming" || entry.state === "cancelling") return null;
      if (entry.identity.providerId === identity.providerId
        && entry.identity.profileId === identity.profileId) return null;
    }
    const token = Symbol("fresh-surface-reservation");
    const controller = new AbortController();
    const entry = {
      token,
      key,
      identity: Object.freeze({
        providerId: identity.providerId,
        profileId: identity.profileId,
        partition: identity.partition,
        surfaceKind: identity.surfaceKind,
        bootstrapTarget: identity.bootstrapTarget,
      }),
      state: "prewarming",
      controller,
      surface: null,
      expiresAt: this.now() + this.ttlMs,
    };
    this.entries.set(token, entry);
    return Object.freeze({ token, signal: controller.signal });
  }

  publish(token, surface, readiness) {
    const entry = this.entries.get(token);
    if (entry?.state === "cancelling") {
      // Late completion acknowledges cancellation and releases the reserved slot.
      entry.surface = surface;
      this.finish(token, "cancelled-prewarm-completed");
      return false;
    }
    if (!entry || entry.state !== "prewarming") {
      if (surface && surface !== entry?.surface) this.dispose(surface);
      return false;
    }
    entry.surface = surface;
    if (!this.enabled || this.destroyed || entry.controller.signal.aborted
      || entry.expiresAt <= this.now() || !surface
      || readiness?.verified !== true
      || identityKey(readiness.identity) !== entry.key
      || typeof readiness.documentGeneration !== "string"
      || !readiness.documentGeneration.trim()) {
      this.discard(token, "readiness-rejected");
      return false;
    }
    entry.documentGeneration = readiness.documentGeneration;
    entry.state = "available";
    entry.expiresAt = this.now() + this.ttlMs;
    return true;
  }

  claim(identity) {
    const key = identityKey(identity);
    if (!this.enabled || this.destroyed || !key) return null;
    this.reapExpired();
    for (const entry of this.entries.values()) {
      if (entry.state !== "available" || entry.key !== key) continue;
      // Transfer ownership synchronously: a claimed surface never returns to the pool.
      // The caller must register its real turn reservation in the same synchronous section.
      this.entries.delete(entry.token);
      return Object.freeze({
        surface: entry.surface,
        identity: entry.identity,
        documentGeneration: entry.documentGeneration,
      });
    }
    return null;
  }

  discard(token, reason = "discarded") {
    const entry = this.entries.get(token);
    if (!entry || entry.state === "cancelling") return false;
    if (entry.state === "prewarming" && !entry.surface) {
      // Keep capacity charged until the asynchronous creator acknowledges cancellation.
      entry.state = "cancelling";
      entry.controller.abort(new Error(reason));
      return true;
    }
    if (reason === "expired" && entry.state === "available") {
      this.unusedExpiredCount += 1;
    }
    this.entries.delete(token);
    entry.controller.abort(new Error(reason));
    try {
      if (entry.surface) this.dispose(entry.surface);
    } finally {
      this.onReleased(entry.identity, reason);
    }
    return true;
  }

  finish(token, reason = "prewarm-finished") {
    const entry = this.entries.get(token);
    if (!entry || entry.state === "available") return false;
    this.entries.delete(token);
    try {
      if (entry.surface) this.dispose(entry.surface);
    } finally {
      this.onReleased(entry.identity, reason);
    }
    return true;
  }

  reapExpired(now = this.now()) {
    for (const entry of [...this.entries.values()]) {
      if (entry.expiresAt <= now) this.discard(entry.token, "expired");
    }
  }

  invalidate(predicate, reason = "invalidated") {
    for (const entry of [...this.entries.values()]) {
      if (predicate(entry.identity)) this.discard(entry.token, reason);
    }
  }

  setEnabled(enabled) {
    this.enabled = enabled === true && !this.destroyed;
    if (!this.enabled) this.invalidate(() => true, "disabled");
  }

  destroy() {
    this.destroyed = true;
    this.setEnabled(false);
  }
}

module.exports = {
  FreshSurfacePool,
  DEFAULT_FRESH_POOL_TTL_MS,
  DEFAULT_FRESH_POOL_LIMIT,
};
