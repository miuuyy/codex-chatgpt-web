"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { BrowserHost, createDefaultProviderRegistry } = require("../electron/browser/browser-host.cjs");
const { TurnTabManager, IDLE_BROWSER_URL } = require("../electron/browser/turn-tab-manager.cjs");

function createMockWebContents(targetId) {
  let destroyed = false;
  return {
    isDestroyed: () => destroyed,
    getURL: () => IDLE_BROWSER_URL,
    setBackgroundThrottling() {},
    disableDeviceEmulation() {},
    removeAllListeners() {},
    close() {
      destroyed = true;
    },
    getOrCreateDevToolsTargetId: () => targetId,
  };
}

function createReactiveHostStub({ provider = "ai-studio", slotWaitTimeoutMs = 500, freshPoolEnabled = false } = {}) {
  const logs = [];
  let tabSeq = 0;
  const host = {
    provider,
    providerRegistry: createDefaultProviderRegistry(),
    selectedTabId: "home",
    homeSurfaceOpen: false,
    manualOperation: null,
    loginOperation: null,
    turnTabs: new Map(),
    closedTurnOwners: new Map(),
    userCancelledTurnOwners: new Map(),
    lastClosedAtByProvider: new Map(),
    slotWaitTimeoutMs,
    window: { contentView: { removeChildView() {} } },
    view: { webContents: createMockWebContents("home-target") },
    logger: {
      info: (ev, detail) => logs.push(["info", ev, detail]),
      warn: (ev, detail) => logs.push(["warn", ev, detail]),
      error: (ev, detail) => logs.push(["error", ev, detail]),
    },
    syncPowerSaveBlocker() {},
    syncViewVisibility() {},
    parkIdlePrimaryView() {},
    publishState() {},
    snapshot: () => ({ activeTabId: host.selectedTabId }),
    writeDescriptor() {},
    show() {},
    hide() {},
    async createTurnTab(traceId, helperPid, conversationKey, connectorIdentity, _signal, providerId = provider, _initialUrl = null, profileId = "default") {
      tabSeq += 1;
      const tab = {
        id: `tab-${tabSeq}`,
        surfaceId: `surface_${String(tabSeq).padStart(24, "0")}`,
        traceId,
        helperPid,
        conversationKey,
        connectorIdentity,
        connectorBound: false,
        provider: providerId,
        profileId: profileId || "default",
        status: "running",
        loading: true,
        lastHeartbeatAt: Date.now(),
        view: { webContents: createMockWebContents(`cdp-target-${tabSeq}`) },
      };
      this.turnTabs.set(tab.id, tab);
      return tab;
    },
  };
  const manager = new TurnTabManager(host, {
    standalone: !freshPoolEnabled,
    freshPoolEnabled,
    aiStudioReopenCooldownMs: 200,
    slotWaitTimeoutMs,
  });
  host.turnTabManager = manager;
  return { host, manager, logs };
}

function freshIdentity(providerId = "m365", profileId = "default") {
  return {
    providerId,
    profileId,
    partition: `persist:${providerId}-${profileId}`,
    surfaceKind: "text-chat",
    bootstrapTarget: "new-chat",
  };
}

test("Fresh reservation consumes provider capacity without publishing a running tab", async () => {
  const { host, manager } = createReactiveHostStub({ provider: "m365", freshPoolEnabled: true });
  try {
    for (let i = 0; i < 2; i++) {
      await manager.beginTurn(`active-${i}`, false, process.pid, String(i + 1).repeat(64), "m365", false, "m365");
    }
    const reservation = manager.reserveFreshSurface(freshIdentity());
    assert.ok(reservation);
    assert.equal(host.turnTabs.size, 2);
    assert.equal(manager.occupiedSurfaceCount("m365"), 3);
    assert.equal(manager.reserveFreshSurface(freshIdentity("m365", "p2")), null);
    manager.freshSurfacePool.finish(reservation.token);
    assert.equal(manager.occupiedSurfaceCount("m365"), 2);
  } finally {
    manager.destroy();
  }
});

