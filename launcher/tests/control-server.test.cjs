const test = require("node:test");
const assert = require("node:assert/strict");
const { BrowserHost } = require("../electron/browser/browser-host.cjs");
const { BrowserControlServer } = require("../electron/browser/control-server.cjs");

test("disconnect cancels pending browser initialization and destroys only its owned document", async () => {
  const { EventEmitter } = require("node:events");
  for (const stalledAt of ["load", "mark"]) {
    let ready;
    const stalled = new Promise(resolve => { ready = resolve; });
    let settled;
    const finished = new Promise(resolve => { settled = resolve; });
    let pendingTab;
    let marks = 0;
    let closes = 0;
    const unrelated = { id: "unrelated", traceId: "other", status: "running", interactionMode: "automatic" };
    const host = Object.assign(Object.create(BrowserHost.prototype), {
      turnTabs: new Map([[unrelated.id, unrelated]]), userCancelledTurnOwners: new Map(), closedTurnOwners: new Map(),
      getBrowserInteractionMode: () => "automatic", logger: { info() {}, error() {} },
      window: { contentView: { removeChildView() {} } },
      syncPowerSaveBlocker() {}, syncViewVisibility() {}, writeDescriptor() {}, snapshot: () => ({}),
      async createTurnTab(traceId, helperPid, _conversation, _connector, signal) {
        let destroyed = false;
        let url = "about:blank";
        const contents = Object.assign(new EventEmitter(), {
          isDestroyed: () => destroyed, getURL: () => url, stop() {}, insertCSS: async () => {},
          loadURL: async target => {
            if (stalledAt === "load") { ready(); await new Promise(() => {}); }
            url = target;
          },
          executeJavaScript: async () => { marks++; ready(); await new Promise(() => {}); },
          close: () => { closes++; destroyed = true; contents.emit("destroyed"); },
        });
        pendingTab = { id: `pending-${stalledAt}`, traceId, helperPid, surfaceId: "a".repeat(32),
          status: "running", interactionMode: "automatic", initializingSurface: true, view: { webContents: contents } };
        this.turnTabs.set(pendingTab.id, pendingTab);
        try { await this.initializeTurnTab(pendingTab, signal); return pendingTab; }
        finally { settled(); }
      },
    });
    const server = await new BrowserControlServer({
      logger: { info() {}, warn() {}, error() {} }, getPreferences: () => ({}), getBrowserHost: () => host,
    }).start();
    const { endpoint, token } = server.descriptor();
    const controller = new AbortController();
    try {
      const response = fetch(`${endpoint}/v1/turn/start`, {
        method: "POST", signal: controller.signal,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ traceId: "pending-start", helperPid: process.pid }),
      });
      const rejected = assert.rejects(response, { name: "AbortError" });
      await stalled;
      controller.abort();
      await rejected;
      await finished;
      assert.equal(closes, 1);
      assert.equal(marks, stalledAt === "mark" ? 1 : 0);
      assert.equal(pendingTab.initializingSurface, true);
      assert.equal(pendingTab.view.webContents.listenerCount("destroyed"), 0);
      assert.deepEqual([...host.turnTabs.values()], [unrelated]);
    } finally { controller.abort(); await server.close(); }
  }
});

