const { randomBytes } = require("node:crypto");
const { WebContentsView, powerMonitor, powerSaveBlocker } = require("electron");
const { processRunning } = require("../runtime/process-tree.cjs");
const {
  refreshTurnLeasesAfterSuspension,
  shouldBlockSleepForTurns,
  sweepGapIndicatesSuspension,
} = require("../infra/turn-suspension.cjs");
const { M365BrowserProvider } = require("./providers/m365/m365-browser-provider.cjs");
const { TurnTabScheduler, TurnTabWaitTimeoutError } = require("./turn-tab-scheduler.cjs");
const { FreshSurfacePool, DEFAULT_FRESH_POOL_TTL_MS } = require("./fresh-surface-pool.cjs");
const { FreshPrewarmPolicy } = require("./fresh-prewarm-policy.cjs");
const { resolveFreshTextTarget, verifyFreshTextSurface } = require("./fresh-surface-readiness.cjs");
const { createFreshTextSurface } = require("./fresh-surface-prewarm.cjs");

function parseBoundedIntegerEnv(name, min, max, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

const IDLE_BROWSER_URL = "data:text/html;charset=utf-8,%3C!doctype%20html%3E%3Chtml%3E%3Chead%3E%3Cmeta%20charset%3D%22utf-8%22%3E%3Ctitle%3ECodex%20Web%20GPT%3C%2Ftitle%3E%3C%2Fhead%3E%3Cbody%3E%3C%2Fbody%3E%3C%2Fhtml%3E#codex-web-gpt-browser-host";
const PRIMARY_VIEW_BOOTSTRAP_TIMEOUT_MS = 10_000;
const TURN_TAB_INITIAL_LOAD_TIMEOUT_MS = 20_000;
const TURN_TAB_RETRY_LOAD_TIMEOUT_MS = 30_000;
const MAX_BROWSER_TABS = 10;
const MAX_ASSISTANT_RETAINED_TABS = 3;
const ASSISTANT_CONNECTOR_SUFFIX = ":assistant";
const MAX_CANCELLED_TURN_TRACES = 256;
const DEFAULT_SLOT_WAIT_TIMEOUT_MS = 90_000;
const DEFAULT_SAME_KEY_WAIT_TIMEOUT_MS = 150_000;

function isAssistantTab(tab) {
  return typeof tab?.connectorIdentity === "string"
    && tab.connectorIdentity.endsWith(ASSISTANT_CONNECTOR_SUFFIX);
}
const HIDDEN_TURN_VIEWPORT = Object.freeze({ width: 1024, height: 720 });
const TURN_HEARTBEAT_SWEEP_MS = 5_000;
const TURN_HEARTBEAT_TIMEOUT_MS = 60_000;
const TURN_TAB_BOOTSTRAP_TIMEOUT_MS = 120_000;
const RETAINED_TURN_TAB_TTL_MS = 30 * 60 * 1000;
const SECONDARY_RETAINED_TURN_TAB_TTL_MS = 5 * 60 * 1000;
const WARM_TURN_THROTTLE_GRACE_MS = 90_000;
const AI_STUDIO_REOPEN_COOLDOWN_MS = 3_000;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function sleepWithAbort(milliseconds, signal) {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return Promise.resolve();
  signal?.throwIfAborted?.();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, milliseconds);
    timer.unref?.();
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function hasProviderOnHost(host, providerId) {
  const id = providerId || host?.provider || "m365";
  if (host?.providerRegistry?.has?.(id)) return true;
  return id === "m365";
}

function resolveProviderFromHost(host, providerId = host?.provider || "m365") {
  const id = providerId || host?.provider || "m365";
  if (host?.providerRegistry?.has?.(id)) {
    return host.providerRegistry.get(id);
  }
  if (id === "m365") {
    if (!host._fallbackM365Provider) {
      host._fallbackM365Provider = new M365BrowserProvider({ descriptorPath: host?.descriptorPath || null });
    }
    return host._fallbackM365Provider;
  }
  throw new Error(`Unknown browser provider: ${id}`);
}

function resolveTurnTabBootstrapUrl(providerObj, conversationKey, activeProfileId, resolvedInitialUrl) {
  const conversationId = providerObj.conversationId?.(conversationKey, activeProfileId) || null;
  const initialUrlConversationId = resolvedInitialUrl && typeof providerObj.parseConversationId === "function"
    ? providerObj.parseConversationId(resolvedInitialUrl)
    : null;
  const bootstrapUrl = (!initialUrlConversationId && conversationId && typeof providerObj.conversationUrl === "function")
    ? providerObj.conversationUrl(conversationId)
    : (resolvedInitialUrl || providerObj.initialUrl?.(conversationKey, activeProfileId) || providerObj.homeUrl);
  return { bootstrapUrl, conversationId };
}

class BrowserTurnCancelledError extends Error {
  constructor(traceId) {
    super(`Browser turn ${traceId} was cancelled by the user`);
    this.name = "BrowserTurnCancelledError";
    this.code = "turn_cancelled";
  }
}

function loadCommittedBrowserSurface(
  contents,
  url,
  timeoutMs = PRIMARY_VIEW_BOOTSTRAP_TIMEOUT_MS,
  { isCommittedUrl = null } = {},
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Browser idle document timeout must be positive");
  }
  if (!contents || contents.isDestroyed()) {
    return Promise.reject(new Error("Browser closed before idle document bootstrap"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeout);
      contents.off("did-stop-loading", onReady);
      contents.off("did-finish-load", onReady);
      contents.off("did-fail-load", onFailed);
      contents.off("render-process-gone", onRendererGone);
      contents.off("destroyed", onDestroyed);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onReady = () => {
      if (contents.isDestroyed()) {
        finish(new Error("Browser closed during idle document bootstrap"));
        return;
      }
      const currentUrl = contents.getURL();
      const committed = typeof isCommittedUrl === "function"
        ? isCommittedUrl(currentUrl)
        : currentUrl === url;
      if (committed) finish();
    };
    const allowRedirectAbort = typeof isCommittedUrl === "function";
    const onFailed = (_event, errorCode, errorDescription, failedUrl, mainFrame) => {
      if (!mainFrame) return;
      if (allowRedirectAbort && errorCode === -3) return;
      finish(new Error(
        `Browser idle document failed: ${errorDescription} (${errorCode}) at ${failedUrl}`,
      ));
    };
    const onRendererGone = (_event, details) => {
      finish(new Error(`Browser renderer stopped during idle document bootstrap: ${details.reason}`));
    };
    const onDestroyed = () => finish(new Error("Browser closed during idle document bootstrap"));
    const timeout = setTimeout(() => {
      finish(new Error(`Browser idle document did not commit within ${timeoutMs}ms`));
      if (!contents.isDestroyed()) contents.stop();
    }, timeoutMs);
    timeout.unref?.();
    contents.on("did-stop-loading", onReady);
    contents.on("did-finish-load", onReady);
    contents.on("did-fail-load", onFailed);
    contents.on("render-process-gone", onRendererGone);
    contents.on("destroyed", onDestroyed);
    try {
      Promise.resolve(contents.loadURL(url)).then(onReady, error => {
        const isAbort = error && typeof error === "object"
          && (error.code === "ERR_ABORTED" || error.errno === -3 || String(error.message || "").includes("ERR_ABORTED"));
        if (allowRedirectAbort && isAbort) {
          onReady();
          return;
        }
        finish(error instanceof Error ? error : new Error(String(error)));
      });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * Quản lý toàn bộ vòng đời các tab turn song song: cấp phát theo capacity & LRU,
 * bootstrap + retry, heartbeat/lease reaping, power-save blocking và dọn dẹp tài nguyên.
 */
class TurnTabManager {
  constructor(host, {
    standalone = false,
    aiStudioReopenCooldownMs,
    slotWaitTimeoutMs,
    sameKeyWaitTimeoutMs,
    warmThrottleGraceMs,
    retainedTabTtlMs,
    secondaryRetainedTabTtlMs,
    maxAssistantRetainedTabs,
    freshPoolTtlMs,
    prewarmPolicy = null,
    freshPoolEnabled = process.env.CODEX_WEB_GPT_FRESH_POOL !== "0",
  } = {}) {
    this.host = host;
    this.turnTabs = host.turnTabs instanceof Map ? host.turnTabs : new Map();
    this.pendingAllocations = new Map();
    this.destroyed = false;
    this.closedTurnOwners = host.closedTurnOwners instanceof Map ? host.closedTurnOwners : new Map();
    this.userCancelledTurnOwners = host.userCancelledTurnOwners instanceof Map ? host.userCancelledTurnOwners : new Map();
    this.lastClosedAtByProvider = host.lastClosedAtByProvider instanceof Map
      ? host.lastClosedAtByProvider
      : new Map();
    this.scheduler = host.turnTabScheduler instanceof TurnTabScheduler
      ? host.turnTabScheduler
      : new TurnTabScheduler();
    this.freshPoolTtlMs = typeof freshPoolTtlMs === "number"
      ? freshPoolTtlMs
      : typeof host.freshPoolTtlMs === "number"
        ? host.freshPoolTtlMs
        : parseBoundedIntegerEnv(
          "CODEX_WEB_GPT_FRESH_POOL_TTL_MS",
          10_000,
          300_000,
          DEFAULT_FRESH_POOL_TTL_MS,
        );
    this.freshPrewarmPolicy = prewarmPolicy instanceof FreshPrewarmPolicy
      ? prewarmPolicy
      : new FreshPrewarmPolicy({
        readMemorySnapshot: typeof host.readProcessMetrics === "function"
          ? host.readProcessMetrics
          : null,
      });
    this.freshSurfacePool = new FreshSurfacePool({
      enabled: !standalone && freshPoolEnabled === true,
      ttlMs: this.freshPoolTtlMs,
      dispose: surface => {
        if (typeof surface.dispose === "function") {
          surface.dispose();
          return;
        }
        this.host.backgroundWorkerHost?.detachView?.(surface.view);
        const contents = surface.view?.webContents;
        if (contents && !contents.isDestroyed()) {
          contents.close();
        }
      },
      onReleased: (identity, reason) => {
        if (!this.destroyed) {
          if (reason === "expired") {
            this.recordPerformanceTab("fresh_expired", {
              provider: identity.providerId,
              profileId: identity.profileId,
            });
          }
          this._notifyTabReleased({
            provider: identity.providerId,
            profileId: identity.profileId,
          });
        }
      },
    });
    this.aiStudioReopenCooldownMs = typeof aiStudioReopenCooldownMs === "number"
      ? aiStudioReopenCooldownMs
      : typeof host.aiStudioReopenCooldownMs === "number"
        ? host.aiStudioReopenCooldownMs
        : AI_STUDIO_REOPEN_COOLDOWN_MS;
    this.slotWaitTimeoutMs = typeof slotWaitTimeoutMs === "number"
      ? slotWaitTimeoutMs
      : typeof host.slotWaitTimeoutMs === "number"
        ? host.slotWaitTimeoutMs
        : (standalone ? 0 : DEFAULT_SLOT_WAIT_TIMEOUT_MS);
    this.sameKeyWaitTimeoutMs = typeof sameKeyWaitTimeoutMs === "number"
      ? sameKeyWaitTimeoutMs
      : typeof host.sameKeyWaitTimeoutMs === "number"
        ? host.sameKeyWaitTimeoutMs
        : (typeof slotWaitTimeoutMs === "number"
          ? slotWaitTimeoutMs
          : typeof host.slotWaitTimeoutMs === "number"
            ? host.slotWaitTimeoutMs
            : (standalone ? 0 : DEFAULT_SAME_KEY_WAIT_TIMEOUT_MS));
    this.warmThrottleGraceMs = typeof warmThrottleGraceMs === "number"
      ? warmThrottleGraceMs
      : typeof host.warmThrottleGraceMs === "number"
        ? host.warmThrottleGraceMs
        : parseBoundedIntegerEnv(
          "CODEX_WEB_GPT_WARM_GRACE_MS",
          0,
          300_000,
          WARM_TURN_THROTTLE_GRACE_MS,
        );
    this.retainedTabTtlMs = typeof retainedTabTtlMs === "number"
      ? retainedTabTtlMs
      : typeof host.retainedTabTtlMs === "number"
        ? host.retainedTabTtlMs
        : parseBoundedIntegerEnv(
          "CODEX_WEB_GPT_RETAINED_TTL_MS",
          60_000,
          3_600_000,
          RETAINED_TURN_TAB_TTL_MS,
        );
    this.secondaryRetainedTabTtlMs = typeof secondaryRetainedTabTtlMs === "number"
      ? secondaryRetainedTabTtlMs
      : typeof host.secondaryRetainedTabTtlMs === "number"
        ? host.secondaryRetainedTabTtlMs
        : parseBoundedIntegerEnv(
          "CODEX_WEB_GPT_SECONDARY_RETAINED_TTL_MS",
          10_000,
          3_600_000,
          SECONDARY_RETAINED_TURN_TAB_TTL_MS,
        );
    this.maxAssistantRetainedTabs = typeof maxAssistantRetainedTabs === "number"
      ? maxAssistantRetainedTabs
      : typeof host.maxAssistantRetainedTabs === "number"
        ? host.maxAssistantRetainedTabs
        : parseBoundedIntegerEnv(
          "CODEX_WEB_GPT_ASSISTANT_RETAINED_LIMIT",
          1,
          10,
          MAX_ASSISTANT_RETAINED_TABS,
        );
    this.turnLeaseSweep = null;
    this.resumeListener = null;

    if (!standalone) {
      if (host.lastTurnSweepAt === undefined) host.lastTurnSweepAt = Date.now();
      if (host.powerSaveBlockerId === undefined) host.powerSaveBlockerId = null;
      this.turnLeaseSweep = setInterval(() => {
        void this.reapExpiredTurnTabs();
      }, TURN_HEARTBEAT_SWEEP_MS);
      this.turnLeaseSweep.unref?.();
      this.resumeListener = () => this.refreshTurnLeases("system_resume");
      if (powerMonitor && typeof powerMonitor.on === "function") {
        powerMonitor.on("resume", this.resumeListener);
      } else {
        this.resumeListener = null;
      }
    }
  }

  resolveProvider(providerId) {
    return resolveProviderFromHost(this.host, providerId);
  }

  hasProvider(providerId) {
    return hasProviderOnHost(this.host, providerId);
  }

  get activeTraceId() {
    return [...this.turnTabs.values()].find((tab) => tab.status === "running")?.traceId || null;
  }

  tabSnapshot(tab) {
    return {
      id: tab.id,
      traceId: tab.traceId,
      title: tab.label,
      status: tab.status,
      loading: tab.loading === true,
      active: this.host.selectedTabId === tab.id,
      closable: true,
      ...(tab.profileId ? { profileId: tab.profileId } : {}),
    };
  }

  selectedTurnTab() {
    return this.turnTabs.get(this.host.selectedTabId) || null;
  }

  evictOldestRetainedTurnTab() {
    const retained = [...this.turnTabs.values()]
      .filter(tab => tab.status === "ready")
      .sort((left, right) => {
        const leftIsAssistant = isAssistantTab(left);
        const rightIsAssistant = isAssistantTab(right);
        if (leftIsAssistant !== rightIsAssistant) return leftIsAssistant ? -1 : 1;
        const leftHasId = Boolean(left.conversationId);
        const rightHasId = Boolean(right.conversationId);
        if (leftHasId !== rightHasId) return leftHasId ? -1 : 1;
        return (left.lastHeartbeatAt ?? 0) - (right.lastHeartbeatAt ?? 0);
      })[0];
    if (!retained) return false;
    (this.host.removeTurnTab || this.removeTurnTab).call(this.host, retained, false);
    return true;
  }

  trimAssistantRetainedTabs(keepTabId = null) {
    const retainedAssistant = [...this.turnTabs.values()]
      .filter(tab => tab.status === "ready" && isAssistantTab(tab) && tab.id !== keepTabId)
      .sort((left, right) => (left.lastHeartbeatAt ?? 0) - (right.lastHeartbeatAt ?? 0));
    const currentTotal = retainedAssistant.length + (keepTabId ? 1 : 0);
    let overflow = currentTotal - this.maxAssistantRetainedTabs;
    while (overflow > 0 && retainedAssistant.length > 0) {
      const oldest = retainedAssistant.shift();
      (this.host.removeTurnTab || this.removeTurnTab).call(this.host, oldest, false);
      overflow -= 1;
    }
  }

  evictOldestReclaimableTurnTab() {
    const deadTurn = [...this.turnTabs.values()]
      .filter(tab => tab.status === "error" || tab.status === "aborted")
      .sort((left, right) => (left.lastHeartbeatAt ?? 0) - (right.lastHeartbeatAt ?? 0))[0];
    if (deadTurn) {
      (this.host.removeTurnTab || this.removeTurnTab).call(this.host, deadTurn, false);
      return true;
    }
    const orphanTurn = [...this.turnTabs.values()]
      .filter(tab => tab.status === "running" && tab.helperPid && !processRunning(tab.helperPid))
      .sort((left, right) => (left.lastHeartbeatAt ?? 0) - (right.lastHeartbeatAt ?? 0))[0];
    if (orphanTurn) {
      (this.host.removeTurnTab || this.removeTurnTab).call(this.host, orphanTurn, false);
      return true;
    }
    return this.host.evictOldestRetainedTurnTab
      ? this.host.evictOldestRetainedTurnTab()
      : this.evictOldestRetainedTurnTab();
  }

  resolveTargetProfileId(providerObj, requestedProfileId = null) {
    const activeProfileId = typeof providerObj.getActiveProfileId === "function"
      ? providerObj.getActiveProfileId()
      : "default";
    if (requestedProfileId === null || requestedProfileId === undefined || requestedProfileId === "") {
      return activeProfileId || "default";
    }
    const normalized = typeof requestedProfileId === "string"
      ? requestedProfileId.trim().toLowerCase()
      : "";
    if (!normalized) {
      throw new Error("profileId is invalid");
    }
    if (!providerObj.isProfileSupported?.()) {
      if (normalized !== "default") {
        throw new Error(`${providerObj.displayName} does not support multiple profiles`);
      }
      return "default";
    }
    const exists = providerObj.getProfiles?.().some((item) => item.id === normalized);
    if (!exists) {
      throw new Error(`Unknown profile '${normalized}' for ${providerObj.displayName}`);
    }
    return normalized;
  }

  async _waitAiStudioReopenCooldown(providerId, traceId, signal) {
    if (providerId !== "ai-studio" || !(this.aiStudioReopenCooldownMs > 0)) return;
    const lastClosedAt = this.lastClosedAtByProvider?.get("ai-studio") || 0;
    const elapsed = Date.now() - lastClosedAt;
    if (lastClosedAt > 0 && elapsed < this.aiStudioReopenCooldownMs) {
      const remainingMs = this.aiStudioReopenCooldownMs - elapsed;
      this.host.logger?.info?.("browser.ai_studio_reopen_cooldown", { traceId, remainingMs });
      await sleepWithAbort(remainingMs, signal);
    }
  }

  recordPerformanceTab(event, tab, timings = undefined, warm = tab?.warmGraceActive === true) {
    try {
      this.host.performanceStore?.recordTab({
        event,
        timestamp: Date.now(),
        tabId: tab?.id,
        traceId: tab?.traceId,
        providerId: tab?.provider,
        profileId: tab?.profileId,
        ...(tab?.id ? { warm } : {}),
        timings,
      });
    } catch {
      // Metrics must not affect browser lifecycle.
    }
  }

  async createTurnTab(traceId, helperPid, conversationKey, connectorIdentity, signal, providerId = this.host?.provider || "m365", initialUrl = null, profileId = null) {
    signal?.throwIfAborted();
    await this._waitAiStudioReopenCooldown(providerId, traceId, signal);
    const evictReclaimable = this.host.evictOldestReclaimableTurnTab || (() => this.evictOldestReclaimableTurnTab());
    if (this.turnTabs.size >= MAX_BROWSER_TABS && !evictReclaimable.call(this.host)) {
      const providerLabel = this.hasProvider(providerId)
        ? this.resolveProvider(providerId).displayName
        : "Browser";
      throw new Error(
        `${providerLabel} already has ${MAX_BROWSER_TABS} browser tabs; close one before starting another turn to avoid excessive parallel traffic on the account`,
      );
    }
    const providerObj = this.resolveProvider(providerId);
    const id = randomBytes(12).toString("base64url");
    const surfaceId = randomBytes(24).toString("base64url");
    const resolvedInitialUrl = typeof initialUrl === "string" && initialUrl.trim() && providerObj.isAllowedNavigation(initialUrl)
      ? initialUrl.trim()
      : null;
    const activeProfileId = this.resolveTargetProfileId(providerObj, profileId);
    const targetPartition = typeof providerObj.partitionForProfile === "function"
      ? providerObj.partitionForProfile(activeProfileId)
      : providerObj.partition;
    const { bootstrapUrl, conversationId } = resolveTurnTabBootstrapUrl(
      providerObj,
      conversationKey,
      activeProfileId,
      resolvedInitialUrl,
    );
    if (this.host.backgroundWorkerHost && typeof this.host.backgroundWorkerHost.ensureReady === "function") {
      await this.host.backgroundWorkerHost.ensureReady();
    }
    signal?.throwIfAborted();
    if (this.destroyed) throw new Error("Browser host destroyed");
    if (this.userCancelledTurnOwners.has(traceId)) {
      throw new BrowserTurnCancelledError(traceId);
    }
    if (this.host.manualOperation) {
      throw new Error(`Browser is busy with ${this.host.manualOperation}`);
    }
    this.resolveTargetProfileId(providerObj, activeProfileId);
    const pending = this.pendingAllocations.get(traceId);
    const freshClaim = pending?.freshClaim;
    const freshIdentity = freshClaim
      ? this.resolveFreshIdentity(providerObj, activeProfileId, conversationKey, resolvedInitialUrl)
      : null;
    let useFreshSurface = Boolean(
      freshClaim && freshIdentity
      && freshIdentity.partition === targetPartition
      && freshIdentity.bootstrapTarget === freshClaim.identity.bootstrapTarget
      && freshClaim.identity.profileId === activeProfileId
      && freshClaim.surface.isCurrent(freshClaim.documentGeneration)
    );
    if (useFreshSurface) {
      useFreshSurface = await verifyFreshTextSurface(
        providerObj, freshClaim.surface.view.webContents, freshIdentity,
        { signal },
      );
      signal?.throwIfAborted();
      if (this.destroyed) throw new Error("Browser host destroyed");
      if (this.userCancelledTurnOwners.has(traceId)) {
        throw new BrowserTurnCancelledError(traceId);
      }
      if (this.host.manualOperation) {
        throw new Error(`Browser is busy with ${this.host.manualOperation}`);
      }
      useFreshSurface = useFreshSurface
        && freshClaim.surface.isCurrent(freshClaim.documentGeneration)
        && Boolean(this.resolveFreshIdentity(
          providerObj, activeProfileId, conversationKey, resolvedInitialUrl,
        ));
    }
    if (freshClaim && !useFreshSurface) freshClaim.surface.dispose();
    // Allocate the ordinal immediately before creating the surface.
    const ordinal = Array.from({ length: MAX_BROWSER_TABS }, (_unused, index) => index + 1)
      .find(candidate => ![...this.turnTabs.values()].some(tab => tab.ordinal === candidate));
    if (!ordinal) throw new Error("Browser tab allocation is inconsistent");
    const view = useFreshSurface ? freshClaim.surface.view : new WebContentsView({
      webPreferences: {
        partition: targetPartition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
        backgroundThrottling: false,
      },
    });
    const labelPrefix = providerObj.id.toUpperCase();
    const isBotTab = isAssistantTab({ connectorIdentity });
    const tab = {
      id,
      surfaceId,
      traceId,
      conversationKey,
      connectorIdentity,
      connectorBound: false,
      provider: providerObj.id,
      profileId: activeProfileId,
      conversationId,
      helperPid,
      view,
      status: "running",
      ordinal,
      label: isBotTab ? `[BOT] ${labelPrefix} ${ordinal}` : `${labelPrefix} ${ordinal}`,
      pageTitle: providerObj.getFallbackTitle(),
      url: bootstrapUrl,
      loading: !useFreshSurface,
      message: `${providerObj.displayName} is working`,
      initializingSurface: true,
      acquisitionKind: useFreshSurface ? "fresh_pool" : "cold",
      bootstrapReady: useFreshSurface,
      rendererReady: useFreshSurface,
      attachedToMainWindow: false,
      warmGraceActive: false,
      warmThrottleTimer: null,
      deviceEmulationViewport: null,
      deviceEmulationDirty: true,
      bootstrapDeadlineAt: Date.now() + TURN_TAB_BOOTSTRAP_TIMEOUT_MS,
      lastHeartbeatAt: Date.now(),
    };
    this.turnTabs.set(id, tab);
    this.recordPerformanceTab("created", tab);
    this.syncPowerSaveBlocker();
    if (!this.host.backgroundWorkerHost) {
      this.host.window.contentView.addChildView(view);
      tab.attachedToMainWindow = true;
    }
    this.host.presentTurnView(tab, false);
    view.webContents.setZoomFactor(this.host.state.zoomFactor);
    this.host.bindShellZoomShortcuts(view.webContents);
    if (view?.webContents?.session) {
      providerObj.onPrimarySessionCreated?.(view.webContents.session, this.host);
    }
    providerObj.bindTurnContents(this.host, tab);
    if (useFreshSurface) freshClaim.surface.releaseGuards();
    await (this.host.initializeTurnTab || this.initializeTurnTab).call(this.host, tab, signal);
    return tab;
  }

  async initializeTurnTab(tab, signal) {
    const initializationStartedAt = performance.now();
    const providerObj = this.resolveProvider(tab.provider);
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      signal?.throwIfAborted();
      await Promise.race([(async () => {
        const contents = tab.view.webContents;
        const targetUrl = tab.url || IDLE_BROWSER_URL;
        const urlMatcher = targetUrl.startsWith("https://")
          ? (current) => current === targetUrl || providerObj.isAllowedNavigation(current)
          : null;
        if (tab.acquisitionKind !== "fresh_pool") {
        try {
          await loadCommittedBrowserSurface(
            contents,
            targetUrl,
            TURN_TAB_INITIAL_LOAD_TIMEOUT_MS,
            { isCommittedUrl: urlMatcher },
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const retryable = message.includes("Browser idle document did not commit within")
            || (Boolean(urlMatcher) && (message.includes("ERR_ABORTED") || message.includes("(-3)")));
          if (!retryable || contents.isDestroyed()) throw error;
          this.recordPerformanceTab("initialization_retry", tab);
          this.host.logger.warn("browser.tab_initialization_retry", {
            tabId: tab.id,
            traceId: tab.traceId,
            provider: tab.provider,
            message,
          });
          await sleep(500);
          signal?.throwIfAborted();
          const currentUrl = typeof contents.getURL === "function" ? contents.getURL() : "";
          if (!urlMatcher || !urlMatcher(currentUrl)) {
            await loadCommittedBrowserSurface(
              contents,
              targetUrl,
              TURN_TAB_RETRY_LOAD_TIMEOUT_MS,
              { isCommittedUrl: urlMatcher },
            );
          }
        }
        }
        signal?.throwIfAborted();
        await providerObj.markOwnedSurface(tab);
      })(), aborted]);
      signal?.throwIfAborted();
      tab.initializingSurface = false;
      tab.performancePageLoadMs = performance.now() - initializationStartedAt;
    } catch (error) {
      this.recordPerformanceTab("initialization_failed", tab, {
        pageLoadMs: performance.now() - initializationStartedAt,
      });
      const message = error instanceof Error ? error.message : String(error);
      this.host.logger.error("browser.tab_initialization_failed", {
        tabId: tab.id,
        traceId: tab.traceId,
        message,
      });
      if (this.turnTabs.get(tab.id) === tab) {
        (this.host.removeTurnTab || this.removeTurnTab).call(this.host, tab, true);
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  heartbeatTurn(traceId, helperPid, refreshViewport = false) {
    if (typeof refreshViewport !== "boolean") throw new Error("refreshViewport is invalid");
    const tab = [...this.turnTabs.values()].find(candidate => candidate.traceId === traceId);
    if (!tab) {
      const closedOwner = this.closedTurnOwners.get(traceId);
      if (closedOwner === helperPid) throw new Error(`Browser turn ${traceId} was already released`);
      throw new Error(`Browser turn ownership mismatch: no browser tab owns ${traceId}`);
    }
    if (tab.helperPid !== helperPid) {
      throw new Error(`Browser helper ownership mismatch: expected ${tab.helperPid}, received ${helperPid}`);
    }
    if (tab.status !== "running") throw new Error(`Browser turn ${traceId} is no longer running`);
    tab.lastHeartbeatAt = Date.now();
    if (refreshViewport && !this.host.backgroundWorkerHost) {
      tab.deviceEmulationDirty = true;
      this.host.syncViewVisibility();
    }
    return this.host.snapshot();
  }

  refreshTurnLeases(reason, now = Date.now()) {
    const refreshed = refreshTurnLeasesAfterSuspension(
      [...this.turnTabs.values()],
      now,
      TURN_TAB_BOOTSTRAP_TIMEOUT_MS,
    );
    if (refreshed.length > 0) {
      this.host.logger.warn("browser.turn_leases_refreshed_after_suspension", { reason, traceIds: refreshed });
    }
  }

  syncPowerSaveBlocker() {
    if (!powerSaveBlocker || typeof powerSaveBlocker.start !== "function") return;
    const wanted = shouldBlockSleepForTurns([...this.turnTabs.values()]);
    const currentId = this.host.powerSaveBlockerId ?? null;
    const active = currentId !== null && powerSaveBlocker.isStarted(currentId);
    if (wanted && !active) {
      this.host.powerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension");
      this.host.logger.info("browser.sleep_blocked_for_turns", { blockerId: this.host.powerSaveBlockerId });
    } else if (!wanted && active) {
      powerSaveBlocker.stop(currentId);
      this.host.logger.info("browser.sleep_block_released", { blockerId: currentId });
      this.host.powerSaveBlockerId = null;
    }
  }

  reapExpiredTurnTabs(now = Date.now()) {
    this.freshSurfacePool.reapExpired(now);
    if (this.freshSurfacePool.count() > 0 && this.freshPrewarmPolicy.isUnderMemoryPressure()) {
      this.freshSurfacePool.invalidate(() => true, "memory-pressure");
      this.host.logger?.warn?.("browser.fresh_pool_reaped_memory_pressure");
    }
    const cancellations = [];
    const lastSweepAt = this.host.lastTurnSweepAt;
    this.host.lastTurnSweepAt = now;
    if (sweepGapIndicatesSuspension(lastSweepAt, now, TURN_HEARTBEAT_SWEEP_MS)) {
      (this.host.refreshTurnLeases || this.refreshTurnLeases).call(this.host, "sweep_gap", now);
      return;
    }
    const defaultProvider = this.host?.provider || "m365";
    // Each provider keeps only its most recently active ready tab for the full TTL (30m),
    // while older ready tabs for that provider (across all profiles) expire in 5m to save RAM.
    const newestReadyTabByProvider = new Map();
    for (const candidate of this.turnTabs.values()) {
      if (candidate.status !== "ready") continue;
      const providerKey = candidate.provider || defaultProvider;
      const hb = candidate.lastHeartbeatAt ?? 0;
      const existing = newestReadyTabByProvider.get(providerKey);
      if (!existing || hb >= existing.hb) {
        newestReadyTabByProvider.set(providerKey, { id: candidate.id, hb });
      }
    }
    const secondaryTtlMs = Math.min(this.secondaryRetainedTabTtlMs, this.retainedTabTtlMs);
    for (const tab of [...this.turnTabs.values()]) {
      if (tab.status === "ready") {
        const providerKey = tab.provider || defaultProvider;
        const isNewestForProvider = newestReadyTabByProvider.get(providerKey)?.id === tab.id;
        const effectiveTtlMs = isNewestForProvider ? this.retainedTabTtlMs : secondaryTtlMs;
        if (now - (tab.lastHeartbeatAt ?? 0) < effectiveTtlMs) continue;
        (this.host.removeTurnTab || this.removeTurnTab).call(this.host, tab, false);
        continue;
      }
      if (tab.status !== "running") continue;
      const bootstrapExpired = tab.bootstrapReady !== true
        && now >= (tab.bootstrapDeadlineAt ?? Number.POSITIVE_INFINITY);
      const heartbeatExpired = tab.bootstrapReady === true
        && now - (tab.lastHeartbeatAt ?? 0) >= TURN_HEARTBEAT_TIMEOUT_MS;
      if (!bootstrapExpired && !heartbeatExpired) continue;
      if (tab.expiryCancellation) {
        cancellations.push(tab.expiryCancellation);
        continue;
      }
      const evidence = bootstrapExpired ? "browser_surface_bootstrap_timeout" : "helper_heartbeat_expired";
      const expiredOwner = {
        tabId: tab.id,
        traceId: tab.traceId,
        helperPid: tab.helperPid,
        evidence,
      };
      this.host.logger.warn("browser.orphan_turn_expired", expiredOwner);
      if (!this.host.cancelTurn) {
        (this.host.removeTurnTab || this.removeTurnTab).call(this.host, tab, true);
        this.host.logger.warn("browser.orphan_turn_reaped", expiredOwner);
        continue;
      }
      const { traceId, helperPid } = tab;
      tab.expiryCancellation = Promise.resolve().then(async () => {
        try {
          await this.host.cancelTurn(traceId, evidence);
          if (this.turnTabs.get(tab.id) === tab && tab.traceId === traceId
            && tab.helperPid === helperPid && tab.status === "running") {
            (this.host.removeTurnTab || this.removeTurnTab).call(this.host, tab, true);
          }
          this.host.logger.warn("browser.orphan_turn_reaped", expiredOwner);
        } catch (error) {
          this.host.logger.warn("browser.orphan_turn_cancel_failed", {
            tabId: tab.id, traceId, evidence, errorType: error?.name || "Error",
          });
        } finally {
          delete tab.expiryCancellation;
        }
      });
      cancellations.push(tab.expiryCancellation);
    }
    return Promise.all(cancellations);
  }

  clearWarmThrottleTimer(tab) {
    if (!tab) return;
    if (tab.warmThrottleTimer) {
      clearTimeout(tab.warmThrottleTimer);
      tab.warmThrottleTimer = null;
    }
    tab.warmGraceActive = false;
  }

  scheduleWarmThrottle(tab) {
    this.clearWarmThrottleTimer(tab);
    const contents = tab?.view?.webContents;
    const applyIdleThrottle = () => {
      tab.warmThrottleTimer = null;
      tab.warmGraceActive = false;
      if (this.turnTabs.get(tab.id) !== tab || tab.status !== "ready") return;
      if (contents && !contents.isDestroyed?.()) {
        contents.setBackgroundThrottling?.(true);
      }
      this.recordPerformanceTab("throttled", tab);
      this.host.syncViewVisibility?.();
    };
    if (!Number.isFinite(this.warmThrottleGraceMs) || this.warmThrottleGraceMs <= 0) {
      applyIdleThrottle();
      return;
    }
    tab.warmGraceActive = true;
    if (contents && !contents.isDestroyed?.()) {
      contents.setBackgroundThrottling?.(false);
    }
    const timer = setTimeout(applyIdleThrottle, this.warmThrottleGraceMs);
    timer.unref?.();
    tab.warmThrottleTimer = timer;
  }

  presentTurnView(tab, visible) {
    const workerHost = this.host.backgroundWorkerHost;
    if (workerHost) {
      if (visible) {
        workerHost.detachView?.(tab.view);
        if (!tab.attachedToMainWindow) {
          this.host.window?.contentView?.addChildView?.(tab.view);
          tab.attachedToMainWindow = true;
        }
        tab.view.setBounds(this.host.bounds);
        if (tab.rendererReady && tab.deviceEmulationViewport) {
          tab.view.webContents?.disableDeviceEmulation?.();
          tab.deviceEmulationViewport = null;
        }
        if (tab.rendererReady) tab.deviceEmulationDirty = false;
        tab.view.setVisible(true);
      } else {
        if (tab.attachedToMainWindow) {
          try {
            this.host.window?.contentView?.removeChildView?.(tab.view);
          } catch {}
          tab.attachedToMainWindow = false;
        }
        const keepPainted = tab.status === "running" || tab.warmGraceActive === true;
        workerHost.attachView(tab.view, { visible: keepPainted });
      }
      return;
    }

    if (visible) {
      tab.view.setBounds(this.host.bounds);
      if (tab.rendererReady && tab.deviceEmulationViewport) {
        tab.view.webContents.disableDeviceEmulation();
        tab.deviceEmulationViewport = null;
      }
      if (tab.rendererReady) tab.deviceEmulationDirty = false;
    } else if (tab.status === "running") {
      const bounds = this.host.hiddenTurnBounds();
      if (tab.rendererReady
        && (tab.deviceEmulationDirty
          || tab.deviceEmulationViewport?.width !== bounds.width
          || tab.deviceEmulationViewport?.height !== bounds.height)) {
        this.host.enableHiddenTurnViewport(tab.view.webContents, bounds);
        tab.deviceEmulationViewport = { width: bounds.width, height: bounds.height };
        tab.deviceEmulationDirty = false;
      }
      tab.view.setBounds(bounds);
    } else {
      const tabProvider = tab.provider || this.host?.provider || "m365";
      if (tab.rendererReady && tab.deviceEmulationViewport && tabProvider !== "ai-studio") {
        tab.view.webContents?.disableDeviceEmulation?.();
        tab.deviceEmulationViewport = null;
        tab.deviceEmulationDirty = true;
      }
      tab.view.setBounds(this.host.hiddenTurnBounds());
    }
    tab.view.setVisible(visible || tab.status === "running");
  }

  removeTurnTab(tab, abortRunning) {
    if (!this.turnTabs.has(tab.id)) return;
    this.recordPerformanceTab("removed", tab);
    this.turnTabs.delete(tab.id);
    this.clearWarmThrottleTimer(tab);
    const closedDueToFailure = abortRunning === true
      || tab.status === "error"
      || tab.status === "aborted";
    if (closedDueToFailure && (tab.provider || this.host?.provider) === "ai-studio") {
      this.lastClosedAtByProvider?.set?.("ai-studio", Date.now());
    }
    this.syncPowerSaveBlocker();
    if (abortRunning && tab.status === "running") {
      this.closedTurnOwners.set(tab.traceId, tab.helperPid);
      tab.status = "aborted";
    }
    const contents = tab.view?.webContents;
    if (contents && this.host.shellZoomShortcutBindings) {
      const binding = this.host.shellZoomShortcutBindings.get(contents);
      if (binding && !contents.isDestroyed?.()) {
        contents.off?.("before-input-event", binding);
      }
      this.host.shellZoomShortcutBindings.delete(contents);
    }
    this.host.backgroundWorkerHost?.detachView?.(tab.view);
    try { this.host.window?.contentView?.removeChildView?.(tab.view); } catch {}
    tab.attachedToMainWindow = false;
    if (contents && !contents.isDestroyed()) {
      if (tab.deviceEmulationViewport) {
        contents.disableDeviceEmulation?.();
        tab.deviceEmulationViewport = null;
      }
      contents.removeAllListeners?.();
      contents.close();
    }
    if (this.host.selectedTabId === tab.id) {
      this.host.selectedTabId = [...this.turnTabs.keys()].at(-1) || "home";
      const homeContents = this.host.view?.webContents;
      if (this.host.selectedTabId === "home"
        && !this.host.activeTraceId
        && homeContents
        && typeof homeContents.getURL === "function"
        && homeContents.getURL() === IDLE_BROWSER_URL) {
        this.host.hide?.();
      }
    }
    this.host.syncViewVisibility();
    this.host.publishState?.(this.host.snapshot());
    this.host.writeDescriptor();
    this._notifyTabReleased(tab);
  }

  _readTargetId(tab) {
    const contents = tab?.view?.webContents;
    if (!contents || contents.isDestroyed?.() || typeof contents.getOrCreateDevToolsTargetId !== "function") {
      return undefined;
    }
    try {
      const targetId = contents.getOrCreateDevToolsTargetId();
      return typeof targetId === "string" && targetId.trim() ? targetId : undefined;
    } catch {
      return undefined;
    }
  }

  _shouldSelectTabOnBegin(tab, reveal) {
    if (reveal === true) return true;
    const hasSelectedTurnTab = this.host.selectedTabId !== "home"
      && this.turnTabs.has(this.host.selectedTabId);
    if (hasSelectedTurnTab) {
      return false;
    }
    if (this.host.homeSurfaceOpen === true || this.host.visible === true) {
      return false;
    }
    return true;
  }

  _hasReclaimableTab(providerId = null) {
    for (const tab of this.turnTabs.values()) {
      if (providerId && (tab.provider || this.host?.provider || "m365") !== providerId) {
        continue;
      }
      if (tab.status === "ready") return true;
      if (!providerId && (tab.status === "error" || tab.status === "aborted")) return true;
      if (!providerId && tab.status === "running" && tab.helperPid && !processRunning(tab.helperPid)) {
        return true;
      }
    }
    return false;
  }

  pendingAllocationCount(providerId = null) {
    let count = 0;
    for (const reservation of this.pendingAllocations.values()) {
      if (providerId && reservation.provider !== providerId) continue;
      const materialized = [...this.turnTabs.values()].some(tab =>
        tab.traceId === reservation.traceId && tab.helperPid === reservation.helperPid,
      );
      if (!materialized) count += 1;
    }
    return count;
  }

  hasPendingAllocation(providerId = null) {
    return [...this.pendingAllocations.values()].some(reservation =>
      !providerId || reservation.provider === providerId,
    );
  }

  occupiedSurfaceCount(providerId = null) {
    const materialized = providerId
      ? [...this.turnTabs.values()].filter(tab =>
        (tab.provider || this.host?.provider || "m365") === providerId,
      ).length
      : this.turnTabs.size;
    return materialized + this.pendingAllocationCount(providerId)
      + this.freshSurfacePool.count(providerId);
  }

  reserveFreshSurface(identity) {
    if (!this.freshSurfacePool.enabled || this.destroyed
      || this.host.manualOperation || this.host.loginOperation
      || this.host.externalChromeLogin?.getState?.()?.active
      || this.scheduler.pendingCount() > 0
      || !identity || !this.hasProvider(identity.providerId)) return null;
    const providerObj = this.resolveProvider(identity.providerId);
    if (this.occupiedSurfaceCount() >= MAX_BROWSER_TABS
      || this.occupiedSurfaceCount(providerObj.id) >= providerObj.maxSurfaces) return null;
    return this.freshSurfacePool.reserve(identity);
  }

  resolveFreshIdentity(providerObj, profileId, conversationKey, initialUrl) {
    if (!this.freshSurfacePool.enabled || this.destroyed
      || this.host.manualOperation || this.host.loginOperation
      || this.host.externalChromeLogin?.getState?.()?.active
      || !this.host.backgroundWorkerHost) return null;
    const resolvedProfileId = this.resolveTargetProfileId(providerObj, profileId);
    const profile = providerObj.getProfiles?.().find(item => item.id === resolvedProfileId);
    const authenticated = profile
      ? profile.authenticated === true
      : !providerObj.isProfileSupported?.()
        && this.host.authenticatedByProvider?.[providerObj.id] === true;
    if (!authenticated) return null;
    const { bootstrapUrl, conversationId } = resolveTurnTabBootstrapUrl(
      providerObj, conversationKey, resolvedProfileId, initialUrl,
    );
    if (conversationId) return null;
    const bootstrapTarget = resolveFreshTextTarget(providerObj.id, bootstrapUrl);
    if (!bootstrapTarget) return null;
    const partition = providerObj.partitionForProfile?.(resolvedProfileId) || providerObj.partition;
    if (typeof partition !== "string" || !partition.trim()) return null;
    return {
      providerId: providerObj.id,
      profileId: resolvedProfileId,
      partition,
      surfaceKind: "text-chat",
      bootstrapTarget,
    };
  }

  async prewarmFreshSurface(identity) {
    if (!identity || !this.freshSurfacePool.enabled || this.destroyed) return false;
    const policyCheck = this.freshPrewarmPolicy.canPrewarm(identity.providerId, identity.profileId);
    if (!policyCheck.allowed) {
      this.host.logger?.info?.("browser.fresh_prewarm_skipped", {
        providerId: identity.providerId,
        profileId: identity.profileId,
        reason: policyCheck.reason,
        ...(policyCheck.retryAfterMs !== undefined ? { retryAfterMs: policyCheck.retryAfterMs } : {}),
      });
      this.recordPerformanceTab("fresh_prewarm_skipped", {
        provider: identity.providerId,
        profileId: identity.profileId,
      });
      return false;
    }
    const reservation = this.reserveFreshSurface(identity);
    if (!reservation) return false;
    const { token, signal } = reservation;
    const startedAt = performance.now();
    let surface;
    try {
      const providerObj = this.resolveProvider(identity.providerId);
      await this._waitAiStudioReopenCooldown(identity.providerId, undefined, signal);
      const current = this.resolveFreshIdentity(
        providerObj, identity.profileId, undefined, identity.bootstrapTarget,
      );
      if (!current || current.partition !== identity.partition
        || current.bootstrapTarget !== identity.bootstrapTarget) return false;
      surface = await createFreshTextSurface({
        identity,
        provider: providerObj,
        workerHost: this.host.backgroundWorkerHost,
        signal,
        createView: partition => new WebContentsView({
          webPreferences: {
            partition,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: true,
            backgroundThrottling: false,
          },
        }),
        configureSession: session => {
          providerObj.onPrimarySessionCreated?.(session, this.host);
        },
        loadSurface: loadCommittedBrowserSurface,
        onInvalidated: (reason, detail) => {
          this.host.logger?.info?.("browser.fresh_prewarm_invalidated", {
            providerId: identity.providerId,
            profileId: identity.profileId,
            reason,
            ...(detail?.target ? { target: detail.target } : {}),
          });
          this.freshSurfacePool.discard(token, reason);
        },
      });
      const published = this.freshSurfacePool.publish(token, surface, {
        verified: surface.isCurrent(surface.documentGeneration),
        identity,
        documentGeneration: surface.documentGeneration,
      });
      if (published) {
        const freshPrewarmMs = performance.now() - startedAt;
        this.freshPrewarmPolicy.recordSuccess(identity.providerId, identity.profileId);
        this.recordPerformanceTab("fresh_prewarm_ready", {
          provider: identity.providerId,
          profileId: identity.profileId,
        }, { freshPrewarmMs });
        this.host.logger?.info?.("browser.fresh_prewarm_ready", {
          providerId: identity.providerId,
          profileId: identity.profileId,
          freshPrewarmMs: Math.round(freshPrewarmMs),
        });
      }
      return published;
    } catch (error) {
      surface?.dispose();
      const freshPrewarmMs = performance.now() - startedAt;
      const preempted = signal.aborted || this.destroyed || !this.freshSurfacePool.enabled;
      const reason = typeof error?.reason === "string" ? error.reason : "prewarm_error";
      if (!preempted) {
        const backoff = this.freshPrewarmPolicy.recordFailure(
          identity.providerId,
          identity.profileId,
          reason,
        );
        this.recordPerformanceTab("fresh_prewarm_failed", {
          provider: identity.providerId,
          profileId: identity.profileId,
        }, { freshPrewarmMs });
        this.host.logger?.warn?.("browser.fresh_prewarm_failed", {
          providerId: identity.providerId,
          profileId: identity.profileId,
          reason,
          consecutiveFailures: backoff.consecutiveFailures,
          backoffMs: backoff.backoffMs,
          message: error instanceof Error ? error.message : String(error),
        });
      } else {
        this.host.logger?.info?.("browser.fresh_prewarm_aborted", {
          providerId: identity.providerId,
          profileId: identity.profileId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      return false;
    } finally {
      this.freshSurfacePool.finish(token);
    }
  }

  _hasCapacityForNewTab(providerObj) {
    if (this.occupiedSurfaceCount() >= MAX_BROWSER_TABS && !this._hasReclaimableTab(null)) {
      return false;
    }
    const providerTabs = [...this.turnTabs.values()].filter(
      (tab) => (tab.provider || providerObj.id) === providerObj.id,
    );
    if (this.occupiedSurfaceCount(providerObj.id) < providerObj.maxSurfaces) return true;
    return providerTabs.some((tab) => tab.status === "ready");
  }

  _notifyTabReleased(tab) {
    const providerId = tab?.provider || this.host?.provider || "m365";
    const profileId = tab?.profileId || "default";
    if (tab?.conversationKey) {
      this.scheduler.notifyKeySettled(providerId, profileId, tab.conversationKey);
    }
    this.scheduler.notifySlotFreed(providerId, (candidateProviderId) => {
      if (!this.hasProvider(candidateProviderId)) return true;
      return this._hasCapacityForNewTab(this.resolveProvider(candidateProviderId), null);
    });
  }

  rememberUserCancelledTurn(traceId, helperPid) {
    this.userCancelledTurnOwners.delete(traceId);
    this.userCancelledTurnOwners.set(traceId, helperPid);
    while (this.userCancelledTurnOwners.size > MAX_CANCELLED_TURN_TRACES) {
      const oldest = this.userCancelledTurnOwners.keys().next();
      if (oldest.done) break;
      this.userCancelledTurnOwners.delete(oldest.value);
    }
  }

  async closeTab(tabId) {
    if (tabId === "home") {
      this.host.homeSurfaceOpen = false;
      if (this.turnTabs.size > 0) {
        this.host.selectedTabId = [...this.turnTabs.keys()].at(-1);
      }
      this.host.parkIdlePrimaryView();
      if (this.turnTabs.size === 0) this.host.hide();
      else this.host.syncViewVisibility();
      this.host.publishState?.(this.host.snapshot());
      return this.host.snapshot();
    }
    const tab = this.turnTabs.get(tabId);
    if (!tab) throw new Error("Browser tab does not exist");
    const running = tab.status === "running";
    if (running) {
      (this.host.rememberUserCancelledTurn || this.rememberUserCancelledTurn).call(this.host, tab.traceId, tab.helperPid);
      if (this.host.cancelTurn) await this.host.cancelTurn(tab.traceId);
    }
    if (this.turnTabs.get(tabId) === tab) {
      (this.host.removeTurnTab || this.removeTurnTab).call(this.host, tab, true);
    }
    this.host.logger.info("browser.tab_closed", { tabId, traceId: tab.traceId, status: tab.status });
    return this.host.snapshot();
  }

  async beginTurn(
    traceId,
    reveal,
    helperPid,
    conversationKey,
    connectorIdentity,
    requireRetainedConversation = false,
    providerOrSignal = "m365",
    acquisitionSignal,
    initialUrl = null,
    profileId = null,
    conversationIntent = "unknown",
  ) {
    const providerId = typeof providerOrSignal === "string" ? providerOrSignal : "m365";
    const signal = typeof providerOrSignal === "string" ? acquisitionSignal : providerOrSignal;
    signal?.throwIfAborted();
    if (!this.hasProvider(providerId)) {
      throw new Error("Browser turn provider is invalid");
    }
    const providerObj = this.resolveProvider(providerId);
    const activeProfileId = this.resolveTargetProfileId(providerObj, profileId);
    const waitDeadline = this.slotWaitTimeoutMs > 0 ? Date.now() + this.slotWaitTimeoutMs : 0;
    const sameKeyWaitDeadline = this.sameKeyWaitTimeoutMs > 0 ? Date.now() + this.sameKeyWaitTimeoutMs : 0;
    let sameKeyWaitMs = 0;
    let slotWaitMs = 0;
    let freshClaim = null;
    let freshIdentity = null;

    while (true) {
      signal?.throwIfAborted();
      if (this.destroyed) throw new Error("Browser host destroyed");
      if (this.host.manualOperation) {
        throw new Error(`Browser is busy with ${this.host.manualOperation}`);
      }
      if (this.userCancelledTurnOwners.has(traceId)) {
        throw new BrowserTurnCancelledError(traceId);
      }
      if (this.pendingAllocations.has(traceId)) {
        throw new Error(`Browser turn ${traceId} is already being allocated`);
      }
      const sameTrace = [...this.turnTabs.values()].find((tab) => tab.traceId === traceId);
      if (sameTrace && (sameTrace.conversationKey !== conversationKey
        || sameTrace.connectorIdentity !== connectorIdentity
        || (sameTrace.provider || "m365") !== providerId)) {
        throw new Error(`Browser turn ${traceId} conversation metadata does not match its owned tab`);
      }
      const retainedMatches = conversationKey ? [...this.turnTabs.values()].filter((tab) => (
        tab.status === "ready"
        && tab.conversationKey === conversationKey
        && tab.connectorIdentity === connectorIdentity
        && (tab.provider || "m365") === providerId
        && (tab.profileId || "default") === activeProfileId
        && (!connectorIdentity || tab.connectorBound === true)
      )) : [];
      if (retainedMatches.length > 1) {
        this.host.logger.warn("browser.multiple_retained_tabs_reconciled", {
          conversationKey,
          count: retainedMatches.length,
        });
        retainedMatches.sort((left, right) => (right.lastHeartbeatAt ?? 0) - (left.lastHeartbeatAt ?? 0));
        const chosen = retainedMatches.shift();
        for (const extra of retainedMatches) {
          (this.host.removeTurnTab || this.removeTurnTab).call(this.host, extra, false);
        }
        retainedMatches.length = 1;
        retainedMatches[0] = chosen;
      }
      const exactRetained = retainedMatches[0];
      if (sameTrace?.status === "ready" && sameTrace !== exactRetained) {
        throw new Error(`Browser turn ${traceId} is retained under different conversation metadata`);
      }
      const existing = sameTrace?.status === "running" ? sameTrace : exactRetained;
      if (existing) {
        const reused = existing.status === "ready";
        const wasWarm = existing.warmGraceActive === true;
        if (existing.status === "running" && existing.helperPid !== helperPid) {
          if (processRunning(existing.helperPid)) {
            throw new Error(`Browser turn ${traceId} is owned by another helper process`);
          }
          this.host.logger.warn("browser.stale_turn_owner_replaced", {
            tabId: existing.id,
            traceId,
            previousHelperPid: existing.helperPid,
            helperPid,
            evidence: "previous helper exited",
          });
        }
        existing.helperPid = helperPid;
        existing.traceId = traceId;
        existing.status = "running";
        existing.loading = true;
        existing.message = `${providerObj.displayName} is working`;
        if (!reused) {
          existing.bootstrapReady = false;
          existing.bootstrapDeadlineAt = Date.now() + TURN_TAB_BOOTSTRAP_TIMEOUT_MS;
        }
        existing.lastHeartbeatAt = Date.now();
        this.clearWarmThrottleTimer(existing);
        if (!existing.view.webContents.isDestroyed()) {
          existing.view.webContents.setBackgroundThrottling(false);
        }
        this.host.homeSurfaceOpen = false;
        if (this._shouldSelectTabOnBegin(existing, reveal)) {
          this.host.selectedTabId = existing.id;
        }
        this.host.parkIdlePrimaryView?.();
        if (reveal) this.host.show();
        else this.host.syncViewVisibility();
        this.host.publishState?.(this.host.snapshot());
        this.host.writeDescriptor();
        const targetId = this._readTargetId(existing);
        if (reused) {
          this.recordPerformanceTab("reused", existing, {
            sameKeyWaitMs,
            slotWaitMs,
          }, wasWarm);
        }
        return {
          surfaceId: existing.surfaceId,
          tabId: existing.id,
          reused,
          acquisitionKind: reused ? "retained" : (existing.acquisitionKind || "cold"),
          ...(this.host.performanceStore?.recordingId
            ? { performanceTimings: { sameKeyWaitMs, slotWaitMs } }
            : {}),
          connectorBound: existing.connectorBound === true,
          ...(existing.conversationId ? { conversationId: existing.conversationId } : {}),
          ...(targetId ? { targetId } : {}),
        };
      }

      const remainingWaitMs = waitDeadline > 0 ? waitDeadline - Date.now() : 0;
      const remainingSameKeyWaitMs = sameKeyWaitDeadline > 0 ? sameKeyWaitDeadline - Date.now() : 0;
      const runningSameKey = conversationKey ? [...this.turnTabs.values(), ...this.pendingAllocations.values()].find((tab) => (
        tab.status === "running"
        && tab.traceId !== traceId
        && tab.conversationKey === conversationKey
        && tab.connectorIdentity === connectorIdentity
        && (tab.provider || "m365") === providerId
        && (tab.profileId || "default") === activeProfileId
      )) : null;

      if (runningSameKey && remainingSameKeyWaitMs > 0) {
        this.host.logger?.info?.("browser.turn_wait_same_key", {
          traceId,
          provider: providerId,
          activeTabId: runningSameKey.id,
          remainingWaitMs: remainingSameKeyWaitMs,
        });
        const keyWaitStartedAt = performance.now();
        try {
          await this.scheduler.waitForKey({
            providerId,
            profileId: activeProfileId,
            conversationKey,
            timeoutMs: remainingSameKeyWaitMs,
            signal,
          });
          continue;
        } catch (error) {
          if (!(error instanceof TurnTabWaitTimeoutError)) throw error;
        } finally {
          sameKeyWaitMs += performance.now() - keyWaitStartedAt;
        }
      }

      if (requireRetainedConversation) {
        const error = new Error(`The retained ${providerObj.displayName} conversation is no longer available`);
        error.code = "retained_conversation_unavailable";
        throw error;
      }

      if (runningSameKey) {
        throw new TurnTabWaitTimeoutError("Timed out waiting for active conversation tab");
      }

      // Retained conversations always take precedence over an unowned surface.
      // Only explicitly new text conversations can claim an exact fresh target.
      freshIdentity = conversationIntent === "new"
        ? this.resolveFreshIdentity(providerObj, activeProfileId, conversationKey, initialUrl)
        : null;
      const cooldownActive = providerId === "ai-studio"
        && Date.now() - (this.lastClosedAtByProvider.get(providerId) || 0)
          < this.aiStudioReopenCooldownMs;
      if (freshIdentity && !cooldownActive) {
        freshClaim = this.freshSurfacePool.claim(freshIdentity);
        if (freshClaim && freshClaim.surface.isCurrent?.(freshClaim.documentGeneration)) {
          break;
        }
        if (freshClaim) {
          freshClaim.surface.dispose?.();
          freshClaim = null;
        }
      }

      // Foreground cold allocation takes priority over incompatible speculation.
      if (this.occupiedSurfaceCount(providerId) >= providerObj.maxSurfaces) {
        this.freshSurfacePool.invalidate(
          identity => identity.providerId === providerId,
          "foreground-provider-capacity",
        );
      }
      if (this.occupiedSurfaceCount() >= MAX_BROWSER_TABS) {
        this.freshSurfacePool.invalidate(() => true, "foreground-global-capacity");
      }

      if (!this._hasCapacityForNewTab(providerObj) && remainingWaitMs > 0) {
        this.host.logger?.info?.("browser.turn_wait_slot", {
          traceId,
          provider: providerId,
          tabCount: this.turnTabs.size,
          remainingWaitMs,
        });
        const slotWaitStartedAt = performance.now();
        try {
          await this.scheduler.waitForSlot({
            providerId,
            timeoutMs: remainingWaitMs,
            signal,
          });
          continue;
        } catch (error) {
          if (!(error instanceof TurnTabWaitTimeoutError)) throw error;
        } finally {
          slotWaitMs += performance.now() - slotWaitStartedAt;
        }
      }

      if (!this._hasCapacityForNewTab(providerObj)) {
        throw new TurnTabWaitTimeoutError("Timed out waiting for an available browser tab slot");
      }

      const lastClosedAt = this.lastClosedAtByProvider.get("ai-studio") || 0;
      if (providerId === "ai-studio" && lastClosedAt > 0
        && Date.now() - lastClosedAt < this.aiStudioReopenCooldownMs) {
        await this._waitAiStudioReopenCooldown(providerId, traceId, signal);
        continue;
      }

      break;
    }

    if (!freshClaim) {
    providerObj.prepareAllocation(
      this.turnTabs,
      conversationKey,
      tab => this.host.removeTurnTab ? this.host.removeTurnTab(tab, false) : this.removeTurnTab(tab, false),
      this.pendingAllocationCount(providerId) + this.freshSurfacePool.count(providerId),
    );
    if (this.occupiedSurfaceCount() >= MAX_BROWSER_TABS) {
      const evicted = this.host.evictOldestReclaimableTurnTab
        ? this.host.evictOldestReclaimableTurnTab()
        : this.evictOldestReclaimableTurnTab();
      if (!evicted) {
        throw new TurnTabWaitTimeoutError("Timed out waiting for an available browser tab slot");
      }
    }
    }
    // Reserve capacity and conversation identity before any asynchronous creation.
    const reservation = {
      traceId,
      helperPid,
      conversationKey,
      connectorIdentity,
      provider: providerId,
      profileId: activeProfileId,
      conversationIntent,
      freshClaim,
      status: "running",
    };
    this.pendingAllocations.set(traceId, reservation);
    const createTab = this.host.createTurnTab || ((...args) => this.createTurnTab(...args));
    const createTabArgs = [
      traceId,
      helperPid,
      conversationKey,
      connectorIdentity,
      signal,
      providerId,
    ];
    if (typeof profileId === "string" && profileId.trim()) {
      createTabArgs.push(
        typeof initialUrl === "string" && initialUrl.trim() ? initialUrl : null,
        profileId.trim().toLowerCase(),
      );
    } else if (typeof initialUrl === "string" && initialUrl.trim()) {
      createTabArgs.push(initialUrl);
    }
    const allocationStartedAt = performance.now();
    let tab;
    try {
      tab = await createTab.call(this.host, ...createTabArgs);
      signal?.throwIfAborted();
      if (this.destroyed) throw new Error("Browser host destroyed");
      tab.freshIdentity = freshIdentity;
    } catch (error) {
      const partial = [...this.turnTabs.values()].find(candidate =>
        candidate.traceId === traceId && candidate.helperPid === helperPid,
      );
      if (partial) {
        if (this.host.removeTurnTab) this.host.removeTurnTab(partial, true);
        else this.removeTurnTab(partial, true);
      }
      throw error;
    } finally {
      if (freshClaim && (!tab || tab.view !== freshClaim.surface.view
        || !this.turnTabs.has(tab.id))) {
        freshClaim.surface.dispose();
      }
      this.pendingAllocations.delete(traceId);
      if (!tab || tab.status !== "running" || !this.turnTabs.has(tab.id)) {
        this._notifyTabReleased(reservation);
      }
    }
    const tabAllocationMs = performance.now() - allocationStartedAt;
    this.host.homeSurfaceOpen = false;
    if (this._shouldSelectTabOnBegin(tab, reveal)) {
      this.host.selectedTabId = tab.id;
    }
    this.host.parkIdlePrimaryView?.();
    if (reveal) this.host.show();
    else this.host.syncViewVisibility();
    this.host.publishState?.(this.host.snapshot());
    this.host.logger.info("browser.tab_created", {
      tabId: tab.id,
      traceId,
      tabCount: this.turnTabs.size,
      acquisitionKind: tab.acquisitionKind || "cold",
    });
    this.host.writeDescriptor();
    const targetId = this._readTargetId(tab);
    return {
      surfaceId: tab.surfaceId,
      tabId: tab.id,
      reused: false,
      acquisitionKind: tab.acquisitionKind || "cold",
      ...(this.host.performanceStore?.recordingId ? {
        performanceTimings: {
          sameKeyWaitMs,
          slotWaitMs,
          tabAllocationMs,
          ...(Number.isFinite(tab.performancePageLoadMs)
            ? { pageLoadMs: tab.performancePageLoadMs }
            : {}),
        },
      } : {}),
      connectorBound: tab.connectorBound === true,
      ...(tab.conversationId ? { conversationId: tab.conversationId } : {}),
      ...(targetId ? { targetId } : {}),
    };
  }

  async endTurn(
    traceId,
    helperPid,
    status,
    hideAfterTurn,
    message,
    retain = false,
    connectorBound = false,
    conversationId,
  ) {
    const tab = [...this.turnTabs.values()].find((candidate) => candidate.traceId === traceId);
    if (!tab) {
      const closedOwner = this.closedTurnOwners.get(traceId);
      if (closedOwner === helperPid) {
        const cancelledByUser = this.userCancelledTurnOwners.get(traceId) === helperPid;
        this.closedTurnOwners.delete(traceId);
        return { cancelledByUser };
      }
      throw new Error(`Browser turn ownership mismatch: no browser tab owns ${traceId}`);
    }
    if (tab.helperPid !== helperPid) {
      throw new Error(
        `Browser helper ownership mismatch: expected ${tab.helperPid}, received ${helperPid}`,
      );
    }
    const providerObj = this.resolveProvider(tab.provider || this.host?.provider || "m365");
    const cancelledByUser = this.userCancelledTurnOwners.get(traceId) === helperPid;
    const authenticationRequired = tab.authenticationRequired === true;
    if (authenticationRequired && status === "completed") status = "failed";
    let effectiveConnectorBound = connectorBound === true;
    const requiresConversationIdBinding = Boolean(tab.connectorIdentity) || conversationId !== undefined;
    if (status === "completed" && retain && requiresConversationIdBinding) {
      const normalizedConversationId = providerObj.normalizeConversationId(conversationId);
      if (!normalizedConversationId || !tab.conversationKey) {
        status = "failed";
        message = `${providerObj.displayName} completed without a valid persistent conversation id`;
        effectiveConnectorBound = false;
      } else {
        tab.conversationId = providerObj.bind(
          tab.conversationKey,
          normalizedConversationId,
          tab.profileId || "default",
        );
        effectiveConnectorBound = true;
      }
    }
    tab.status = status === "completed" ? "ready" : status === "aborted" ? "aborted" : "error";
    this.syncPowerSaveBlocker();
    tab.message = status === "completed" ? "Task completed" : message || `${providerObj.displayName} turn ${status}`;
    tab.loading = false;
    if (status === "completed" && !cancelledByUser) {
      this.freshPrewarmPolicy.recordSuccess(
        tab.provider || this.host?.provider || "m365",
        tab.profileId || "default",
      );
    }
    if (status === "completed"
      && retain
      && tab.conversationKey
      && (!tab.connectorIdentity || effectiveConnectorBound)) {
      tab.connectorBound = effectiveConnectorBound;
      tab.lastHeartbeatAt = Date.now();
      this.scheduleWarmThrottle(tab);
      this.recordPerformanceTab("retained", tab);
      if (isAssistantTab(tab)) {
        this.trimAssistantRetainedTabs(tab.id);
      }
      if (hideAfterTurn && !this.host.activeTraceId) this.host.hide();
      else this.host.syncViewVisibility?.();
      this.host.publishState?.(this.host.snapshot());
      this.host.writeDescriptor();
      this._notifyTabReleased(tab);
      if (!cancelledByUser && tab.freshIdentity) {
        void this.prewarmFreshSurface(tab.freshIdentity).catch(() => {});
        tab.freshIdentity = null;
      }
      return { cancelledByUser };
    }
    this.clearWarmThrottleTimer(tab);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.setBackgroundThrottling(true);
    if (typeof this.host.removeTurnTab === "function") {
      this.host.removeTurnTab(tab, false);
    } else {
      this.removeTurnTab(tab, false);
    }
    if (hideAfterTurn && !this.host.activeTraceId) this.host.hide();
    this.host.logger.info("browser.tab_released", { tabId: tab.id, traceId, status: tab.status });
    if (status === "completed" && !cancelledByUser && tab.freshIdentity) {
      void this.prewarmFreshSurface(tab.freshIdentity).catch(() => {});
    }
    return { cancelledByUser, ...(authenticationRequired ? { authenticationRequired: true } : {}) };
  }

  destroy() {
    this.destroyed = true;
    this.freshSurfacePool.destroy();
    this.scheduler.destroy(new Error("Browser host destroyed"));
    if (this.turnLeaseSweep) {
      clearInterval(this.turnLeaseSweep);
      this.turnLeaseSweep = null;
    }
    if (this.resumeListener && powerMonitor && typeof powerMonitor.removeListener === "function") {
      powerMonitor.removeListener("resume", this.resumeListener);
      this.resumeListener = null;
    }
    if (this.host.powerSaveBlockerId !== null && powerSaveBlocker && typeof powerSaveBlocker.stop === "function") {
      powerSaveBlocker.stop(this.host.powerSaveBlockerId);
      this.host.powerSaveBlockerId = null;
    }
    for (const tab of this.turnTabs.values()) {
      this.clearWarmThrottleTimer(tab);
      this.host.backgroundWorkerHost?.detachView?.(tab.view);
      try { this.host.window?.contentView?.removeChildView?.(tab.view); } catch {}
      tab.attachedToMainWindow = false;
      if (!tab.view.webContents.isDestroyed()) {
        if (tab.deviceEmulationViewport) {
          tab.view.webContents.disableDeviceEmulation?.();
          tab.deviceEmulationViewport = null;
        }
        tab.view.webContents.removeAllListeners?.();
        tab.view.webContents.close();
      }
    }
    this.turnTabs.clear();
  }
}

module.exports = {
  AI_STUDIO_REOPEN_COOLDOWN_MS,
  BrowserTurnCancelledError,
  DEFAULT_SAME_KEY_WAIT_TIMEOUT_MS,
  DEFAULT_SLOT_WAIT_TIMEOUT_MS,
  HIDDEN_TURN_VIEWPORT,
  IDLE_BROWSER_URL,
  MAX_ASSISTANT_RETAINED_TABS,
  MAX_BROWSER_TABS,
  MAX_CANCELLED_TURN_TRACES,
  PRIMARY_VIEW_BOOTSTRAP_TIMEOUT_MS,
  RETAINED_TURN_TAB_TTL_MS,
  SECONDARY_RETAINED_TURN_TAB_TTL_MS,
  TURN_HEARTBEAT_SWEEP_MS,
  TURN_HEARTBEAT_TIMEOUT_MS,
  TURN_TAB_BOOTSTRAP_TIMEOUT_MS,
  WARM_TURN_THROTTLE_GRACE_MS,
  TurnTabManager,
  TurnTabScheduler,
  hasProviderOnHost,
  loadCommittedBrowserSurface,
  resolveProviderFromHost,
  resolveTurnTabBootstrapUrl,
};