test("Foreground turn reclaims an available fresh surface before allocating", async () => {
  const { host, manager } = createReactiveHostStub({ provider: "m365", freshPoolEnabled: true });
  try {
    for (let i = 0; i < 2; i++) {
      await manager.beginTurn(`active-${i}`, false, process.pid, String(i + 1).repeat(64), "m365", false, "m365");
    }
    const identity = freshIdentity();
    const reservation = manager.reserveFreshSurface(identity);
    const contents = createMockWebContents("fresh-target");
    assert.ok(reservation);
    assert.equal(manager.freshSurfacePool.publish(reservation.token, { view: { webContents: contents } }, {
      verified: true,
      identity,
      documentGeneration: "fresh-document",
    }), true);
    const lease = await manager.beginTurn("foreground", false, process.pid, "f".repeat(64), "m365", false, "m365");
    assert.equal(lease.reused, false);
    assert.equal(contents.isDestroyed(), true);
    assert.equal(host.turnTabs.size, 3);
    assert.equal(manager.occupiedSurfaceCount(), 3);
    assert.equal(manager.freshSurfacePool.count(), 0);
  } finally {
    manager.destroy();
  }
});

test("Foreground turn waits for cancelled prewarm to acknowledge capacity release", async () => {
  const { host, manager } = createReactiveHostStub({ provider: "m365", freshPoolEnabled: true });
  const controller = new AbortController();
  let foreground;
  let reservation;
  try {
    for (let i = 0; i < 2; i++) {
      await manager.beginTurn(`active-${i}`, false, process.pid, String(i + 1).repeat(64), "m365", false, "m365");
    }
    reservation = manager.reserveFreshSurface(freshIdentity());
    assert.ok(reservation);
    foreground = manager.beginTurn("foreground", false, process.pid, "f".repeat(64), "m365", false, "m365", controller.signal);
    const settled = Promise.allSettled([foreground]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reservation.signal.aborted, true);
    assert.equal(host.turnTabs.size, 2);
    assert.equal(manager.occupiedSurfaceCount(), 3);
    assert.equal(manager.scheduler.pendingCount(), 1);
    assert.equal(manager.reserveFreshSurface(freshIdentity("chatgpt")), null);
    manager.freshSurfacePool.finish(reservation.token, "cancel-acknowledged");
    const lease = await foreground;
    assert.equal(lease.reused, false);
    assert.equal(host.turnTabs.size, 3);
    assert.equal(manager.occupiedSurfaceCount(), 3);
    assert.equal(manager.scheduler.pendingCount(), 0);
    await settled;
  } finally {
    controller.abort();
    if (reservation) manager.freshSurfacePool.finish(reservation.token);
    if (foreground) await Promise.allSettled([foreground]);
    manager.destroy();
  }
});

test("Fresh reservation respects global capacity across providers", async () => {
  const { manager } = createReactiveHostStub({ freshPoolEnabled: true });
  try {
    for (let i = 0; i < 8; i++) {
      await manager.beginTurn(`chatgpt-${i}`, false, process.pid, String(i + 1).repeat(64), "chatgpt", false, "chatgpt");
    }
    await manager.beginTurn("m365-active", false, process.pid, "a".repeat(64), "m365", false, "m365");
    const reservation = manager.reserveFreshSurface(freshIdentity("gemini"));
    assert.ok(reservation);
    assert.equal(manager.occupiedSurfaceCount(), 10);
    assert.equal(manager.reserveFreshSurface(freshIdentity("ai-studio")), null);
    manager.freshSurfacePool.finish(reservation.token);
    assert.equal(manager.occupiedSurfaceCount(), 9);
  } finally {
    manager.destroy();
  }
});

test("Fresh reservation is disabled during manual operations and login", () => {
  const { host, manager } = createReactiveHostStub({ freshPoolEnabled: true });
  try {
    host.manualOperation = "manual check";
    assert.equal(manager.reserveFreshSurface(freshIdentity()), null);
    host.manualOperation = null;
    host.loginOperation = true;
    assert.equal(manager.reserveFreshSurface(freshIdentity()), null);
    assert.equal(manager.occupiedSurfaceCount(), 0);
  } finally {
    manager.destroy();
  }
});

