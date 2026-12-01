"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { FreshPrewarmPolicy } = require("../electron/browser/fresh-prewarm-policy.cjs");

test("FreshPrewarmPolicy áp dụng exponential backoff theo từng provider/profile và reset khi thành công", () => {
  let now = 1_000;
  const policy = new FreshPrewarmPolicy({
    baseBackoffMs: 30_000,
    maxBackoffMs: 120_000,
    now: () => now,
  });

  assert.deepEqual(policy.canPrewarm("gemini", "default"), { allowed: true });

  const first = policy.recordFailure("gemini", "default", "composer_missing");
  assert.equal(first.consecutiveFailures, 1);
  assert.equal(first.backoffMs, 30_000);
  assert.equal(policy.canPrewarm("gemini", "default").allowed, false);
  assert.equal(policy.canPrewarm("gemini", "default").reason, "backoff");
  assert.equal(policy.canPrewarm("gemini", "p2").allowed, true);
  assert.equal(policy.canPrewarm("chatgpt", "default").allowed, true);

  now += 29_999;
  assert.equal(policy.canPrewarm("gemini", "default").allowed, false);
  now += 1;
  assert.equal(policy.canPrewarm("gemini", "default").allowed, true);

  const second = policy.recordFailure("gemini", "default", "timeout");
  assert.equal(second.backoffMs, 60_000);
  const third = policy.recordFailure("gemini", "default", "timeout");
  assert.equal(third.backoffMs, 120_000);
  const fourth = policy.recordFailure("gemini", "default", "timeout");
  assert.equal(fourth.backoffMs, 120_000);

  policy.recordSuccess("gemini", "default");
  assert.equal(policy.getBackoffState("gemini", "default"), null);
  assert.deepEqual(policy.canPrewarm("gemini", "default"), { allowed: true });
});

test("FreshPrewarmPolicy chặn prewarm khi RAM vượt ngưỡng và fail-open khi snapshot lỗi", () => {
  let metrics = { workingSetKb: 512 * 1024, rendererWorkingSetKb: 256 * 1024 };
  const policy = new FreshPrewarmPolicy({
    maxTotalWorkingSetMb: 1024,
    maxRendererWorkingSetMb: 768,
    readMemorySnapshot: () => {
      if (metrics instanceof Error) throw metrics;
      return metrics;
    },
  });

  assert.equal(policy.canPrewarm("chatgpt", "default").allowed, true);
  assert.equal(policy.isUnderMemoryPressure(), false);

  metrics = { workingSetKb: 1024 * 1024, rendererWorkingSetKb: 300 * 1024 };
  assert.deepEqual(policy.canPrewarm("chatgpt", "default"), {
    allowed: false,
    reason: "memory_pressure",
    workingSetMb: 1024,
  });
  assert.equal(policy.isUnderMemoryPressure(), true);

  metrics = { workingSetKb: 900 * 1024, rendererWorkingSetKb: 800 * 1024 };
  assert.deepEqual(policy.canPrewarm("chatgpt", "default"), {
    allowed: false,
    reason: "memory_pressure",
    rendererWorkingSetMb: 800,
  });

  metrics = new Error("metrics unavailable");
  assert.equal(policy.canPrewarm("chatgpt", "default").allowed, true);
  assert.equal(policy.isUnderMemoryPressure(), false);
});

test("FreshPrewarmPolicy.reset hỗ trợ lọc theo predicate", () => {
  const policy = new FreshPrewarmPolicy({ now: () => 5000 });
  policy.recordFailure("chatgpt", "default", "timeout");
  policy.recordFailure("gemini", "default", "timeout");
  policy.recordFailure("gemini", "p2", "timeout");

  policy.reset(target => target.providerId === "gemini" && target.profileId === "default");
  assert.equal(policy.getBackoffState("gemini", "default"), null);
  assert.notEqual(policy.getBackoffState("gemini", "p2"), null);
  assert.notEqual(policy.getBackoffState("chatgpt", "default"), null);
});
