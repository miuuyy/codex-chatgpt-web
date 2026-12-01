"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createFreshTextSurface } = require("../electron/browser/fresh-surface-prewarm.cjs");

function createPrewarmFixture(overrides = {}) {
  const bootstrapTarget = overrides.bootstrapTarget
    || "https://aistudio.google.com/prompts/new_chat?model=gemini-4-hydrogen";
  const providerId = overrides.providerId || "ai-studio";
  const identity = {
    providerId,
    profileId: "p2",
    partition: `persist:test-${providerId}`,
    surfaceKind: "text-chat",
    bootstrapTarget,
  };

  class FakeContents extends EventEmitter {
    constructor() {
      super();
      this.url = bootstrapTarget;
      this.destroyed = false;
      this.closed = false;
      this.session = {};
      this.windowOpenHandler = null;
    }

    setWindowOpenHandler(handler) {
      this.windowOpenHandler = handler;
    }

    getURL() {
      return this.url;
    }

    isDestroyed() {
      return this.destroyed;
    }

    close() {
      this.closed = true;
      this.destroyed = true;
    }

    async executeJavaScript() {
      return { url: this.url, ready: true, reason: null };
    }
  }

  const contents = new FakeContents();
  const view = { webContents: contents };
  const invalidations = [];
  let detached = false;
  const controller = new AbortController();

  const provider = {
    id: providerId,
    probeAuthentication: async () => ({
      url: contents.url,
      authenticated: true,
      composer: true,
      signInButton: false,
    }),
  };

  const workerHost = {
    ensureReady: async () => {},
    attachView: () => true,
    detachView: () => {
      detached = true;
    },
  };

  return {
    identity,
    contents,
    view,
    invalidations,
    controller,
    provider,
    workerHost,
    isDetached: () => detached,
  };
}

test("will-redirect on subframe does not abort prewarm", async () => {
  const fx = createPrewarmFixture();
  let subframePreventedLegacy = false;
  let subframePreventedDetails = false;

  const surface = await createFreshTextSurface({
    identity: fx.identity,
    provider: fx.provider,
    workerHost: fx.workerHost,
    createView: () => fx.view,
    configureSession: () => {},
    signal: fx.controller.signal,
    onInvalidated: (reason, detail) => fx.invalidations.push({ reason, detail }),
    loadSurface: async contents => {
      // Legacy Electron 4-arg signature (event, url, isInPlace, isMainFrame=false)
      contents.emit(
        "will-redirect",
        { preventDefault: () => { subframePreventedLegacy = true; } },
        "https://accounts.google.com/RotateCookies?foo=1",
        false,
        false,
      );
      // Modern Electron event-object signature (details.isMainFrame=false)
      contents.emit(
        "will-redirect",
        {
          isMainFrame: false,
          url: "https://clients6.google.com/internal/frame?token=secret",
          preventDefault: () => { subframePreventedDetails = true; },
        },
        "https://clients6.google.com/internal/frame?token=secret",
        false,
        false,
      );
    },
  });

  assert.equal(subframePreventedLegacy, false);
  assert.equal(subframePreventedDetails, false);
  assert.deepEqual(fx.invalidations, []);
  assert.equal(surface.isCurrent(surface.documentGeneration), true);
  surface.dispose();
  assert.equal(fx.isDetached(), true);
});

test("will-navigate or will-redirect on main frame blocks and reports sanitized target", async () => {
  const fx = createPrewarmFixture();
  let mainPrevented = false;

  await assert.rejects(
    createFreshTextSurface({
      identity: fx.identity,
      provider: fx.provider,
      workerHost: fx.workerHost,
      createView: () => fx.view,
      configureSession: () => {},
      signal: fx.controller.signal,
      onInvalidated: (reason, detail) => fx.invalidations.push({ reason, detail }),
      loadSurface: async contents => {
        contents.emit(
          "will-redirect",
          {
            isMainFrame: true,
            url: "https://evil.example/login?token=secret-value#frag",
            preventDefault: () => { mainPrevented = true; },
          },
          "https://evil.example/login?token=secret-value#frag",
          false,
          true,
        );
      },
    }),
    error => error?.reason === "document_changed",
  );

  assert.equal(mainPrevented, true);
  assert.deepEqual(fx.invalidations, [
    {
      reason: "unexpected-navigation",
      detail: { target: "https://evil.example/login" },
    },
  ]);
  assert.equal(fx.isDetached(), true);
});

test("subframe did-start-navigation and did-navigate-in-page during verification do not invalidate", async () => {
  const fx = createPrewarmFixture();
  const baseProbe = fx.provider.probeAuthentication;
  fx.provider.probeAuthentication = async contents => {
    contents.emit("did-start-navigation", {
      isMainFrame: false,
      isInPlace: false,
      url: "https://clients6.google.com/iframe-nav",
    });
    contents.emit("did-navigate-in-page", {
      isMainFrame: false,
      url: "https://clients6.google.com/iframe-nav#state",
    });
    return await baseProbe(contents);
  };

  const surface = await createFreshTextSurface({
    identity: fx.identity,
    provider: fx.provider,
    workerHost: fx.workerHost,
    createView: () => fx.view,
    configureSession: () => {},
    signal: fx.controller.signal,
    onInvalidated: (reason, detail) => fx.invalidations.push({ reason, detail }),
    loadSurface: async () => {},
  });

  assert.deepEqual(fx.invalidations, []);
  assert.equal(surface.isCurrent(surface.documentGeneration), true);
  surface.dispose();
});