test("TurnTabManager xếp hàng reactive khi 2 request trùng conversationKey (vd TTS speech) và reuse đúng tab", async () => {
  const { host, manager, logs } = createReactiveHostStub({ provider: "ai-studio", slotWaitTimeoutMs: 1_000 });
  const speechKey = "a".repeat(64);

  const lease1 = await manager.beginTurn(
    "trace_tts_1",
    false,
    process.pid,
    speechKey,
    undefined,
    false,
    "ai-studio",
  );
  assert.equal(lease1.reused, false);
  assert.equal(lease1.targetId, "cdp-target-1");
  assert.equal(host.turnTabs.size, 1);

  // Request 2 cùng key tới khi request 1 vẫn đang running -> phải chờ reactive thay vì mở tab trùng
  const lease2Promise = manager.beginTurn(
    "trace_tts_2",
    false,
    process.pid,
    speechKey,
    undefined,
    false,
    "ai-studio",
  );

  // Sau 30ms vẫn chỉ có 1 tab và waiter đang chờ
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(host.turnTabs.size, 1);
  assert.equal(manager.scheduler.pendingKeyCount("ai-studio", "default", speechKey), 1);

  // Request 1 hoàn tất (retain = true) -> đánh thức request 2 tức thì để reuse đúng tab đó
  const releasedAt = Date.now();
  await manager.endTurn("trace_tts_1", process.pid, "completed", false, undefined, true, false);
  const lease2 = await lease2Promise;

  assert.equal(lease2.reused, true);
  assert.equal(lease2.tabId, lease1.tabId);
  assert.equal(lease2.targetId, "cdp-target-1");
  assert.equal(host.turnTabs.size, 1);
  assert.ok(Date.now() - releasedAt < 200);
  assert.equal(logs.some(([, ev]) => ev === "browser.turn_wait_same_key"), true);
});

test("TurnTabManager xếp hàng reactive khi chạm trần maxSurfaces (M365 = 3) và hỗ trợ AbortSignal", async () => {
  const { host, manager, logs } = createReactiveHostStub({ provider: "m365", slotWaitTimeoutMs: 1_000 });

  for (let i = 1; i <= 3; i += 1) {
    await manager.beginTurn(`trace_m365_${i}`, false, process.pid, String(i).repeat(64), "m365", false, "m365");
  }
  assert.equal(host.turnTabs.size, 3);

  // Request 4 chờ slot reactive
  const wait4Promise = manager.beginTurn("trace_m365_4", false, process.pid, "4".repeat(64), "m365", false, "m365");

  // Request 5 bị abort ngay khi đang chờ slot
  const abort5 = new AbortController();
  const wait5Promise = manager.beginTurn(
    "trace_m365_5",
    false,
    process.pid,
    "5".repeat(64),
    "m365",
    false,
    "m365",
    abort5.signal,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(manager.scheduler.pendingSlotCount("m365"), 2);

  abort5.abort(new DOMException("caller disconnected", "AbortError"));
  await assert.rejects(wait5Promise, /caller disconnected/i);
  assert.equal(manager.scheduler.pendingSlotCount("m365"), 1);

  // Giải phóng tab 1 -> request 4 lập tức được cấp slot
  await manager.endTurn("trace_m365_1", process.pid, "completed", false, undefined, false, false);
  const lease4 = await wait4Promise;
  assert.equal(lease4.reused, false);
  assert.equal(host.turnTabs.size, 3);
  assert.equal(logs.some(([, ev]) => ev === "browser.turn_wait_slot"), true);
});

test("Concurrent cold allocation reserves M365 capacity before asynchronous tab creation", async () => {
  const { host, manager } = createReactiveHostStub({
    provider: "m365",
    slotWaitTimeoutMs: 1_000,
  });
  const originalCreate = host.createTurnTab.bind(host);
  let releaseCreation;
  const creationGate = new Promise(resolve => { releaseCreation = resolve; });
  let creationAttempts = 0;
  host.createTurnTab = async (...args) => {
    creationAttempts += 1;
    await creationGate;
    args[4]?.throwIfAborted();
    return originalCreate(...args);
  };
  const controllers = Array.from({ length: 4 }, () => new AbortController());
  const requests = controllers.map((controller, index) =>
    manager.beginTurn(
      `cold_capacity_${index}`,
      false,
      process.pid,
      String(index + 1).repeat(64),
      "m365",
      false,
      "m365",
      controller.signal,
    ),
  );
  const settled = Promise.allSettled(requests);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(creationAttempts, 3, "pending allocations must count toward provider capacity");
    assert.equal(manager.scheduler.pendingSlotCount("m365"), 1);
    releaseCreation();
    await Promise.all(requests.slice(0, 3));
    assert.equal(host.turnTabs.size, 3);
    await manager.endTurn("cold_capacity_0", process.pid, "completed", false, undefined, false, false);
    await requests[3];
    assert.equal(host.turnTabs.size, 3);
    assert.equal(manager.scheduler.pendingCount(), 0);
  } finally {
    for (const controller of controllers) controller.abort();
    releaseCreation();
    await settled;
    manager.destroy();
  }
});

