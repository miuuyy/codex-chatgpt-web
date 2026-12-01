"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { FreshSurfacePool } = require("../electron/browser/fresh-surface-pool.cjs");

const identity = Object.freeze({
  providerId: "chatgpt",
  profileId: "default",
  partition: "persist:chatgpt",
  surfaceKind: "text-chat",
  bootstrapTarget: "new-chat",
});

function fixture(options = {}) {
  let time = 1000;
  const disposed = [];
  const released = [];
  const pool = new FreshSurfacePool({
    enabled: true,
    now: () => time,
    dispose: surface => disposed.push(surface),
    onReleased: (target, reason) => released.push({ target, reason }),
    ...options,
  });
  return {
    pool,
    disposed,
    released,
    advance: ms => { time += ms; },
  };
}

function readiness(target = identity) {
  return {
    verified: true,
    identity: target,
    documentGeneration: "document-1",
  };
}

test("Fresh pool is disabled by default", () => {
  const pool = new FreshSurfacePool({ dispose() {} });
  assert.equal(pool.reserve(identity), null);
  assert.equal(pool.claim(identity), null);
  assert.equal(pool.count(), 0);
});

test("Only text chat identities can reserve a fresh surface", () => {
  const { pool } = fixture();
  for (const surfaceKind of ["speech", "image", "", undefined]) {
    assert.equal(pool.reserve({ ...identity, surfaceKind }), null);
  }
  assert.equal(pool.reserve({ ...identity, partition: "" }), null);
  assert.equal(pool.count(), 0);
});

test("Compatible surface is claimed atomically and never reused twice", () => {
  const { pool, disposed } = fixture();
  const reservation = pool.reserve(identity);
  const surface = { id: "surface-1" };
  assert.equal(pool.count(), 1);
  assert.equal(pool.claim(identity), null);
  assert.equal(pool.publish(reservation.token, surface, readiness()), true);
  const claim = pool.claim(identity);
  assert.equal(claim.surface, surface);
  assert.equal(claim.documentGeneration, "document-1");
  assert.equal(pool.claim(identity), null);
  assert.equal(pool.count(), 0);
  pool.destroy();
  assert.deepEqual(disposed, []);
});

test("Different provider, profile, partition and bootstrap target cannot claim a surface", () => {
  const { pool } = fixture();
  const reservation = pool.reserve(identity);
  pool.publish(reservation.token, { id: "surface-1" }, readiness());
  for (const override of [
    { providerId: "gemini" },
    { profileId: "p2" },
    { partition: "persist:other" },
    { bootstrapTarget: "different-model" },
    { surfaceKind: "speech" },
  ]) {
    assert.equal(pool.claim({ ...identity, ...override }), null);
    assert.equal(pool.count(), 1);
  }
  assert.ok(pool.claim(identity));
});

test("Pool enforces global limit, per-profile limit and one concurrent prewarm", () => {
  const { pool } = fixture();
  const secondIdentity = { ...identity, profileId: "p2", partition: "persist:chatgpt-p2" };
  const first = pool.reserve(identity);
  assert.equal(pool.reserve(secondIdentity), null);
  assert.equal(pool.publish(first.token, { id: "one" }, readiness()), true);
  assert.equal(pool.reserve({ ...identity, bootstrapTarget: "another-target" }), null);
  const second = pool.reserve(secondIdentity);
  assert.ok(second);
  assert.equal(pool.publish(second.token, { id: "two" }, readiness(secondIdentity)), true);
  assert.equal(pool.count("chatgpt"), 2);
  assert.equal(pool.reserve({ ...identity, providerId: "gemini" }), null);
  pool.destroy();
});

test("Unverified readiness disposes the surface and releases capacity", () => {
  const { pool, disposed, released } = fixture();
  const reservation = pool.reserve(identity);
  const surface = { id: "invalid" };
  assert.equal(pool.publish(reservation.token, surface, { ...readiness(), verified: false }), false);
  assert.equal(pool.count(), 0);
  assert.deepEqual(disposed, [surface]);
  assert.equal(released.length, 1);
  assert.equal(pool.claim(identity), null);
});

test("Readiness must attest the exact identity and document generation", () => {
  const { pool, disposed } = fixture();
  const invalidProofs = [
    readiness({ ...identity, profileId: "other" }),
    { ...readiness(), documentGeneration: "" },
    { ...readiness(), documentGeneration: undefined },
  ];
  for (const proof of invalidProofs) {
    const reservation = pool.reserve(identity);
    assert.equal(pool.publish(reservation.token, {}, proof), false);
    assert.equal(pool.count(), 0);
  }
  assert.equal(disposed.length, 3);
});