test("browser control server authenticates and owns turn visibility", async () => {
  const calls = [];
  const logs = [];
  const host = {
    browserInteractionMode: () => "automatic",
    beginTurn: (...args) => {
      calls.push(["start", ...args]);
      return {
        surfaceId: "launcher_surface_id_0123456789AB",
        tabId: "tab-1",
        reused: false,
        connectorBound: false,
      };
    },
    heartbeatTurn: (...args) => calls.push(["heartbeat", ...args]),
    endTurn: (...args) => {
      calls.push(["end", ...args]);
      return { cancelledByUser: false };
    },
  };
  const server = await new BrowserControlServer({
    logger: {
      info: (event, detail) => logs.push(["info", event, detail]),
      warn: (event, detail) => logs.push(["warn", event, detail]),
    },
    getBrowserHost: () => host,
    getPreferences: () => ({ showBrowserDuringTurns: true }),
  }).start();
  const descriptor = server.descriptor();
  try {
    const unauthenticated = await fetch(`${descriptor.endpoint}/v1/turn/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phase: "start", traceId: "abcdef123456" }),
    });
    assert.equal(unauthenticated.status, 401);

    const invalidOwner = await fetch(`${descriptor.endpoint}/v1/turn/start`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({ phase: "start", traceId: "abcdef123456", helperPid: 0 }),
    });
    assert.equal(invalidOwner.status, 400);

    const start = await fetch(`${descriptor.endpoint}/v1/turn/start`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        phase: "start",
        traceId: "abcdef123456",
        helperPid: process.pid,
        conversationKey: "a".repeat(64),
        connectorIdentity: "Codex Native2",
        requireRetainedConversation: true,
      }),
    });
    assert.equal(start.status, 200);

    const heartbeat = await fetch(`${descriptor.endpoint}/v1/turn/heartbeat`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        phase: "heartbeat",
        traceId: "abcdef123456",
        helperPid: process.pid,
        refreshViewport: true,
      }),
    });
    assert.equal(heartbeat.status, 200);

    const invalidRefresh = await fetch(`${descriptor.endpoint}/v1/turn/heartbeat`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        phase: "heartbeat",
        traceId: "abcdef123456",
        helperPid: process.pid,
        refreshViewport: "yes",
      }),
    });
    assert.equal(invalidRefresh.status, 400);

    const ownerlessEnd = await fetch(`${descriptor.endpoint}/v1/turn/end`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({ phase: "end", traceId: "abcdef123456", status: "failed" }),
    });
    assert.equal(ownerlessEnd.status, 400);

    const end = await fetch(`${descriptor.endpoint}/v1/turn/end`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        phase: "end",
        traceId: "abcdef123456",
        helperPid: process.pid,
        status: "completed",
        retain: true,
        connectorBound: true,
      }),
    });
    assert.equal(end.status, 200);
    const acquisitionSignal = calls[0].pop();
    assert.ok(acquisitionSignal instanceof AbortSignal);
    assert.equal(acquisitionSignal.aborted, false);
    assert.deepEqual(calls, [
      [
        "start",
        "abcdef123456",
        true,
        process.pid,
        "a".repeat(64),
        "Codex Native2",
        true,
      ],
      ["heartbeat", "abcdef123456", process.pid, true],
      ["end", "abcdef123456", process.pid, "completed", true, undefined, true, true],
    ]);
  } finally {
    await server.close();
  }
});

test("browser control server withholds a new turn lease until its browser surface is ready", async () => {
  let releaseSurface;
  let reportBegin;
  const surfaceReady = new Promise((resolve) => { releaseSurface = resolve; });
  const beginCalled = new Promise((resolve) => { reportBegin = resolve; });
  const server = await new BrowserControlServer({
    logger: { info() {}, warn() {}, error() {} },
    getBrowserHost: () => ({
      browserInteractionMode: () => "automatic",
      beginTurn() {
        reportBegin();
        return surfaceReady;
      },
    }),
    getPreferences: () => ({ showBrowserDuringTurns: false }),
  }).start();
  const descriptor = server.descriptor();
  try {
    let responseSettled = false;
    const responsePromise = fetch(`${descriptor.endpoint}/v1/turn/start`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        phase: "start",
        traceId: "surface123456",
        helperPid: process.pid,
      }),
    }).then((response) => {
      responseSettled = true;
      return response;
    });

    await beginCalled;
    await Promise.resolve();
    assert.equal(responseSettled, false);

    releaseSurface({
      surfaceId: "launcher_surface_id_0123456789AB",
      tabId: "tab-ready",
      reused: false,
      connectorBound: false,
    });
    const response = await responsePromise;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).tabId, "tab-ready");
  } finally {
    await server.close();
  }
});

test("browser control server reports a missing retained conversation as a typed conflict", async () => {
  const host = {
    browserInteractionMode: () => "automatic",
    beginTurn: () => {
      const error = new Error("The retained ChatGPT conversation is no longer available");
      error.code = "retained_conversation_unavailable";
      throw error;
    },
  };
  const server = await new BrowserControlServer({
    logger: { info() {}, warn() {} },
    getBrowserHost: () => host,
    getPreferences: () => ({ showBrowserDuringTurns: false }),
  }).start();
  const descriptor = server.descriptor();
  try {
    const response = await fetch(`${descriptor.endpoint}/v1/turn/start`, {
      method: "POST",
      headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        phase: "start",
        traceId: "missing123456",
        helperPid: process.pid,
        conversationKey: "a".repeat(64),
        requireRetainedConversation: true,
      }),
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {
      error: "The retained ChatGPT conversation is no longer available",
      code: "retained_conversation_unavailable",
    });
  } finally {
    await server.close();
  }
});

test("browser control server releases only ready tabs for an authenticated conversation key", async () => {
  const removed = [];
  const releaseEvents = [];
  const ready = {
    id: "ready-tab",
    traceId: "ready-trace",
    status: "ready",
    conversationKey: "b".repeat(64),
  };
  const running = {
    id: "running-tab",
    traceId: "running-trace",
    status: "running",
    conversationKey: "b".repeat(64),
  };
  const host = {
    turnTabs: new Map([[ready.id, ready], [running.id, running]]),
    logger: { info: (event, detail) => releaseEvents.push([event, detail]) },
    removeTurnTab(tab, abortRunning) {
      assert.equal(abortRunning, false);
      removed.push(tab.id);
      this.turnTabs.delete(tab.id);
    },
  };
  const server = await new BrowserControlServer({
    logger: { info() {}, warn() {} },
    getBrowserHost: () => host,
    getPreferences: () => ({}),
  }).start();
  const descriptor = server.descriptor();
  try {
    const unauthenticated = await fetch(`${descriptor.endpoint}/v1/turn/release`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationKey: "b".repeat(64) }),
    });
    assert.equal(unauthenticated.status, 401);

    const response = await fetch(`${descriptor.endpoint}/v1/turn/release`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${descriptor.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ conversationKey: "b".repeat(64) }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, released: 1 });
    assert.deepEqual(removed, ["ready-tab"]);
    assert.deepEqual([...host.turnTabs.keys()], ["running-tab"]);
    assert.deepEqual(releaseEvents, [["browser.tab_released", {
      tabId: "ready-tab",
      traceId: "ready-trace",
      status: "ready",
      reason: "retained_conversation_superseded",
    }]]);
  } finally {
    await server.close();
  }
});

test("browser control server rejects malformed retained-conversation contracts", async () => {
  const server = await new BrowserControlServer({
    logger: { info() {}, warn() {} },
    getBrowserHost: () => ({ beginTurn: () => assert.fail("invalid request reached browser host") }),
    getPreferences: () => ({}),
  }).start();
  const descriptor = server.descriptor();
  const post = (body) => fetch(`${descriptor.endpoint}/v1/turn/start`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${descriptor.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ traceId: "abcdef123456", helperPid: process.pid, ...body }),
  });
  try {
    assert.equal((await post({ conversationKey: "ABC" })).status, 400);
    assert.equal((await post({ requireRetainedConversation: true })).status, 400);
    assert.equal((await post({ connectorIdentity: "Codex Native2" })).status, 400);
    assert.equal((await post({ conversationIntent: "invalid" })).status, 400);
    assert.equal((await post({ conversationIntent: true })).status, 400);
    assert.equal((await post({
      conversationKey: "a".repeat(64),
      conversationIntent: "new",
      requireRetainedConversation: true,
    })).status, 400);
  } finally {
    await server.close();
  }
});

test("browser control server forwards explicit conversation intent without changing legacy requests", async () => {
  const calls = [];
  const server = await new BrowserControlServer({
    logger: { info() {}, warn() {} },
    getBrowserHost: () => ({
      provider: "m365",
      beginTurn: (...args) => {
        calls.push(args);
        return {
          surfaceId: "launcher_surface_id_0123456789AB",
          tabId: "tab-1",
          reused: false,
          connectorBound: false,
        };
      },
    }),
    getPreferences: () => ({}),
  }).start();
  const descriptor = server.descriptor();
  const post = (body, path = "/v1/turn/start") => fetch(`${descriptor.endpoint}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${descriptor.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      traceId: "abcdef123456",
      helperPid: process.pid,
      conversationKey: "a".repeat(64),
      ...body,
    }),
  });
  try {
    for (const intent of ["new", "resume", "unknown"]) {
      const response = await post({ conversationIntent: intent });
      assert.equal(response.status, 200);
      await response.json();
      assert.deepEqual(calls.at(-1).slice(8), [null, null, intent]);
    }
    const legacy = await post({});
    assert.equal(legacy.status, 200);
    await legacy.json();
    assert.equal(calls.at(-1).length, 7);
    assert.equal((await post({ conversationIntent: "new" }, "/v1/turn/heartbeat")).status, 400);
    assert.equal(calls.length, 4);
  } finally {
    await server.close();
  }
});