test("Concurrent cold requests with identical conversation identity cannot allocate duplicate surfaces", async () => {
  const { host, manager } = createReactiveHostStub({
    provider: "chatgpt",
    slotWaitTimeoutMs: 1_000,
  });
  const originalCreate = host.createTurnTab.bind(host);
  let releaseCreation;
  const creationGate = new Promise(resolve => { releaseCreation = resolve; });
  let creationAttempts = 0;
  host.createTurnTab = async (...args) => {
    creationAttempts += 1;
    await creationGate;
    args[4]?.throwIfAborted();
    return originalCreate(...args);
  };
  const key = "a".repeat(64);
  const controller = new AbortController();
  const requests = ["cold_same_key_1", "cold_same_key_2"].map(traceId =>
    manager.beginTurn(traceId, false, process.pid, key, "chatgpt", false, "chatgpt", controller.signal),
  );
  const settled = Promise.allSettled(requests);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(creationAttempts, 1, "same-key serialization must include pending allocation");
    assert.equal(manager.scheduler.pendingKeyCount("chatgpt", "default", key), 1);
    releaseCreation();
    const first = await requests[0];
    await manager.endTurn("cold_same_key_1", process.pid, "completed", false, undefined, true, true,
      "12345678-1234-4234-8234-123456789abc");
    const second = await requests[1];
    assert.equal(second.reused, true);
    assert.equal(second.tabId, first.tabId);
    assert.equal(host.turnTabs.size, 1);
    assert.equal(creationAttempts, 1);
  } finally {
    controller.abort();
    releaseCreation();
    await settled;
    manager.destroy();
  }
});

test("Failed pending allocation releases its reservation and wakes the next same-key request", async () => {
  const { host, manager } = createReactiveHostStub({
    provider: "chatgpt",
    slotWaitTimeoutMs: 1_000,
  });
  const originalCreate = host.createTurnTab.bind(host);
  let rejectCreation;
  const creationGate = new Promise((_, reject) => { rejectCreation = reject; });
  host.createTurnTab = async (...args) => {
    if (args[0] === "failed_creation") await creationGate;
    return originalCreate(...args);
  };
  const key = "b".repeat(64);
  const controller = new AbortController();
  const first = manager.beginTurn("failed_creation", false, process.pid, key, "chatgpt", false, "chatgpt", controller.signal);
  const firstRejection = assert.rejects(first, /synthetic bootstrap failure/);
  const next = manager.beginTurn("next_creation", false, process.pid, key, "chatgpt", false, "chatgpt", controller.signal);
  const settled = Promise.allSettled([first, next, firstRejection]);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(manager.pendingAllocationCount("chatgpt"), 1);
    assert.equal(manager.scheduler.pendingKeyCount("chatgpt", "default", key), 1);
    rejectCreation(new Error("synthetic bootstrap failure"));
    await firstRejection;
    const lease = await next;
    assert.equal(lease.reused, false);
    assert.equal(host.turnTabs.size, 1);
    assert.equal(manager.pendingAllocationCount(), 0);
    assert.equal(manager.scheduler.pendingCount(), 0);
  } finally {
    controller.abort();
    rejectCreation(new Error("test cleanup"));
    await settled;
    manager.destroy();
  }
});

