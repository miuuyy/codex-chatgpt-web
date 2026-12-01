const { createServer } = require("node:http");
const { randomBytes, timingSafeEqual } = require("node:crypto");
const { releaseRetainedConversation } = require("./retained-turn-release.cjs");

const MAX_BODY_BYTES = 16 * 1024;
const DEFAULT_CONVERSATION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_CONVERSATION_SLUG_PATTERN = /^[a-zA-Z0-9_-]{8,128}$/;

function secureTokenMatches(expected, authorization) {
  const prefix = "Bearer ";
  if (typeof authorization !== "string" || !authorization.startsWith(prefix)) return false;
  const supplied = Buffer.from(authorization.slice(prefix.length));
  const wanted = Buffer.from(expected);
  return supplied.length === wanted.length && timingSafeEqual(supplied, wanted);
}

async function readJson(request, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error("request body is too large");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) throw new Error("request body is empty");
  return JSON.parse(text);
}

function writeJson(response, status, body) {
  const encoded = Buffer.from(`${JSON.stringify(body)}\n`);
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-length": String(encoded.length),
    "content-type": "application/json; charset=utf-8",
  });
  response.end(encoded);
}

class BrowserControlServer {
  constructor({ logger, getBrowserHost, getPreferences, providerRegistry = null, performanceStore = null }) {
    this.logger = logger;
    this.getBrowserHost = getBrowserHost;
    this.getPreferences = getPreferences;
    this.providerRegistry = providerRegistry;
    this.performanceStore = performanceStore;
    this.performanceTurns = new Map();
    this.token = randomBytes(32).toString("base64url");
    this.port = 0;
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error("browser.control_request_failed", { message });
        if (response.destroyed) return;
        if (response.headersSent) {
          response.destroy();
          return;
        }
        try {
          writeJson(response, 500, { error: "internal_error" });
        } catch {
          response.destroy();
        }
      });
    });
    this.server.on("error", (error) => {
      this.logger.error("browser.control_server_error", {
        message: error instanceof Error ? error.message : String(error),
      });
    });
    this.server.on("clientError", (_error, socket) => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"));
  }

  async start() {
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        const address = this.server.address();
        this.port = address && typeof address === "object" ? address.port : 0;
        if (!this.port) reject(new Error("Browser control server did not receive a port"));
        else resolve();
      });
    });
    this.logger.info("browser.control_started", { port: this.port });
    return this;
  }

  descriptor() {
    if (!this.port) throw new Error("Browser control server is not started");
    return { endpoint: `http://127.0.0.1:${this.port}`, token: this.token };
  }

  validateProviderAndConversationId(body, requestUrl, host) {
    const registry = this.providerRegistry || host?.providerRegistry || null;
    const providerId = body.provider ?? registry?.defaultId() ?? "m365";
    const providerValid = registry ? registry.has(providerId) : providerId === "m365";
    if (body.provider !== undefined && !providerValid) {
      throw new Error("provider is invalid");
    }
    if (body.conversationId !== undefined) {
      const providerObj = registry && registry.has(providerId) ? registry.get(providerId) : null;
      const validSyntax = typeof body.conversationId === "string" && (
        Boolean(providerObj?.isAcceptableControlConversationId(body.conversationId))
        || DEFAULT_CONVERSATION_UUID_PATTERN.test(body.conversationId)
        || DEFAULT_CONVERSATION_SLUG_PATTERN.test(body.conversationId)
      );
      if (requestUrl !== "/v1/turn/end" || !validSyntax) {
        throw new Error("conversationId is invalid");
      }
    }
  }

  performanceTurnKey(body) {
    return `${body.helperPid}:${body.traceId}`;
  }

  beginPerformanceTurn(body) {
    const recordingId = this.performanceStore?.recordingId;
    if (!recordingId) {
      this.performanceTurns.clear();
      return null;
    }
    for (const [key, entry] of this.performanceTurns) {
      if (entry.recordingId !== recordingId) this.performanceTurns.delete(key);
    }
    return {
      recordingId,
      startedAt: performance.now(),
      ...(typeof body.conversationIntent === "string"
        ? { conversationIntent: body.conversationIntent }
        : {}),
      identity: {
        traceId: body.traceId,
        providerId: body.provider || "m365",
        profileId: body.profileId,
        ...(body.connectorIdentity?.endsWith(":assistant") ? { client: "assistant" } : {}),
      },
    };
  }

  rememberPerformanceLease(body, entry, lease, host) {
    if (!entry || this.performanceStore?.recordingId !== entry.recordingId) return;
    const tab = host.turnTabs?.get(lease.tabId);
    entry.identity.tabId = lease.tabId;
    entry.identity.profileId = tab?.profileId || entry.identity.profileId;
    entry.identity.providerId = tab?.provider || entry.identity.providerId;
    const candidateKind = lease.reused
      ? "retained"
      : (lease.acquisitionKind || tab?.acquisitionKind);
    const acquisitionKind = ["cold", "fresh_pool", "retained"].includes(candidateKind)
      ? candidateKind
      : "cold";
    entry.allocation = acquisitionKind;
    entry.acquisitionKind = acquisitionKind;
    entry.acquisitionTimings = lease.performanceTimings;
    entry.acquireMs = performance.now() - entry.startedAt;
    this.performanceTurns.set(this.performanceTurnKey(body), entry);
    while (this.performanceTurns.size > 1024) {
      this.performanceTurns.delete(this.performanceTurns.keys().next().value);
    }
  }

  finishPerformanceTurn(entry, status, metadata = {}) {
    if (!entry) return;
    try {
      this.performanceStore?.recordTurn(entry.recordingId, {
        ...entry.identity,
        modelId: metadata.modelId,
        ...(typeof metadata.reusedCdp === "boolean" ? { reusedCdp: metadata.reusedCdp } : {}),
        capabilityCache: metadata.capabilityCache,
        capabilityCacheMissReason: metadata.capabilityCacheMissReason,
        capabilityCacheArmed: metadata.capabilityCacheArmed,
        capabilityCacheCommitted: metadata.capabilityCacheCommitted,
        timestamp: Date.now(),
        status,
        allocation: entry.allocation || "unknown",
        ...(entry.acquisitionKind ? { acquisitionKind: entry.acquisitionKind } : {}),
        ...(entry.conversationIntent ? { conversationIntent: entry.conversationIntent } : {}),
        timings: {
          ...(metadata.timings && typeof metadata.timings === "object" ? metadata.timings : {}),
          ...(entry.acquisitionTimings || {}),
          acquireMs: entry.acquireMs ?? performance.now() - entry.startedAt,
          totalMs: performance.now() - entry.startedAt,
        },
      });
    } catch {
      // Thu thập metric không được ảnh hưởng tới kết quả browser turn.
    }
  }

  async handlePerformance(request, response) {
    const route = request.url;
    const store = this.performanceStore;
    if (!store) {
      writeJson(response, 503, { error: "performance_store_unavailable" });
      return;
    }

    const summarize = snapshot => ({
      recordingId: snapshot.recordingId,
      storageError: snapshot.storageError,
      sampleIntervalMs: snapshot.sampleIntervalMs,
      activeSession: snapshot.sessions.find(session => session.id === snapshot.recordingId) ?? null,
    });

    if (request.method === "GET" && route === "/v1/performance/status") {
      writeJson(response, 200, summarize(await store.snapshot()));
      return;
    }
    if (request.method === "GET" && route === "/v1/performance/sessions") {
      const snapshot = await store.snapshot();
      writeJson(response, 200, { ...summarize(snapshot), sessions: snapshot.sessions });
      return;
    }
    if (request.method === "GET" && route.startsWith("/v1/performance/sessions/")) {
      let sessionId;
      try {
        sessionId = decodeURIComponent(route.slice("/v1/performance/sessions/".length));
      } catch {
        writeJson(response, 400, { error: "invalid_session_id" });
        return;
      }
      if (!/^[a-zA-Z0-9._:/@+-]{1,160}$/.test(sessionId)) {
        writeJson(response, 400, { error: "invalid_session_id" });
        return;
      }
      const snapshot = await store.snapshot(sessionId);
      // snapshot mặc định fallback sang phiên active/latest; API get phải khớp chính xác ID.
      if (snapshot.selected?.id !== sessionId) {
        writeJson(response, 404, { error: "performance_session_not_found" });
        return;
      }
      writeJson(response, 200, { ...summarize(snapshot), session: snapshot.selected });
      return;
    }
    if (request.method === "POST" && (
      route === "/v1/performance/start" || route === "/v1/performance/stop"
    )) {
      let body;
      try {
        body = await readJson(request);
      } catch {
        writeJson(response, 400, { error: "invalid_performance_request" });
        return;
      }
      const starting = route === "/v1/performance/start";
      if (!body || typeof body !== "object" || Array.isArray(body)
        || Object.keys(body).some(key => !starting || key !== "name")
        || (body.name !== undefined && (
          typeof body.name !== "string" || !body.name.trim() || body.name.length > 100
        ))) {
        writeJson(response, 400, { error: "invalid_performance_request" });
        return;
      }
      const snapshot = starting ? await store.start(body.name) : await store.stop();
      const status = summarize(snapshot);
      // Start không được âm thầm đổi tên hoặc dừng recording đang hoạt động.
      if (starting && body.name !== undefined && status.activeSession?.name !== body.name.trim()) {
        writeJson(response, 409, {
          error: "performance_recording_already_active",
          ...status,
        });
        return;
      }
      writeJson(response, 200, {
        ...status,
        session: snapshot.sessions.find(session => session.id === snapshot.selected?.id) ?? null,
      });
      return;
    }
    writeJson(response, 404, { error: "not_found" });
  }

  async handle(request, response) {
    if (!secureTokenMatches(this.token, request.headers.authorization)) {
      writeJson(response, 401, { error: "unauthorized" });
      return;
    }
    if (request.url?.startsWith("/v1/performance/")) {
      await this.handlePerformance(request, response);
      return;
    }
    const isTurn = request.url === "/v1/turn/start"
      || request.url === "/v1/turn/heartbeat"
      || request.url === "/v1/turn/end";
    const isTurnRelease = request.url === "/v1/turn/release";
    const isSessionInspect = request.url === "/v1/session/inspect";
    if (request.method !== "POST" || (!isTurn && !isTurnRelease && !isSessionInspect)) {
      writeJson(response, 404, { error: "not_found" });
      return;
    }
    try {
      const body = await readJson(request);
      const preferences = this.getPreferences();
      const host = this.getBrowserHost();
      if (!host) throw new Error("browser host is not ready");
      if (isSessionInspect) {
        const result = await host.inspectSession();
        writeJson(response, 200, result);
        return;
      }
      if (isTurnRelease) {
        if (typeof body?.conversationKey !== "string" || !/^[a-f0-9]{64}$/.test(body.conversationKey)) {
          throw new Error("conversationKey is invalid");
        }
        const scope = {};
        if (body.provider !== undefined) {
          if (typeof body.provider !== "string" || !body.provider.trim()) {
            throw new Error("provider is invalid");
          }
          const hasProvider = typeof host?._hasProvider === "function"
            ? host._hasProvider(body.provider)
            : host?.providerRegistry?.has?.(body.provider);
          if (hasProvider === false) {
            throw new Error(`Unknown browser provider: ${body.provider}`);
          }
          scope.providerId = body.provider;
        }
        if (body.profileId !== undefined) {
          if (typeof body.profileId !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(body.profileId.trim().toLowerCase())) {
            throw new Error("profileId is invalid");
          }
          scope.profileId = body.profileId.trim().toLowerCase();
        }
        if (body.connectorIdentity !== undefined) {
          if (typeof body.connectorIdentity !== "string"
            || !body.connectorIdentity.trim()
            || body.connectorIdentity.length > 80) {
            throw new Error("connectorIdentity is invalid");
          }
          scope.connectorIdentity = body.connectorIdentity;
        }
        if (body.requirePersistedConversationId !== undefined) {
          if (typeof body.requirePersistedConversationId !== "boolean") {
            throw new Error("requirePersistedConversationId is invalid");
          }
          scope.requirePersistedConversationId = body.requirePersistedConversationId;
        }
        const released = releaseRetainedConversation(host, body.conversationKey, scope);
        this.logger.info("browser.retained_conversation_released", { released });
        writeJson(response, 200, { ok: true, released });
        return;
      }
      if (!body || typeof body !== "object" || !/^[A-Za-z0-9_-]{6,128}$/.test(body.traceId || "")) {
        throw new Error("traceId is invalid");
      }
      if (!Number.isInteger(body.helperPid) || body.helperPid < 1) {
        throw new Error("browser helper pid is invalid");
      }
      if (body.conversationKey !== undefined && !/^[a-f0-9]{64}$/.test(body.conversationKey)) {
        throw new Error("conversationKey is invalid");
      }
      if (body.connectorIdentity !== undefined
        && (typeof body.connectorIdentity !== "string"
          || !body.connectorIdentity.trim()
          || body.connectorIdentity.length > 80)) {
        throw new Error("connectorIdentity is invalid");
      }
      if (body.requireRetainedConversation !== undefined
        && typeof body.requireRetainedConversation !== "boolean") {
        throw new Error("requireRetainedConversation is invalid");
      }
      if (body.requireRetainedConversation === true && body.conversationKey === undefined) {
        throw new Error("requireRetainedConversation requires conversationKey");
      }
      if (body.conversationIntent !== undefined) {
        if (request.url !== "/v1/turn/start") {
          throw new Error("conversationIntent is only valid for a turn start");
        }
        if (!["new", "resume", "unknown"].includes(body.conversationIntent)) {
          throw new Error("conversationIntent is invalid");
        }
        if (body.conversationIntent === "new" && body.requireRetainedConversation === true) {
          throw new Error("New conversation intent conflicts with requireRetainedConversation");
        }
      }
      if (body.connectorIdentity !== undefined && body.conversationKey === undefined) {
        throw new Error("connectorIdentity requires conversationKey");
      }
      this.validateProviderAndConversationId(body, request.url, host);
      if (body.retain !== undefined && typeof body.retain !== "boolean") {
        throw new Error("retain is invalid");
      }
      if (body.connectorBound !== undefined && typeof body.connectorBound !== "boolean") {
        throw new Error("connectorBound is invalid");
      }
      if (body.refreshViewport !== undefined && typeof body.refreshViewport !== "boolean") {
        throw new Error("refreshViewport is invalid");
      }
      if (body.refreshViewport !== undefined && request.url !== "/v1/turn/heartbeat") {
        throw new Error("refreshViewport is only valid for a turn heartbeat");
      }
      if (body.initialUrl !== undefined) {
        if (request.url !== "/v1/turn/start") {
          throw new Error("initialUrl is only valid for a turn start");
        }
        if (typeof body.initialUrl !== "string" || !body.initialUrl.trim()) {
          throw new Error("initialUrl is invalid");
        }
        const targetProvider = typeof host?._resolveProvider === "function"
          ? host._resolveProvider(body.provider)
          : host?.providerRegistry?.get?.(body.provider || host?.provider || "m365");
        if (targetProvider && typeof targetProvider.isAllowedNavigation === "function"
          && !targetProvider.isAllowedNavigation(body.initialUrl)) {
          throw new Error("initialUrl is not allowed for this provider");
        }
      }
      if (body.profileId !== undefined) {
        if (request.url !== "/v1/turn/start") {
          throw new Error("profileId is only valid for a turn start");
        }
        if (typeof body.profileId !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(body.profileId.trim().toLowerCase())) {
          throw new Error("profileId is invalid");
        }
        const normalizedProfileId = body.profileId.trim().toLowerCase();
        const targetProvider = typeof host?._resolveProvider === "function"
          ? host._resolveProvider(body.provider)
          : host?.providerRegistry?.get?.(body.provider || host?.provider || "m365");
        if (targetProvider) {
          if (!targetProvider.isProfileSupported?.()) {
            if (normalizedProfileId !== "default") {
              throw new Error("profileId is not supported for this provider");
            }
          } else if (!targetProvider.getProfiles?.().some((item) => item.id === normalizedProfileId)) {
            throw new Error(`profileId '${normalizedProfileId}' does not exist for this provider`);
          }
        }
      }
      if (request.url === "/v1/turn/start") {
        const performanceEntry = this.beginPerformanceTurn(body);
        const acquisition = new AbortController();
        const onClose = () => {
          if (!response.writableFinished) acquisition.abort(new Error("Browser turn acquisition caller disconnected"));
        };
        response.once("close", onClose);
        let lease;
        try {
          if (response.destroyed) onClose();
          const baseArguments = [
            body.traceId,
            preferences.showBrowserDuringTurns === true,
            body.helperPid,
            body.conversationKey,
            body.connectorIdentity,
            body.requireRetainedConversation === true,
          ];
          const normalizedProfileId = typeof body.profileId === "string" && body.profileId.trim()
            ? body.profileId.trim().toLowerCase()
            : undefined;
          if (body.conversationIntent !== undefined) {
            lease = await host.beginTurn(
              ...baseArguments,
              body.provider || host.provider || "m365",
              acquisition.signal,
              body.initialUrl ?? null,
              normalizedProfileId ?? null,
              body.conversationIntent,
            );
          } else if (normalizedProfileId !== undefined) {
            lease = await host.beginTurn(
              ...baseArguments,
              body.provider,
              acquisition.signal,
              body.initialUrl ?? null,
              normalizedProfileId,
            );
          } else if (body.initialUrl !== undefined) {
            lease = await host.beginTurn(
              ...baseArguments,
              body.provider,
              acquisition.signal,
              body.initialUrl,
            );
          } else {
            lease = body.provider === undefined
              ? await host.beginTurn(...baseArguments, acquisition.signal)
              : await host.beginTurn(...baseArguments, body.provider, acquisition.signal);
          }
          this.rememberPerformanceLease(body, performanceEntry, lease, host);
        } catch (error) {
          this.finishPerformanceTurn(
            performanceEntry,
            acquisition.signal.aborted || error?.code === "turn_cancelled" ? "aborted" : "failed",
          );
          throw error;
        } finally {
          response.off("close", onClose);
        }
        writeJson(response, 200, {
          ok: true,
          ...lease,
          ...(performanceEntry && this.performanceStore?.recordingId === performanceEntry.recordingId
            ? { performanceRecordingId: performanceEntry.recordingId }
            : {}),
        });
        return;
      } else if (request.url === "/v1/turn/heartbeat") {
        host.heartbeatTurn(body.traceId, body.helperPid, body.refreshViewport === true);
        this.logger.debug?.("browser.turn_heartbeat", { traceId: body.traceId });
        writeJson(response, 200, { ok: true });
        return;
      } else {
        if (!['completed', 'failed', 'aborted'].includes(body.status)) throw new Error("turn status is invalid");
        const endArguments = [
          body.traceId,
          body.helperPid,
          body.status,
          preferences.showBrowserDuringTurns === true,
          body.message,
          body.retain === true,
          body.connectorBound === true,
        ];
        const release = body.conversationId === undefined
          ? await host.endTurn(...endArguments)
          : await host.endTurn(...endArguments, body.conversationId);
        const performanceKey = this.performanceTurnKey(body);
        const performanceEntry = this.performanceTurns.get(performanceKey);
        this.performanceTurns.delete(performanceKey);
        this.finishPerformanceTurn(
          performanceEntry,
          release?.cancelledByUser ? "aborted" : release?.authenticationRequired ? "failed" : body.status,
          body.performance && typeof body.performance === "object" ? body.performance : {},
        );
        writeJson(response, 200, { ok: true, ...release });
        return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn("browser.control_rejected", { message });
      const cancelled = error?.code === "turn_cancelled";
      const retainedUnavailable = error?.code === "retained_conversation_unavailable";
      writeJson(
        response,
        cancelled || retainedUnavailable ? 409 : 400,
        {
          error: message,
          ...(cancelled ? { code: "turn_cancelled" } : {}),
          ...(retainedUnavailable ? { code: "retained_conversation_unavailable" } : {}),
        },
      );
    }
  }

  async close() {
    this.performanceTurns.clear();
    if (!this.server.listening) return;
    await new Promise((resolve, reject) => {
      this.server.close((error) => error ? reject(error) : resolve());
    });
  }
}

module.exports = { BrowserControlServer };