test("browser control server /v1/turn/release scopes release by provider, profileId, connectorIdentity and conversationId", async () => {
  const key = "c".repeat(64);
  const removed = [];
  const host = {
    provider: "chatgpt",
    providerRegistry: { has: id => id === "chatgpt" || id === "gemini" },
    turnTabs: new Map([
      ["tab-chatgpt-default", {
        id: "tab-chatgpt-default",
        traceId: "trace-1",
        status: "ready",
        conversationKey: key,
        provider: "chatgpt",
        profileId: "default",
        connectorIdentity: "chatgpt-web",
        conversationId: "conv-1",
      }],
      ["tab-chatgpt-p2", {
        id: "tab-chatgpt-p2",
        traceId: "trace-2",
        status: "ready",
        conversationKey: key,
        provider: "chatgpt",
        profileId: "p2",
        connectorIdentity: "chatgpt-web",
        conversationId: null,
      }],
      ["tab-gemini-default", {
        id: "tab-gemini-default",
        traceId: "trace-3",
        status: "ready",
        conversationKey: key,
        provider: "gemini",
        profileId: "default",
        connectorIdentity: "gemini:assistant",
        conversationId: "conv-g1",
      }],
      ["tab-running", {
        id: "tab-running",
        traceId: "trace-4",
        status: "running",
        conversationKey: key,
        provider: "chatgpt",
        profileId: "default",
        connectorIdentity: "chatgpt-web",
        conversationId: "conv-running",
      }],
    ]),
    removeTurnTab(tab) {
      this.turnTabs.delete(tab.id);
      removed.push(tab.id);
    },
    logger: { info() {} },
  };
  const server = await new BrowserControlServer({
    logger: { info() {}, warn() {} },
    getBrowserHost: () => host,
    getPreferences: () => ({}),
  }).start();
  const descriptor = server.descriptor();
  const release = (payload) => fetch(`${descriptor.endpoint}/v1/turn/release`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${descriptor.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  try {
    assert.equal((await release({ conversationKey: key, provider: "unknown" })).status, 400);
    assert.equal((await release({ conversationKey: key, profileId: "../bad" })).status, 400);
    assert.equal((await release({ conversationKey: key, requirePersistedConversationId: "yes" })).status, 400);

    const res1 = await release({
      conversationKey: key,
      provider: "chatgpt",
      profileId: "p2",
      requirePersistedConversationId: true,
    });
    assert.equal(res1.status, 200);
    assert.deepEqual(await res1.json(), { ok: true, released: 0 });

    const res2 = await release({
      conversationKey: key,
      provider: "chatgpt",
      profileId: "default",
      connectorIdentity: "chatgpt-web",
      requirePersistedConversationId: true,
    });
    assert.equal(res2.status, 200);
    assert.deepEqual(await res2.json(), { ok: true, released: 1 });
    assert.deepEqual(removed, ["tab-chatgpt-default"]);
    assert.equal(host.turnTabs.has("tab-chatgpt-p2"), true);
    assert.equal(host.turnTabs.has("tab-gemini-default"), true);
    assert.equal(host.turnTabs.has("tab-running"), true);
  } finally {
    await server.close();
  }
});