test("Pending allocation blocks profile mutation only for its own provider", async () => {
  const { host, manager } = createReactiveHostStub({ provider: "chatgpt" });
  const originalCreate = host.createTurnTab.bind(host);
  let releaseCreation;
  const gate = new Promise(resolve => { releaseCreation = resolve; });
  host.createTurnTab = async (...args) => {
    await gate;
    return originalCreate(...args);
  };
  const request = manager.beginTurn("profile_guard", false, process.pid, "c".repeat(64), "chatgpt", false, "chatgpt");
  const settled = Promise.allSettled([request]);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(host.turnTabs.size, 0);
    assert.equal(manager.hasPendingAllocation("chatgpt"), true);
    assert.throws(
      () => BrowserHost.prototype._assertProfileMutationAllowed.call(host, "chatgpt"),
      /while a Codex turn is running/,
    );
    assert.equal(BrowserHost.prototype._assertProfileMutationAllowed.call(host, "gemini").id, "gemini");
    releaseCreation();
    await request;
    assert.equal(manager.hasPendingAllocation(), false);
  } finally {
    releaseCreation();
    await settled;
    manager.destroy();
  }
});

test("Đóng tab AI Studio ở trạng thái ready (evict/reconcile) KHÔNG kích hoạt cooldown 3s", () => {
  const { host, manager } = createReactiveHostStub({ provider: "ai-studio" });
  const readyTab = {
    id: "ai-ready-1",
    traceId: "trace-ready-1",
    provider: "ai-studio",
    status: "ready",
    view: { webContents: createMockWebContents("ready-target") },
  };
  host.turnTabs.set(readyTab.id, readyTab);

  manager.removeTurnTab(readyTab, false);
  assert.equal(manager.lastClosedAtByProvider.get("ai-studio"), undefined);

  const failedTab = {
    id: "ai-failed-1",
    traceId: "trace-failed-1",
    provider: "ai-studio",
    status: "error",
    view: { webContents: createMockWebContents("failed-target") },
  };
  host.turnTabs.set(failedTab.id, failedTab);

  manager.removeTurnTab(failedTab, false);
  assert.ok(manager.lastClosedAtByProvider.get("ai-studio") > 0);
});

test("beginTurn nền (reveal=false) không cướp selectedTabId của tab khác đang running", async () => {
  const { host, manager } = createReactiveHostStub({ provider: "gemini", slotWaitTimeoutMs: 500 });

  const first = await manager.beginTurn("trace_g1", false, process.pid, "a".repeat(64), "gemini", false, "gemini");
  assert.equal(host.selectedTabId, first.tabId);

  // Tab thứ 2 chạy nền khi tab 1 đang running -> giữ nguyên selectedTabId ở tab 1
  const second = await manager.beginTurn("trace_g2", false, process.pid, "b".repeat(64), "gemini", false, "gemini");
  assert.equal(host.selectedTabId, first.tabId);

  // Khi tab 3 có reveal=true -> được phép chuyển selectedTabId
  const third = await manager.beginTurn("trace_g3", true, process.pid, "c".repeat(64), "gemini", false, "gemini");
  assert.equal(host.selectedTabId, third.tabId);
  assert.notEqual(second.tabId, third.tabId);
});

test("_assertProfileMutationAllowed chỉ chặn theo đúng provider đang có turn running", () => {
  const providerRegistry = createDefaultProviderRegistry();
  const host = Object.assign(Object.create(BrowserHost.prototype), {
    provider: "ai-studio",
    providerRegistry,
    manualOperation: null,
    loginOperation: null,
    externalChromeLogin: null,
    turnTabs: new Map([
      ["ai-1", { id: "ai-1", traceId: "trace-ai", provider: "ai-studio", status: "running" }],
    ]),
  });

  // AI Studio đang chạy -> bị chặn đổi profile AI Studio
  assert.throws(
    () => host._assertProfileMutationAllowed("ai-studio"),
    /Google AI Studio while a Codex turn is running/,
  );

  // Nhưng Gemini không có turn running -> vẫn cho phép đổi profile Gemini
  const geminiProvider = host._assertProfileMutationAllowed("gemini");
  assert.equal(geminiProvider.id, "gemini");
});

