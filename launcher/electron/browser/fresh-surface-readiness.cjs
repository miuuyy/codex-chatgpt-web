"use strict";

const FRESH_TEXT_TARGETS = Object.freeze({
  chatgpt: {
    origin: "https://chatgpt.com",
    path: "/",
    composer: 'div.ProseMirror[data-composer-markdown][role="textbox"], #prompt-textarea',
    occupied: '[data-talvt-turn-state], [data-message-author-role], [data-markdown-text-style="assistant-message"], [data-testid="stop-button"], button[aria-label="Stop generating"]',
    accountEvidence: "profileMenu",
  },
  gemini: {
    origin: "https://gemini.google.com",
    path: "/app",
    composer: 'rich-textarea .ql-editor[contenteditable="true"][role="textbox"]',
    occupied: 'model-response, user-query, uploader-file-preview, gem-media-attachment, gem-icon-button.send-button.stop, button[aria-label="Deselect Images"]',
    accountEvidence: "accountControl",
  },
  "ai-studio": {
    origin: "https://aistudio.google.com",
    path: "/prompts/new_chat",
    composer: 'textarea[aria-label="Enter a prompt"]',
    occupied: '.chat-session-content ms-chat-turn, button[aria-label*="Stop" i]',
  },
});

function resolveFreshTextTarget(providerId, rawUrl) {
  const target = FRESH_TEXT_TARGETS[providerId];
  if (!target || typeof rawUrl !== "string") return null;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const allowedOrigins = Array.isArray(target.origins) ? target.origins : [target.origin];
  if (!allowedOrigins.includes(url.origin) || url.username || url.password || url.hash) return null;
  if (providerId === "gemini") {
    const isGeminiHome = url.pathname === target.path || /^\/u\/\d+\/app\/?$/.test(url.pathname);
    if (!isGeminiHome || url.search) return null;
    return `${target.origin}${target.path}`;
  }
  if (url.pathname !== target.path) return null;
  if (providerId === "ai-studio") {
    const models = url.searchParams.getAll("model");
    if ([...url.searchParams.keys()].length !== 1 || models.length !== 1
      || !/^gemini-[a-z0-9._-]+$/i.test(models[0])
      || /tts|speech|image|audio|live|robotics/i.test(models[0])) return null;
    return `${target.origin}${target.path}?model=${encodeURIComponent(models[0])}`;
  }
  return url.search ? null : `${target.origin}${target.path}`;
}

function matchesFreshTextTarget(providerId, expectedUrl, actualUrl) {
  const expected = resolveFreshTextTarget(providerId, expectedUrl);
  const actual = resolveFreshTextTarget(providerId, actualUrl);
  if (expected === null || actual === null) return false;
  return expected === actual;
}

