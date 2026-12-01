"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveFreshTextTarget,
  matchesFreshTextTarget,
  verifyFreshTextSurface,
  verifyFreshTextSurfaceDetailed,
} = require("../electron/browser/fresh-surface-readiness.cjs");

const targets = {
  chatgpt: "https://chatgpt.com/",
  gemini: "https://gemini.google.com/app",
  "ai-studio": "https://aistudio.google.com/prompts/new_chat?model=gemini-4-hydrogen",
};

function fixture(providerId = "chatgpt") {
  const url = targets[providerId];
  const identity = {
    providerId,
    profileId: "default",
    partition: `persist:test-${providerId}`,
    surfaceKind: "text-chat",
    bootstrapTarget: url,
  };
  const state = {
    url,
    destroyed: false,
    auth: {
      url,
      authenticated: true,
      composer: true,
      profileMenu: true,
      accountControl: true,
    },
    result: { url, ready: true },
    evaluations: 0,
  };
  const provider = {
    id: providerId,
    probeAuthentication: async () => state.auth,
  };
  const contents = {
    getURL: () => state.url,
    isDestroyed: () => state.destroyed,
    executeJavaScript: async () => {
      state.evaluations++;
      return state.result;
    },
  };
  return {
    state,
    identity,
    provider,
    contents,
    verify: () => verifyFreshTextSurface(provider, contents, identity),
  };
}

test("Fresh text targets accept exact provider home and model URLs", () => {
  for (const [providerId, url] of Object.entries(targets)) {
    assert.equal(resolveFreshTextTarget(providerId, url), url);
    assert.equal(matchesFreshTextTarget(providerId, url, url), true);
  }
});

test("Fresh text targets reject resume, auth, unknown origin and ambiguous query parameters", () => {
  const invalid = [
    ["chatgpt", "https://chatgpt.com/c/abc123456"],
    ["chatgpt", "https://chatgpt.com/?temporary-chat=true"],
    ["chatgpt", "https://chatgpt.com.evil.example/"],
    ["chatgpt", "https://user@chatgpt.com/"],
    ["chatgpt", "https://auth.openai.com/"],
    ["gemini", "https://gemini.google.com/app/abc123456"],
    ["gemini", "https://gemini.google.com/app#conversation"],
    ["m365", "https://m365.cloud.microsoft/chat?conversationId=abc123456"],
    ["m365", "https://login.microsoftonline.com/"],
    ["ai-studio", "https://aistudio.google.com/prompts/abc123456"],
    ["ai-studio", "https://aistudio.google.com/prompts/new_chat"],
    ["ai-studio", `${targets["ai-studio"]}&model=gemini-2`],
    ["ai-studio", `${targets["ai-studio"]}&other=true`],
    ["unknown", targets.chatgpt],
    ["chatgpt", "not-a-url"],
  ];
  for (const [providerId, url] of invalid) {
    assert.equal(resolveFreshTextTarget(providerId, url), null, url);
  }
});

test("Fresh text targets exclude specialized AI Studio models and distinguish model identity", () => {
  for (const model of [
    "gemini-2.5-pro-preview-tts",
    "gemini-3-pro-image",
    "gemini-live",
    "gemini-audio",
    "gemini-robotics",
  ]) {
    assert.equal(resolveFreshTextTarget(
      "ai-studio",
      `https://aistudio.google.com/prompts/new_chat?model=${model}`,
    ), null);
  }
  assert.equal(matchesFreshTextTarget(
    "ai-studio",
    targets["ai-studio"],
    "https://aistudio.google.com/prompts/new_chat?model=gemini-2.5-pro",
  ), false);
});

test("Readiness requires authentication and successful read-only DOM evidence for each provider", async () => {
  for (const providerId of Object.keys(targets)) {
    const f = fixture(providerId);
    assert.equal(await f.verify(), true, providerId);
    assert.equal(f.state.evaluations, 1);
    f.state.result.ready = false;
    assert.equal(await f.verify(), false, providerId);
  }
});

test("Readiness rejects missing account evidence, login and authentication fallback", async () => {
  for (const patch of [
    { authenticated: false },
    { composer: false },
    { profileMenu: false },
    { loginControl: true },
    { signInButton: true },
  ]) {
    const f = fixture();
    Object.assign(f.state.auth, patch);
    assert.equal(await f.verify(), false);
    assert.equal(f.state.evaluations, 0);
  }
  const gemini = fixture("gemini");
  gemini.state.auth.accountControl = false;
  assert.equal(await gemini.verify(), false);
});

test("Readiness fails closed for identity mismatch, destroyed contents and navigation changes", async () => {
  for (const mutate of [
    f => { f.identity.surfaceKind = "speech"; },
    f => { f.identity.providerId = "gemini"; },
    f => { f.state.destroyed = true; },
    f => { f.state.url = "https://chatgpt.com/c/abc123456"; },
    f => { f.state.auth.url = "https://auth.openai.com/"; },
    f => { f.state.result.url = "https://chatgpt.com/c/abc123456"; },
  ]) {
    const f = fixture();
    mutate(f);
    assert.equal(await f.verify(), false);
  }
  const changed = fixture();
  changed.contents.executeJavaScript = async () => {
    changed.state.url = "https://chatgpt.com/c/abc123456";
    return changed.state.result;
  };
  assert.equal(await changed.verify(), false);
});