test("sameKeyWaitTimeoutMs độc lập và giữ được chờ lâu hơn slotWaitTimeoutMs (dùng cho TTS dài >25s)", () => {
  const host = { turnTabs: new Map(), closedTurnOwners: new Map(), userCancelledTurnOwners: new Map() };
  const prodManager = new TurnTabManager(host);
  assert.equal(prodManager.slotWaitTimeoutMs, 90_000);
  assert.equal(prodManager.sameKeyWaitTimeoutMs, 150_000);
  prodManager.destroy();
});

test("notifySlotFreed bỏ qua provider đang kín maxSurfaces và đánh thức đúng provider còn khả năng chạy ở global cap 10 tab", async () => {
  const { host, manager } = createReactiveHostStub({ provider: "m365", slotWaitTimeoutMs: 1_000 });
  // Lấp 10 tab đang chạy: 3 m365 (kín MAX_M365_SURFACES=3) + 5 ai-studio + 2 gemini
  for (let i = 1; i <= 3; i += 1) {
    await manager.beginTurn(`m365_${i}`, false, process.pid, `m365_${i}`.repeat(16).slice(0, 64), "codex", false, "m365");
  }
  for (let i = 1; i <= 5; i += 1) {
    await manager.beginTurn(`ai_${i}`, false, process.pid, `ai_${i}`.repeat(16).slice(0, 64), "codex", false, "ai-studio");
  }
  for (let i = 1; i <= 2; i += 1) {
    await manager.beginTurn(`gem_${i}`, false, process.pid, `gem_${i}`.repeat(16).slice(0, 64), "codex", false, "gemini");
  }
  assert.equal(host.turnTabs.size, 10);

  // Waiter 1 (m365) đến trước nhưng m365 vẫn kín 3/3;
  // Waiter 2 (chatgpt) đến sau nhưng chatgpt mới 0/8 -> chỉ bị chặn bởi trần toàn cục 10 tab.
  const m365Waiter = manager.beginTurn("m365_4", false, process.pid, "z".repeat(64), "codex", false, "m365");
  const gptWaiter = manager.beginTurn("gpt_1", false, process.pid, "y".repeat(64), "codex", false, "chatgpt");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(manager.scheduler.pendingSlotCount(), 2);

  // Khi 1 tab Gemini kết thúc (non-retained -> giải phóng 1 slot toàn cục):
  // Scheduler phải bỏ qua m365_4 (đang kín 3/3) và đánh thức đúng gpt_1 thay vì lost wakeup.
  await manager.endTurn("gem_1", process.pid, "completed", false, undefined, false, false);
  const gptLease = await gptWaiter;
  assert.equal(gptLease.reused, false);
  assert.equal(host.turnTabs.size, 10);

  // Sau đó giải phóng 1 tab m365 -> m365_4 được đánh thức ngay
  await manager.endTurn("m365_1", process.pid, "completed", false, undefined, false, false);
  const m365Lease = await m365Waiter;
  assert.equal(m365Lease.reused, false);
  assert.equal(host.turnTabs.size, 10);
});

test("presentTurnView giữ nguyên deviceEmulationViewport cho tab nền AI Studio ở trạng thái ready", () => {
  let disableCalls = 0;
  const tab = {
    id: "ai-ready-emul",
    provider: "ai-studio",
    status: "ready",
    rendererReady: true,
    deviceEmulationViewport: { width: 1120, height: 720 },
    deviceEmulationDirty: false,
    view: {
      setBounds() {},
      setVisible() {},
      webContents: {
        disableDeviceEmulation() {
          disableCalls += 1;
        },
      },
    },
  };
  const { manager } = createReactiveHostStub({ provider: "ai-studio" });
  manager.host.hiddenTurnBounds = () => ({ x: 1121, y: 721, width: 1120, height: 720 });

  manager.presentTurnView(tab, false);
  assert.equal(disableCalls, 0);
  assert.deepEqual(tab.deviceEmulationViewport, { width: 1120, height: 720 });
  assert.equal(tab.deviceEmulationDirty, false);
});