test("Expired available surfaces are closed before claim", () => {
  const { pool, advance, disposed, released } = fixture({ ttlMs: 100 });
  const reservation = pool.reserve(identity);
  const surface = { id: "expired" };
  pool.publish(reservation.token, surface, readiness());
  advance(100);
  assert.equal(pool.claim(identity), null);
  assert.equal(pool.count(), 0);
  assert.deepEqual(disposed, [surface]);
  assert.equal(released[0].reason, "expired");
});

test("Cancelling prewarm retains capacity until creator acknowledges cancellation", () => {
  const { pool, disposed, released } = fixture();
  const reservation = pool.reserve(identity);
  assert.equal(pool.discard(reservation.token, "foreground-priority"), true);
  assert.equal(reservation.signal.aborted, true);
  assert.equal(pool.count(), 1);
  assert.equal(pool.reserve({ ...identity, profileId: "other" }), null);
  assert.equal(released.length, 0);
  const lateSurface = { id: "late" };
  assert.equal(pool.publish(reservation.token, lateSurface, readiness()), false);
  assert.equal(pool.count(), 0);
  assert.deepEqual(disposed, [lateSurface]);
  assert.equal(released.length, 1);
});

test("Failed prewarm releases its reservation exactly once", () => {
  const { pool, released } = fixture();
  const reservation = pool.reserve(identity);
  assert.equal(pool.finish(reservation.token, "bootstrap-failed"), true);
  assert.equal(pool.finish(reservation.token), false);
  assert.equal(pool.count(), 0);
  assert.equal(released.length, 1);
  assert.ok(pool.reserve(identity));
  pool.destroy();
});

test("Disabling pool closes available surfaces and rejects new reservations", () => {
  const { pool, disposed } = fixture();
  const reservation = pool.reserve(identity);
  const surface = { id: "available" };
  pool.publish(reservation.token, surface, readiness());
  pool.setEnabled(false);
  assert.deepEqual(disposed, [surface]);
  assert.equal(pool.count(), 0);
  assert.equal(pool.reserve(identity), null);
  pool.setEnabled(true);
  assert.ok(pool.reserve(identity));
  pool.destroy();
});

test("Shutdown cancels pending work and late completion cannot revive the pool", () => {
  const { pool, disposed } = fixture();
  const reservation = pool.reserve(identity);
  pool.destroy();
  assert.equal(reservation.signal.aborted, true);
  assert.equal(pool.count(), 1);
  const surface = { id: "late-after-shutdown" };
  assert.equal(pool.publish(reservation.token, surface, readiness()), false);
  assert.deepEqual(disposed, [surface]);
  assert.equal(pool.count(), 0);
  pool.setEnabled(true);
  assert.equal(pool.reserve(identity), null);
});

test("Profile invalidation affects only matching unclaimed surfaces", () => {
  const { pool, disposed } = fixture();
  const other = { ...identity, profileId: "p2", partition: "persist:chatgpt-p2" };
  const first = pool.reserve(identity);
  const firstSurface = { id: "first" };
  pool.publish(first.token, firstSurface, readiness());
  const second = pool.reserve(other);
  pool.publish(second.token, { id: "second" }, readiness(other));
  pool.invalidate(target => target.profileId === "default", "profile-removed");
  assert.deepEqual(disposed, [firstSurface]);
  assert.equal(pool.count(), 1);
  assert.equal(pool.claim(identity), null);
  assert.ok(pool.claim(other));
});

test("Pool stats counts unused expired available surfaces separately from manual discards", () => {
  const { pool, advance } = fixture({ ttlMs: 100 });
  const r1 = pool.reserve(identity);
  pool.publish(r1.token, { id: "s1" }, readiness());
  advance(100);
  pool.reapExpired();
  assert.deepEqual(pool.stats(), { entries: 0, unusedExpired: 1 });

  const r2 = pool.reserve(identity);
  pool.publish(r2.token, { id: "s2" }, readiness());
  pool.invalidate(() => true, "manual-operation");
  assert.deepEqual(pool.stats(), { entries: 0, unusedExpired: 1 });

  const r3 = pool.reserve(identity);
  pool.publish(r3.token, { id: "s3" }, readiness());
  assert.ok(pool.claim(identity));
  assert.deepEqual(pool.stats(), { entries: 0, unusedExpired: 1 });
});