// Read-only probe. This does not select capabilities, enter a prompt,
// establish conversation ownership or replace the adapter's normal checks.
async function inspectFreshTextSurfaceDetail(provider, contents, identity) {
  const target = FRESH_TEXT_TARGETS[identity?.providerId];
  if (!target || provider?.id !== identity.providerId || identity.surfaceKind !== "text-chat") {
    return { ready: false, reason: "invalid_identity" };
  }
  if (!contents || contents.isDestroyed()) {
    return { ready: false, reason: "destroyed" };
  }
  if (!matchesFreshTextTarget(provider.id, identity.bootstrapTarget, contents.getURL())) {
    return { ready: false, reason: "url_mismatch" };
  }
  try {
    const auth = await provider.probeAuthentication(contents);
    if (auth?.authenticated !== true) return { ready: false, reason: "auth_unauthenticated" };
    if (auth.composer !== true) return { ready: false, reason: "auth_missing_composer" };
    if (auth.loginControl || auth.signInButton) return { ready: false, reason: "auth_login_control" };
    if (target.accountEvidence && auth[target.accountEvidence] !== true) {
      return { ready: false, reason: "auth_missing_account_evidence" };
    }
    if (!matchesFreshTextTarget(provider.id, identity.bootstrapTarget, auth.url)) {
      return { ready: false, reason: "auth_url_mismatch" };
    }

    const result = await contents.executeJavaScript(`(${function inspect(selectors) {
      const visible = element => {
        const bounds = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return bounds.width > 0 && bounds.height > 0
          && style.display !== "none" && style.visibility !== "hidden";
      };
      if (document.readyState !== "complete") {
        return { url: location.href, ready: false, reason: "doc_not_complete" };
      }
      const composers = [...document.querySelectorAll(selectors.composer)].filter(visible);
      if (composers.length === 0) {
        return { url: location.href, ready: false, reason: "composer_missing" };
      }
      if (composers.length > 1) {
        return { url: location.href, ready: false, reason: "composer_multiple" };
      }
      const composer = composers[0];
      if (composer.disabled || composer.readOnly
        || composer.getAttribute("aria-disabled") === "true"
        || composer.getAttribute("aria-readonly") === "true") {
        return { url: location.href, ready: false, reason: "composer_disabled" };
      }
      if (!composer.isContentEditable && composer.tagName !== "TEXTAREA") {
        return { url: location.href, ready: false, reason: "composer_not_editable" };
      }
      if (String(composer.value ?? composer.innerText ?? "").trim()) {
        return { url: location.href, ready: false, reason: "composer_non_empty" };
      }
      if (document.querySelector(selectors.occupied)) {
        return { url: location.href, ready: false, reason: "occupied_dom" };
      }
      const hasBlockingModal = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].some(visible);
      const hasVisibleAlert = [...document.querySelectorAll('[role="alert"]')].some(element =>
        visible(element) && String(element.innerText ?? element.textContent ?? "").trim().length > 0,
      );
      if (hasBlockingModal || hasVisibleAlert) {
        return { url: location.href, ready: false, reason: "blocking_dialog" };
      }
      if ([...document.querySelectorAll('input[type="file"]')].some(input => input.files?.length)) {
        return { url: location.href, ready: false, reason: "file_attached" };
      }
      return { url: location.href, ready: true, reason: null };
    }.toString()})(${JSON.stringify(target)})`, true);

    if (contents.isDestroyed()) return { ready: false, reason: "destroyed" };
    if (result?.ready !== true) {
      return { ready: false, reason: typeof result?.reason === "string" ? result.reason : "probe_rejected" };
    }
    if (!matchesFreshTextTarget(provider.id, identity.bootstrapTarget, result.url)
      || !matchesFreshTextTarget(provider.id, identity.bootstrapTarget, contents.getURL())) {
      return { ready: false, reason: "url_drifted" };
    }
    return { ready: true, reason: null };
  } catch {
    return { ready: false, reason: "probe_error" };
  }
}

function sleepWithSignal(milliseconds, signal) {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

async function verifyFreshTextSurfaceDetailed(
  provider,
  contents,
  identity,
  { signal, timeoutMs = 3000, pollTimeoutMs = 0, pollIntervalMs = 250 } = {},
) {
  if (signal?.aborted) return { ready: false, reason: "aborted" };
  const budgetMs = Math.max(timeoutMs, Number.isFinite(pollTimeoutMs) && pollTimeoutMs > 0 ? pollTimeoutMs : 0);
  const deadline = AbortSignal.timeout(budgetMs);
  const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const startedAt = Date.now();
  let lastReason = null;
  let onAbort;
  const aborted = new Promise(resolve => {
    onAbort = () => resolve({ ready: false, reason: signal?.aborted ? "aborted" : "timeout" });
    lifetime.addEventListener("abort", onAbort, { once: true });
    if (lifetime.aborted) onAbort();
  });
  try {
    while (!lifetime.aborted) {
      const check = await Promise.race([
        inspectFreshTextSurfaceDetail(provider, contents, identity),
        aborted,
      ]);
      if (check.ready) return check;
      lastReason = check.reason;
      if (!(pollTimeoutMs > 0) || lifetime.aborted || !contents || contents.isDestroyed()
        || !matchesFreshTextTarget(identity?.providerId, identity?.bootstrapTarget, contents.getURL())) {
        return { ready: false, reason: lastReason || "readiness_rejected" };
      }
      const remaining = budgetMs - (Date.now() - startedAt);
      if (remaining <= 0) return { ready: false, reason: lastReason || "timeout" };
      await sleepWithSignal(Math.min(pollIntervalMs, remaining), lifetime);
    }
    return { ready: false, reason: signal?.aborted ? "aborted" : (lastReason || "timeout") };
  } catch {
    return { ready: false, reason: "probe_error" };
  } finally {
    lifetime.removeEventListener("abort", onAbort);
  }
}

async function verifyFreshTextSurface(provider, contents, identity, options = {}) {
  const result = await verifyFreshTextSurfaceDetailed(provider, contents, identity, options);
  return result.ready === true;
}

module.exports = {
  resolveFreshTextTarget,
  matchesFreshTextTarget,
  verifyFreshTextSurface,
  verifyFreshTextSurfaceDetailed,
};
