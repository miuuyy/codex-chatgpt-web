"use strict";

const { randomBytes } = require("node:crypto");
const {
  matchesFreshTextTarget,
  verifyFreshTextSurfaceDetailed,
} = require("./fresh-surface-readiness.cjs");

const FRESH_PREWARM_TIMEOUT_MS = 20_000;

function resolveNavigationMainFrame(event, detailsOrUrl, isMainFrameArg) {
  if (typeof event?.isMainFrame === "boolean") return event.isMainFrame;
  if (detailsOrUrl && typeof detailsOrUrl === "object" && typeof detailsOrUrl.isMainFrame === "boolean") {
    return detailsOrUrl.isMainFrame;
  }
  if (typeof isMainFrameArg === "boolean") return isMainFrameArg;
  return undefined;
}

function sanitizeNavigationTarget(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

/**
 * Creates an unowned text-chat document in the requested browser partition.
 * The caller owns its capacity reservation and must either publish or dispose
 * the returned surface. No turn metadata or user content is accepted here.
 */
async function createFreshTextSurface({
  identity,
  provider,
  workerHost,
  createView,
  loadSurface,
  configureSession,
  signal,
  onInvalidated = () => {},
}) {
  const deadline = AbortSignal.timeout(FRESH_PREWARM_TIMEOUT_MS);
  const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const documentGeneration = randomBytes(16).toString("hex");
  let view = null;
  let contents = null;
  let valid = true;
  let disposed = false;
  let verifying = false;
  const listeners = [];

  function listen(event, handler) {
    contents.on(event, handler);
    listeners.push([event, handler]);
  }

  function releaseGuards() {
    for (const [event, handler] of listeners.splice(0)) {
      contents?.removeListener(event, handler);
    }
  }

  function invalidate(reason, detail) {
    if (!valid || disposed) return;
    valid = false;
    onInvalidated(reason, detail);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    valid = false;
    releaseGuards();
    try {
      if (view) workerHost.detachView(view);
    } finally {
      if (contents && !contents.isDestroyed()) contents.close();
    }
  }

  const isCurrent = generation => valid && !disposed
    && generation === documentGeneration
    && contents && !contents.isDestroyed()
    && matchesFreshTextTarget(
      identity.providerId,
      identity.bootstrapTarget,
      contents.getURL(),
    );

  const guardNavigation = (event, urlOrDetails, _isInPlaceArg, isMainFrameArg) => {
    // Subframes (e.g. Google/AI Studio internal auth/analytics iframes) redirect independently
    // from the main document and must not invalidate the prewarmed top-level surface.
    if (resolveNavigationMainFrame(event, urlOrDetails, isMainFrameArg) === false) return;
    const url = typeof urlOrDetails === "string"
      ? urlOrDetails
      : urlOrDetails?.url ?? event?.url;
    if (!matchesFreshTextTarget(identity.providerId, identity.bootstrapTarget, url)) {
      event.preventDefault();
      invalidate("unexpected-navigation", { target: sanitizeNavigationTarget(url) });
    }
  };

  const guardFullNavigation = (event, detailsOrUrl, isInPlaceArg, isMainFrameArg) => {
    if (!verifying) return;
    const mainFrame = resolveNavigationMainFrame(event, detailsOrUrl, isMainFrameArg);
    const isObj = detailsOrUrl && typeof detailsOrUrl === "object";
    const inPlace = isObj ? detailsOrUrl.isInPlace : isInPlaceArg;
    if (mainFrame !== false && inPlace !== true) invalidate("document-changed");
  };

  const guardInPageNavigation = (event, detailsOrUrl, isMainFrameArg) => {
    if (!verifying) return;
    const mainFrame = resolveNavigationMainFrame(event, detailsOrUrl, isMainFrameArg);
    const isObj = detailsOrUrl && typeof detailsOrUrl === "object";
    const url = isObj ? detailsOrUrl.url : detailsOrUrl;
    if (mainFrame !== false
      && !matchesFreshTextTarget(identity.providerId, identity.bootstrapTarget, url)) {
      invalidate("document-changed");
    }
  };

  let abortHandler;
  const aborted = new Promise((_, reject) => {
    abortHandler = () => reject(lifetime.reason);
    lifetime.addEventListener("abort", abortHandler, { once: true });
    if (lifetime.aborted) abortHandler();
  });

  try {
    await Promise.race([
      (async () => {
        lifetime.throwIfAborted();
        await workerHost.ensureReady();
        lifetime.throwIfAborted();

        view = createView(identity.partition);
        contents = view.webContents;
        contents.setWindowOpenHandler(() => ({ action: "deny" }));
        listen("will-navigate", guardNavigation);
        listen("will-redirect", guardNavigation);
        listen("did-start-navigation", guardFullNavigation);
        listen("did-navigate-in-page", guardInPageNavigation);
        listen("render-process-gone", () => invalidate("renderer-gone"));
        listen("destroyed", () => invalidate("renderer-destroyed"));

        configureSession?.(contents.session);
        if (!workerHost.attachView(view)) {
          throw new Error("Fresh surface could not attach to worker host");
        }
        await loadSurface(contents, identity.bootstrapTarget, FRESH_PREWARM_TIMEOUT_MS, {
          isCommittedUrl: url => matchesFreshTextTarget(
            identity.providerId,
            identity.bootstrapTarget,
            url,
          ),
        });

        lifetime.throwIfAborted();
        verifying = true;
        if (!isCurrent(documentGeneration)) {
          const error = new Error("Fresh surface document changed before verification");
          error.reason = "document_changed";
          throw error;
        }
        const readiness = await verifyFreshTextSurfaceDetailed(provider, contents, identity, {
          signal: lifetime,
          timeoutMs: 3000,
          pollTimeoutMs: 10_000,
          pollIntervalMs: 250,
        });
        if (!readiness.ready) {
          const reason = readiness.reason || "readiness_rejected";
          const error = new Error(`Fresh surface readiness rejected (${reason})`);
          error.reason = reason;
          throw error;
        }
        lifetime.throwIfAborted();
        if (!isCurrent(documentGeneration)) {
          throw new Error("Fresh surface document changed during verification");
        }
      })(),
      aborted,
    ]);

    return {
      view,
      documentGeneration,
      isCurrent,
      releaseGuards,
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  } finally {
    lifetime.removeEventListener("abort", abortHandler);
  }
}

module.exports = {
  createFreshTextSurface,
  FRESH_PREWARM_TIMEOUT_MS,
};
