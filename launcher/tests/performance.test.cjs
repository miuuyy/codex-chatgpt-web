const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  PerformanceStore,
  MAX_TURNS,
} = require("../electron/infra/performance-store.cjs");
const {
  PerformanceResourceCollector,
} = require("../electron/infra/performance-resource-collector.cjs");
const {
  BrowserControlServer,
} = require("../electron/browser/control-server.cjs");

async function createStore(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "launcher-performance-"));
  const filePath = path.join(directory, "history.json");
  const store = new PerformanceStore(filePath, options);
  t.after(async () => {
    await store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  await store.ready;
  return { store, filePath };
}

test("Performance Control API dùng chung store với UI và yêu cầu xác thực", async t => {
  const { store } = await createStore(t, {
    collectSample: () => ({ cpuPercent: 2 }),
  });
  const server = await new BrowserControlServer({
    logger: { info() {}, warn() {}, error() {} },
    getBrowserHost: () => null,
    getPreferences: () => ({}),
    performanceStore: store,
  }).start();
  t.after(() => server.close());
  const { endpoint, token } = server.descriptor();
  const request = async (route, method = "GET", payload, authorized = true) => {
    const response = await fetch(`${endpoint}/v1/performance/${route}`, {
      method,
      headers: {
        ...(authorized ? { authorization: `Bearer ${token}` } : {}),
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(payload ?? {}) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };

  for (const [route, method] of [
    ["status", "GET"],
    ["sessions", "GET"],
    ["sessions/missing", "GET"],
    ["start", "POST"],
    ["stop", "POST"],
  ]) {
    assert.equal((await request(route, method, {}, false)).status, 401);
  }
  assert.equal(store.recordingId, null);
  assert.equal((await request("status")).body.recordingId, null);
  assert.equal((await request("start")).status, 404);
  assert.equal((await request("start", "POST", { name: "" })).status, 400);
  assert.equal((await request("start", "POST", { name: "x".repeat(101) })).status, 400);
  assert.equal((await request("start", "POST", { name: "B04", extra: true })).status, 400);
  assert.equal((await request("start", "POST", [])).status, 400);

  const started = await request("start", "POST", { name: "B04-throttled" });
  assert.equal(started.status, 200);
  const id = started.body.recordingId;
  assert.ok(id);
  assert.equal(store.recordingId, id);
  assert.equal((await store.snapshot()).selected.name, "B04-throttled");
  assert.equal((await request("start", "POST", { name: "B04-throttled" })).body.recordingId, id);
  assert.equal((await request("start", "POST", { name: "Other" })).status, 409);
  assert.equal(store.recordingId, id);
  assert.equal((await request("stop", "POST", { unexpected: true })).status, 400);
  assert.equal(store.recordingId, id);

  store.recordTurn(id, {
    traceId: "trace-123",
    providerId: "chatgpt",
    status: "completed",
    timings: { totalMs: 42 },
  });
  const status = await request("status");
  assert.equal(status.status, 200);
  assert.equal(status.body.activeSession.turnCount, 1);
  assert.equal(status.body.activeSession.turns, undefined);
  const list = await request("sessions");
  assert.equal(list.body.sessions.length, 1);
  assert.equal(list.body.sessions[0].id, id);
  assert.equal(list.body.sessions[0].samples, undefined);

  const details = await request(`sessions/${id}`);
  assert.equal(details.status, 200);
  assert.equal(details.body.session.turns[0].timings.totalMs, 42);
  assert.equal((await request("sessions/nonexistent")).status, 404);
  assert.equal((await request("sessions/%ZZ")).status, 400);

  const stopped = await request("stop", "POST");
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.recordingId, null);
  assert.equal(stopped.body.session.id, id);
  assert.ok(stopped.body.session.endedAt);
  assert.equal(store.recordingId, null);
  assert.equal((await request("stop", "POST")).status, 200);

  // Recording bắt đầu từ UI (IPC) phải được CLI nhìn thấy ngay.
  const fromUi = await store.start("UI recording");
  assert.equal((await request("status")).body.recordingId, fromUi.recordingId);
  await store.stop();
  assert.equal((await request("status")).body.recordingId, null);
});

test("Performance Control API báo unavailable khi không có store", async t => {
  const server = await new BrowserControlServer({
    logger: { info() {}, warn() {}, error() {} },
    getBrowserHost: () => null,
    getPreferences: () => ({}),
  }).start();
  t.after(() => server.close());
  const { endpoint, token } = server.descriptor();
  const response = await fetch(`${endpoint}/v1/performance/status`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "performance_store_unavailable");
});

test("PerformanceStore chỉ thu thập dữ liệu trong recording và lưu lịch sử an toàn", async t => {
  const { store, filePath } = await createStore(t, {
    collectSample: () => ({
      cpuPercent: 12.5,
      workingSetKb: 102400,
      prompt: "PRIVATE_PROMPT",
    }),
  });

  assert.equal(store.recordTurn("inactive", { traceId: "trace-1" }), false);
  assert.equal(store.recordTab({ event: "created" }), false);
  assert.equal((await store.snapshot()).selected, null);

  const started = await store.start("Baseline");
  const id = started.recordingId;
  assert.ok(id);
  assert.equal(started.selected.name, "Baseline");
  assert.equal(started.selected.samples[0].cpuPercent, 12.5);
  assert.equal((await store.start("Duplicate start")).recordingId, id);

  assert.equal(store.recordTurn(id, {
    traceId: "trace-1",
    providerId: "chatgpt",
    status: "completed",
    allocation: "cold",
    prompt: "PRIVATE_PROMPT",
    response: "PRIVATE_RESPONSE",
    capabilityCache: "miss",
    capabilityCacheMissReason: "cold-allocation",
    capabilityCacheArmed: true,
    capabilityCacheCommitted: false,
    timings: {
      acquireMs: 250,
      totalMs: 3000,
      modelSelectionMs: 240,
      composerReadyMs: 60,
      composerIdleMs: 100,
      clipboardSetupMs: 8,
      unknownMs: 42,
      navigationMs: -1,
    },
  }), true);
  assert.equal(store.recordTab({
    event: "created",
    tabId: "tab-1",
    url: "PRIVATE_URL",
  }), true);

  const stopped = await store.stop();
  assert.equal(stopped.recordingId, null);
  assert.ok(stopped.selected.endedAt);
  assert.deepEqual(stopped.selected.turns[0].timings, {
    acquireMs: 250,
    modelSelectionMs: 240,
    composerReadyMs: 60,
    composerIdleMs: 100,
    clipboardSetupMs: 8,
    totalMs: 3000,
  });
  assert.equal(stopped.selected.turns[0].capabilityCache, "miss");
  assert.equal(stopped.selected.turns[0].capabilityCacheMissReason, "cold-allocation");
  assert.equal(stopped.selected.turns[0].capabilityCacheArmed, true);
  assert.equal(stopped.selected.turns[0].capabilityCacheCommitted, false);
  const persisted = await fs.readFile(filePath, "utf8");
  assert.doesNotMatch(persisted, /PRIVATE_|unknownMs/);

  const restored = new PerformanceStore(filePath);
  const restoredState = await restored.snapshot();
  assert.equal(restoredState.recordingId, null);
  assert.equal(restoredState.selected.id, id);
  assert.equal(restoredState.selected.turns.length, 1);
  assert.equal(restoredState.selected.turns[0].capabilityCache, "miss");
  assert.equal(restoredState.selected.turns[0].capabilityCacheMissReason, "cold-allocation");
  assert.equal(restoredState.selected.turns[0].capabilityCacheCommitted, false);
  assert.equal(restoredState.selected.tabEvents.length, 1);
  await restored.close();

  const next = await store.start("Second baseline");
  assert.notEqual(next.recordingId, id);
  assert.equal(store.recordTurn(id, {
    traceId: "old-turn",
    providerId: "chatgpt",
  }), false);
  assert.equal((await store.snapshot(id)).selected.turns.length, 1);
});

test("PerformanceStore giới hạn số lượng turn và báo số bản ghi bị loại bỏ", async t => {
  const { store } = await createStore(t);
  const { recordingId } = await store.start();
  for (let i = 0; i < MAX_TURNS + 3; i++) {
    store.recordTurn(recordingId, {
      traceId: `trace-${i}`,
      providerId: "chatgpt",
      timings: { totalMs: i },
    });
  }
  const { selected } = await store.snapshot();
  assert.equal(selected.turns.length, MAX_TURNS);
  assert.equal(selected.dropped.turns, 3);
  assert.equal(selected.turns[0].traceId, "trace-3");
});

test("PerformanceStore khôi phục phiên bị gián đoạn mà không tự bật recording", async t => {
  const { filePath } = await createStore(t);
  await fs.writeFile(filePath, JSON.stringify({
    version: 1,
    sessions: [{
      id: "interrupted",
      name: "Interrupted",
      startedAt: Date.now() - 1000,
      endedAt: null,
      samples: [],
      turns: [],
      tabEvents: [],
    }],
  }));
  const restored = new PerformanceStore(filePath);
  const state = await restored.snapshot();
  assert.equal(state.recordingId, null);
  assert.equal(state.selected.interrupted, true);
  assert.ok(state.selected.endedAt);
  await restored.close();
});

test("PerformanceResourceCollector tổng hợp Electron metrics và trạng thái tab", () => {
  const collector = new PerformanceResourceCollector({
    app: {
      getAppMetrics: () => [
        { type: "Browser", cpu: { percentCPUUsage: 5 }, memory: { workingSetSize: 100 } },
        { type: "Tab", cpu: { percentCPUUsage: 10 }, memory: { workingSetSize: 200 } },
      ],
    },
    getBrowserHost: () => ({
      turnTabs: new Map([
        ["running", { status: "running" }],
        ["warm", { status: "ready", warmGraceActive: true }],
        ["idle", { status: "ready", warmGraceActive: false }],
      ]),
      turnTabManager: {
        scheduler: {
          keyWaiters: new Map([["key", [{}, {}]]]),
          pendingSlotCount: () => 3,
        },
      },
      primaryViewManager: { values: () => [{}] },
    }),
    maxTabs: 10,
  });
  const { timestamp, ...sample } = collector.collect();
  assert.ok(Number.isFinite(timestamp));
  assert.deepEqual(sample, {
    processCount: 2,
    rendererCount: 1,
    cpuPercent: 15,
    workingSetKb: 300,
    rendererWorkingSetKb: 200,
    runningTabs: 1,
    retainedTabs: 2,
    warmTabs: 1,
    preloadedTabs: 0,
    primaryViews: 1,
    pendingKeyWaiters: 2,
    pendingSlotWaiters: 3,
    maxTabs: 10,
  });
});

test("BrowserControlServer chỉ ghi timing của lease được bắt đầu trong recording", async t => {
  const { store } = await createStore(t);
  const host = {
    browserInteractionMode: () => "automatic",
    turnTabs: new Map([["tab-1", { provider: "chatgpt", profileId: "default" }]]),
    beginTurn: async () => ({
      surfaceId: "launcher_surface_id_0123456789AB",
      tabId: "tab-1",
      reused: false,
      connectorBound: false,
      performanceTimings: { slotWaitMs: 12, pageLoadMs: 50 },
    }),
    endTurn: async () => ({ cancelledByUser: false }),
  };
  const server = await new BrowserControlServer({
    logger: { info() {}, warn() {}, error() {} },
    getBrowserHost: () => host,
    getPreferences: () => ({}),
    performanceStore: store,
  }).start();
  t.after(() => server.close());
  const { endpoint, token } = server.descriptor();
  const request = async (phase, traceId, extra = {}, authorized = true) => {
    const response = await fetch(`${endpoint}/v1/turn/${phase}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(authorized ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ traceId, helperPid: process.pid, ...extra }),
    });
    return { status: response.status, body: await response.json() };
  };

  const inactive = await request("start", "inactive-turn");
  assert.equal(inactive.status, 200);
  assert.equal(inactive.body.performanceRecordingId, undefined);
  const { recordingId } = await store.start();
  const denied = await request("start", "denied-turn", {}, false);
  assert.equal(denied.status, 401);
  await request("end", "inactive-turn", { status: "completed" });

  const start = await request("start", "recorded-turn");
  assert.equal(start.status, 200);
  assert.equal(start.body.performanceRecordingId, recordingId);
  const end = await request("end", "recorded-turn", {
    status: "completed",
    performance: {
      modelId: "gpt-6.2",
      reusedCdp: true,
      capabilityCache: "hit",
      capabilityCacheMissReason: "PRIVATE_INVALID_REASON",
      capabilityCacheCommitted: true,
      timings: {
        navigationMs: 20,
        acquireMs: 999999,
        modelSelectionMs: 5,
        composerReadyMs: 12,
        composerIdleMs: 15,
        clipboardSetupMs: 3,
      },
    },
  });
  assert.equal(end.status, 200);
  const { selected } = await store.snapshot();
  assert.equal(selected.turns.length, 1);
  const turn = selected.turns[0];
  assert.equal(turn.traceId, "recorded-turn");
  assert.equal(turn.providerId, "chatgpt");
  assert.equal(turn.modelId, "gpt-6.2");
  assert.equal(turn.reusedCdp, true);
  assert.equal(turn.capabilityCache, "hit");
  assert.equal(turn.capabilityCacheMissReason, undefined);
  assert.equal(turn.capabilityCacheArmed, undefined);
  assert.equal(turn.capabilityCacheCommitted, true);
  assert.equal(turn.timings.modelSelectionMs, 5);
  assert.equal(turn.timings.composerReadyMs, 12);
  assert.equal(turn.timings.composerIdleMs, 15);
  assert.equal(turn.timings.clipboardSetupMs, 3);
  assert.equal(turn.timings.slotWaitMs, 12);
  assert.equal(turn.timings.pageLoadMs, 50);
  assert.equal(turn.timings.navigationMs, 20);
  assert.notEqual(turn.timings.acquireMs, 999999);
  assert.ok(turn.timings.totalMs >= turn.timings.acquireMs);
});

test("PerformanceStore, BrowserControlServer và collector ghi nhận acquisitionKind fresh_pool và preloadedTabs", async t => {
  const { store } = await createStore(t);
  const collector = new PerformanceResourceCollector({
    app: { getAppMetrics: () => [] },
    getBrowserHost: () => ({
      turnTabs: new Map([["running-1", { status: "running" }]]),
      turnTabManager: {
        freshSurfacePool: { count: () => 2 },
      },
    }),
    maxTabs: 10,
  });
  assert.equal(collector.collect().preloadedTabs, 2);

  const host = {
    browserInteractionMode: () => "automatic",
    providerRegistry: { has: () => true, defaultId: () => "chatgpt", get: () => null },
    turnTabs: new Map([["tab-fresh", { provider: "chatgpt", profileId: "default", acquisitionKind: "fresh_pool" }]]),
    beginTurn: async () => ({
      surfaceId: "launcher_surface_id_0123456789AB",
      tabId: "tab-fresh",
      reused: false,
      acquisitionKind: "fresh_pool",
      connectorBound: false,
      performanceTimings: { tabAllocationMs: 8 },
    }),
    endTurn: async () => ({ cancelledByUser: false }),
  };
  const server = await new BrowserControlServer({
    logger: { info() {}, warn() {}, error() {} },
    getBrowserHost: () => host,
    getPreferences: () => ({}),
    performanceStore: store,
  }).start();
  t.after(() => server.close());
  const { endpoint, token } = server.descriptor();
  const post = (route, payload) => fetch(`${endpoint}/v1/turn/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  }).then(async res => ({ status: res.status, body: await res.json() }));

  const { recordingId } = await store.start("fresh-pool-test");
  const start = await post("start", {
    traceId: "fresh-turn-1",
    helperPid: process.pid,
    provider: "chatgpt",
    conversationIntent: "new",
  });
  assert.equal(start.status, 200);
  assert.equal(start.body.acquisitionKind, "fresh_pool");
  assert.equal(start.body.performanceRecordingId, recordingId);

  const end = await post("end", {
    traceId: "fresh-turn-1",
    helperPid: process.pid,
    provider: "chatgpt",
    status: "completed",
    performance: { timings: { totalMs: 1200 } },
  });
  assert.equal(end.status, 200);

  // Sanitize reject giá trị lạ và giữ nguyên giá trị hợp lệ
  store.recordTurn(recordingId, {
    traceId: "invalid-kind-turn",
    providerId: "chatgpt",
    allocation: "fresh_pool",
    acquisitionKind: "bogus",
    conversationIntent: "bogus",
    status: "completed",
    timings: {},
  });

  const { selected } = await store.snapshot();
  assert.equal(selected.turns[0].allocation, "fresh_pool");
  assert.equal(selected.turns[0].acquisitionKind, "fresh_pool");
  assert.equal(selected.turns[0].conversationIntent, "new");
  assert.equal(selected.turns[1].allocation, "fresh_pool");
  assert.equal(selected.turns[1].acquisitionKind, undefined);
  assert.equal(selected.turns[1].conversationIntent, undefined);

  assert.equal(store.recordTab({
    event: "fresh_prewarm_ready",
    providerId: "gemini",
    profileId: "default",
    timings: { freshPrewarmMs: 4120.5 },
  }), true);
  assert.equal(store.recordTab({
    event: "fresh_prewarm_failed",
    providerId: "gemini",
    profileId: "default",
    timings: { freshPrewarmMs: 1200 },
  }), true);
  assert.equal(store.recordTab({
    event: "fresh_prewarm_skipped",
    providerId: "gemini",
    profileId: "default",
  }), true);
  assert.equal(store.recordTab({
    event: "fresh_expired",
    providerId: "chatgpt",
    profileId: "default",
  }), true);

  const afterPoolEvents = await store.snapshot();
  assert.deepEqual(
    afterPoolEvents.selected.tabEvents.slice(-4).map(item => item.event),
    ["fresh_prewarm_ready", "fresh_prewarm_failed", "fresh_prewarm_skipped", "fresh_expired"],
  );
  assert.equal(afterPoolEvents.selected.tabEvents.at(-4).timings.freshPrewarmMs, 4120.5);
});
