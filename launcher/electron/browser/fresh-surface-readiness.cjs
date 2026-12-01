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
  m365: {
    origin: "https://m365.cloud.microsoft",
    path: "/chat",
    composer: '#m365-chat-editor-target-element',
    occupied: '[data-message-author-role], .fai-SendButton__stopIcon, button[aria-label="Stop generating"]',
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
  if (url.origin !== target.origin || url.pathname !== target.path
    || url.username || url.password || url.hash) return null;
  if (providerId === "ai-studio") {
    const models = url.searchParams.getAll("model");
    if ([...url.searchParams.keys()].length !== 1 || models.length !== 1
      || !/^gemini-[a-z0-9.-]+$/i.test(models[0])
      || /tts|speech|image|audio|live|robotics/i.test(models[0])) return null;
    return `${target.origin}${target.path}?model=${encodeURIComponent(models[0])}`;
  }
  return url.search ? null : `${target.origin}${target.path}`;
}

function matchesFreshTextTarget(providerId, expectedUrl, actualUrl) {
  const expected = resolveFreshTextTarget(providerId, expectedUrl);
  return expected !== null && expected === resolveFreshTextTarget(providerId, actualUrl);
}

// Read-only probe. This does not select capabilities, enter a prompt,
// establish conversation ownership or replace the adapter's normal checks.
async function inspectFreshTextSurface(provider, contents, identity) {
  const target = FRESH_TEXT_TARGETS[identity?.providerId];
  if (!target || provider?.id !== identity.providerId
    || identity.surfaceKind !== "text-chat"
    || !contents || contents.isDestroyed()
    || !matchesFreshTextTarget(provider.id, identity.bootstrapTarget, contents.getURL())) return false;
  try {
    const auth = await provider.probeAuthentication(contents);
    if (auth?.authenticated !== true || auth.composer !== true
      || auth.loginControl || auth.signInButton
      || (target.accountEvidence && auth[target.accountEvidence] !== true)
      || !matchesFreshTextTarget(provider.id, identity.bootstrapTarget, auth.url)) return false;

    const result = await contents.executeJavaScript(`(${function inspect(selectors) {
      const visible = element => {
        const bounds = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return bounds.width > 0 && bounds.height > 0
          && style.display !== "none" && style.visibility !== "hidden";
      };
      const composers = [...document.querySelectorAll(selectors.composer)].filter(visible);
      const composer = composers.length === 1 ? composers[0] : null;
      return {
        url: location.href,
        ready: document.readyState === "complete"
          && Boolean(composer)
          && !composer.disabled && !composer.readOnly
          && composer.getAttribute("aria-disabled") !== "true"
          && composer.getAttribute("aria-readonly") !== "true"
          && (composer.isContentEditable || composer.tagName === "TEXTAREA")
          && !String(composer.value ?? composer.innerText ?? "").trim()
          && !document.querySelector(selectors.occupied)
          && ![...document.querySelectorAll('[role="dialog"], [aria-modal="true"], [role="alert"]')].some(visible)
          && ![...document.querySelectorAll('input[type="file"]')].some(input => input.files?.length),
      };
    }.toString()})(${JSON.stringify(target)})`, true);

    return !contents.isDestroyed()
      && result?.ready === true
      && matchesFreshTextTarget(provider.id, identity.bootstrapTarget, result.url)
      && matchesFreshTextTarget(provider.id, identity.bootstrapTarget, contents.getURL());
  } catch {
    return false;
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
    timer.unref?.();
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

async function verifyFreshTextSurface(
  provider,
  contents,
  identity,
  { signal, timeoutMs = 3000, pollTimeoutMs = 0, pollIntervalMs = 250 } = {},
) {
  if (signal?.aborted) return false;
  const budgetMs = Math.max(timeoutMs, Number.isFinite(pollTimeoutMs) && pollTimeoutMs > 0 ? pollTimeoutMs : 0);
  const deadline = AbortSignal.timeout(budgetMs);
  const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const startedAt = Date.now();
  let onAbort;
  const aborted = new Promise(resolve => {
    onAbort = () => resolve(false);
    lifetime.addEventListener("abort", onAbort, { once: true });
    if (lifetime.aborted) onAbort();
  });
  try {
    while (!lifetime.aborted) {
      const ready = await Promise.race([
        inspectFreshTextSurface(provider, contents, identity),
        aborted,
      ]);
      if (ready) return true;
      if (!(pollTimeoutMs > 0) || lifetime.aborted || !contents || contents.isDestroyed()
        || !matchesFreshTextTarget(identity?.providerId, identity?.bootstrapTarget, contents.getURL())) {
        return false;
      }
      const remaining = budgetMs - (Date.now() - startedAt);
      if (remaining <= 0) return false;
      await sleepWithSignal(Math.min(pollIntervalMs, remaining), lifetime);
    }
    return false;
  } catch {
    return false;
  } finally {
    lifetime.removeEventListener("abort", onAbort);
  }
}

module.exports = {
  resolveFreshTextTarget,
  matchesFreshTextTarget,
  verifyFreshTextSurface,
};