test("Readiness probe errors do not propagate to foreground acquisition", async () => {
  const authFailure = fixture();
  authFailure.provider.probeAuthentication = async () => {
    throw new Error("authentication probe failed");
  };
  assert.equal(await authFailure.verify(), false);
  const domFailure = fixture();
  domFailure.contents.executeJavaScript = async () => {
    throw new Error("renderer unavailable");
  };
  assert.equal(await domFailure.verify(), false);
});

test("Background prewarm poll waits for SPA hydration and stops early on abort or URL drift", async () => {
  const hydrating = fixture();
  hydrating.state.auth.profileMenu = false;
  hydrating.state.result.ready = false;
  let attempts = 0;
  hydrating.provider.probeAuthentication = async () => {
    attempts++;
    if (attempts >= 3) {
      hydrating.state.auth.profileMenu = true;
      hydrating.state.result.ready = true;
    }
    return hydrating.state.auth;
  };
  assert.equal(
    await verifyFreshTextSurface(hydrating.provider, hydrating.contents, hydrating.identity, {
      timeoutMs: 500,
      pollTimeoutMs: 500,
      pollIntervalMs: 10,
    }),
    true,
  );
  assert.equal(attempts, 3);

  const drifted = fixture();
  drifted.state.result.ready = false;
  let driftAttempts = 0;
  drifted.provider.probeAuthentication = async () => {
    driftAttempts++;
    if (driftAttempts === 2) {
      drifted.state.url = "https://chatgpt.com/c/stale123";
    }
    return drifted.state.auth;
  };
  assert.equal(
    await verifyFreshTextSurface(drifted.provider, drifted.contents, drifted.identity, {
      timeoutMs: 500,
      pollTimeoutMs: 500,
      pollIntervalMs: 10,
    }),
    false,
  );
  assert.equal(driftAttempts, 2);

  const controller = new AbortController();
  const aborted = fixture();
  aborted.state.result.ready = false;
  let abortAttempts = 0;
  aborted.provider.probeAuthentication = async () => {
    abortAttempts++;
    if (abortAttempts === 1) controller.abort(new Error("cancelled"));
    return aborted.state.auth;
  };
  assert.equal(
    await verifyFreshTextSurface(aborted.provider, aborted.contents, aborted.identity, {
      signal: controller.signal,
      timeoutMs: 500,
      pollTimeoutMs: 500,
      pollIntervalMs: 50,
    }),
    false,
  );
  assert.equal(abortAttempts, 1);
});

test("M365 is excluded from Fresh Pool by default and Gemini /u/<index>/app paths resolve across redirects", () => {
  assert.equal(resolveFreshTextTarget("m365", "https://m365.cloud.microsoft/chat"), null);
  assert.equal(resolveFreshTextTarget("m365", "https://copilot.cloud.microsoft/chat"), null);
  assert.equal(
    matchesFreshTextTarget("m365", "https://m365.cloud.microsoft/chat", "https://m365.cloud.microsoft/chat"),
    false,
  );

  assert.equal(
    resolveFreshTextTarget("gemini", "https://gemini.google.com/u/0/app"),
    "https://gemini.google.com/app",
  );
  assert.equal(
    matchesFreshTextTarget("gemini", "https://gemini.google.com/app", "https://gemini.google.com/u/1/app/"),
    true,
  );
  assert.equal(
    resolveFreshTextTarget("gemini", "https://gemini.google.com/u/0/app/abc123456"),
    null,
  );
});

test("verifyFreshTextSurfaceDetailed returns allowlisted diagnostic reasons", async () => {
  const unauth = fixture("chatgpt");
  unauth.state.auth.authenticated = false;
  assert.deepEqual(
    await verifyFreshTextSurfaceDetailed(unauth.provider, unauth.contents, unauth.identity),
    { ready: false, reason: "auth_unauthenticated" },
  );

  const missingComposer = fixture("ai-studio");
  missingComposer.state.result = { url: missingComposer.state.url, ready: false, reason: "composer_missing" };
  assert.deepEqual(
    await verifyFreshTextSurfaceDetailed(missingComposer.provider, missingComposer.contents, missingComposer.identity),
    { ready: false, reason: "composer_missing" },
  );

  const blocking = fixture("gemini");
  blocking.state.result = { url: blocking.state.url, ready: false, reason: "blocking_dialog" };
  assert.deepEqual(
    await verifyFreshTextSurfaceDetailed(blocking.provider, blocking.contents, blocking.identity),
    { ready: false, reason: "blocking_dialog" },
  );

  const timedOut = fixture("chatgpt");
  timedOut.state.result = { url: timedOut.state.url, ready: false, reason: "composer_missing" };
  assert.deepEqual(
    await verifyFreshTextSurfaceDetailed(timedOut.provider, timedOut.contents, timedOut.identity, {
      timeoutMs: 25,
      pollTimeoutMs: 25,
      pollIntervalMs: 10,
    }),
    { ready: false, reason: "composer_missing" },
  );

  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  const aborted = fixture("chatgpt");
  assert.deepEqual(
    await verifyFreshTextSurfaceDetailed(aborted.provider, aborted.contents, aborted.identity, {
      signal: controller.signal,
    }),
    { ready: false, reason: "aborted" },
  );
});
