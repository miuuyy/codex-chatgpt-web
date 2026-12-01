import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { getConfigDir } from "../src/config";
import { PerformanceClient } from "../src/performance-client";

const PROVIDERS = ["chatgpt", "gemini", "ai-studio", "m365"] as const;
export type BenchmarkProvider = typeof PROVIDERS[number];
export const DEFAULT_MODEL_BY_PROVIDER: Record<BenchmarkProvider, string> = {
  chatgpt: "chatgpt/gpt-6.2",
  gemini: "gemini/4-hydrogen",
  "ai-studio": "ai-studio/gemini-4-hydrogen",
  m365: "m365-copilot/gpt-5.6",
};
const MODEL = DEFAULT_MODEL_BY_PROVIDER.chatgpt;
const PROMPT = "Chỉ trả lời đúng một từ: OK";
const CASES = ["B01", "B02B", "B03", "B04", "B05", "B06"] as const;
type BenchmarkCase = typeof CASES[number];
type JsonObject = Record<string, unknown>;

export function resolveBenchmarkTarget(
  rawProvider?: string,
  rawModel?: string,
): { providerId: BenchmarkProvider; modelId: string } {
  const providerCandidate = rawProvider === undefined ? "chatgpt" : rawProvider.trim();
  if (!PROVIDERS.includes(providerCandidate as BenchmarkProvider)) {
    throw new Error(`Unsupported provider '${rawProvider}'. Expected one of: ${PROVIDERS.join(", ")}`);
  }
  const providerId = providerCandidate as BenchmarkProvider;
  const trimmedModel = typeof rawModel === "string" ? rawModel.trim() : "";
  return {
    providerId,
    modelId: trimmedModel || DEFAULT_MODEL_BY_PROVIDER[providerId],
  };
}

export interface BenchmarkInvocation {
  label: string;
  startedAt: number;
  endedAt: number;
  threadId?: string;
  exitCode: number | null;
  completed: boolean;
  exactReply: boolean;
  cancelled: boolean;
  timedOut: boolean;
  failed: boolean;
}

interface TraceMetadata {
  threadId: string;
  traceId: string;
  capturedAt: number;
  acquisitionKind?: string;
}

interface BenchmarkOptions {
  codexBin: string;
  codexHome: string;
  outputDir: string;
  coreHome: string;
  gateway: string;
  providerId: BenchmarkProvider;
  modelId: string;
  count: number;
  gapMs: number;
  idleMs: number;
  warmGapMs: number;
  timeoutMs: number;
}

function object(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject : {};
}

function records(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.map(object) : [];
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveDelay, reject) => {
    if (signal?.aborted) return reject(new Error("Benchmark cancelled"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Benchmark cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveDelay();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function buildCodexArgs(
  gateway: string,
  resumeId?: string,
  ephemeral = false,
  modelId = MODEL,
): string[] {
  if (resumeId && ephemeral) throw new Error("Resume cannot use an ephemeral session");
  return [
    "exec",
    ...(resumeId ? ["resume"] : []),
    "--json",
    "--skip-git-repo-check",
    ...(resumeId ? [] : ["--sandbox", "read-only"]),
    ...(ephemeral ? ["--ephemeral"] : []),
    "-m", modelId,
    "-c", 'model_provider="openai"',
    "-c", `openai_base_url=${JSON.stringify(`${gateway}/v1`)}`,
    "-c", 'sandbox_mode="read-only"',
    "-c", "model_reasoning_effort=low",
    ...(resumeId ? [resumeId] : []),
    PROMPT,
  ];
}

export class CodexBenchmarkEvents {
  public threadId?: string;
  public completed = false;
  public exactReply = false;
  public failed = false;

  public accept(line: string): void {
    let event: JsonObject;
    try { event = object(JSON.parse(line)); } catch { return; }
    if (event.type === "thread.started" && typeof event.thread_id === "string"
      && /^[a-f0-9-]{36}$/i.test(event.thread_id)) {
      this.threadId = event.thread_id;
    }
    if (event.type === "item.completed") {
      const item = object(event.item);
      if (item.type === "agent_message") {
        this.exactReply = typeof item.text === "string" && item.text.trim() === "OK";
      }
    }
    if (event.type === "turn.completed") this.completed = true;
    if (event.type === "turn.failed") this.failed = true;
  }
}

// Chỉ sử dụng metadata của Turn Trace, không xuất raw prompt/response/error.
async function readTraceMetadata(root: string, since: number): Promise<TraceMetadata[]> {
  const result: TraceMetadata[] = [];
  const directories = await readdir(root, { withFileTypes: true });
  for (const directory of directories) {
    if (!directory.isDirectory()) continue;
    const folder = join(root, directory.name);
    for (const file of await readdir(folder, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const path = join(folder, file.name);
      try {
        if ((await stat(path)).mtimeMs < since - 1000) continue;
        const meta = object(object(JSON.parse(await readFile(path, "utf8"))).meta);
        const capturedAt = Date.parse(String(meta.capturedAt ?? ""));
        if (typeof meta.threadId === "string" && typeof meta.turnTraceId === "string"
          && Number.isFinite(capturedAt) && capturedAt >= since - 1000) {
          result.push({
            threadId: meta.threadId,
            traceId: meta.turnTraceId,
            capturedAt,
            ...(typeof meta.acquisitionKind === "string" ? { acquisitionKind: meta.acquisitionKind } : {}),
          });
        }
      } catch {
        // Trace chưa ghi xong hoặc không hợp lệ: không suy đoán correlation.
      }
    }
  }
  return result;
}

export function evaluateRecording(
  benchmark: BenchmarkCase,
  session: unknown,
  invocations: BenchmarkInvocation[],
  traces: TraceMetadata[],
  target?: { providerId?: BenchmarkProvider; modelId?: string },
): JsonObject {
  const expectedProvider = target?.providerId ?? "chatgpt";
  const expectedModel = target?.modelId ?? DEFAULT_MODEL_BY_PROVIDER[expectedProvider];
  const data = object(session);
  const turns = records(data.turns);
  const events = records(data.tabEvents);
  // capturedAt is recorded during the actual browser turn. Padding both
  // invocation boundaries by 1s incorrectly correlates adjacent retained
  // invocations when the runner uses its normal 500ms inter-turn gap.
  // Require a strict time window and exactly one owning invocation per trace.
  const ownersByTrace = new Map<string, Set<number>>();
  for (const trace of traces) {
    invocations.forEach((invocation, index) => {
      if (
        invocation.threadId === trace.threadId
        && trace.capturedAt >= invocation.startedAt
        && trace.capturedAt <= invocation.endedAt
      ) {
        const owners = ownersByTrace.get(trace.traceId) ?? new Set<number>();
        owners.add(index);
        ownersByTrace.set(trace.traceId, owners);
      }
    });
  }
  const ownerByTrace = new Map<string, number>();
  for (const [traceId, owners] of ownersByTrace) {
    if (owners.size === 1) {
      ownerByTrace.set(traceId, [...owners][0]);
    }
  }
  const ownedIds = new Set(ownerByTrace.keys());
  const owned = turns.filter(turn => typeof turn.traceId === "string" && ownedIds.has(turn.traceId));
  const foreign = turns.filter(turn => !owned.includes(turn));
  const completed = owned.filter(turn => turn.status === "completed");
  const samples = records(data.samples);
  const reasons: string[] = [];
  if (data.interrupted !== false || typeof data.endedAt !== "number") reasons.push("recording_not_closed");
  if (Object.values(object(data.dropped)).some(value => typeof value === "number" && value > 0)) reasons.push("records_dropped");
  if (samples.length < 2) reasons.push("insufficient_resource_samples");
  if (foreign.length) reasons.push("unattributed_browser_turns");
  if (owned.some(turn =>
    turn.providerId !== expectedProvider
    || (turn.modelId !== expectedModel && !(benchmark === "B06" && turn.status === "aborted" && turn.modelId === undefined))
  )) reasons.push("unexpected_provider_or_model");
  if (new Set(owned.map(turn => turn.profileId)).size > 1) reasons.push("profile_changed");
  const matchedByInvocation = invocations.map((_, index) =>
    owned.filter(turn => typeof turn.traceId === "string"
      && ownerByTrace.get(turn.traceId) === index));
  const successful = invocations.every((invocation, index) =>
    Boolean(invocation.threadId)
    && invocation.exitCode === 0 && invocation.completed && invocation.exactReply
    && !invocation.failed && !invocation.timedOut
    && matchedByInvocation[index].some(turn => turn.status === "completed"),
  );
  if (benchmark !== "B01" && benchmark !== "B06" && (!invocations.length || !successful)) {
    reasons.push("cli_or_trace_validation_failed");
  }
  if (benchmark === "B01" && (turns.length || samples.some(sample => sample.runningTabs !== 0))) {
    reasons.push("idle_workload_detected");
  }
  const resolveAcquisitionKind = (turn: JsonObject): string => {
    if (typeof turn.acquisitionKind === "string" && turn.acquisitionKind) return turn.acquisitionKind;
    if (typeof turn.allocation === "string" && turn.allocation) return turn.allocation;
    return "unknown";
  };
  const isNewSurfaceAllocation = (turn: JsonObject): boolean => {
    const kind = resolveAcquisitionKind(turn);
    return kind === "cold" || kind === "fresh_pool";
  };
  if (benchmark === "B02B" || benchmark === "B05") {
    if (new Set(invocations.map(invocation => invocation.threadId)).size !== invocations.length
      || matchedByInvocation.some(group => !group.some(turn => turn.status === "completed" && isNewSurfaceAllocation(turn)))) {
      reasons.push("cold_allocation_not_verified");
    }
  }
  const mainTurns = matchedByInvocation.map(group =>
    group.length === 1 && group[0].status === "completed" ? group[0] : undefined);
  if (benchmark === "B03" || benchmark === "B04") {
    const seed = mainTurns[0];
    if (!seed?.tabId || !isNewSurfaceAllocation(seed)
      || mainTurns.length < 2
      || invocations.some(invocation => invocation.threadId !== invocations[0].threadId)
      || mainTurns.slice(1).some(turn => !turn || turn.tabId !== seed.tabId || turn.allocation !== "retained")) {
      reasons.push("same_tab_retained_reuse_not_verified");
    }
    if (benchmark === "B04") {
      const warmEnd = invocations[1]?.endedAt;
      const coldResumeStart = invocations[2]?.startedAt;
      if (!seed?.tabId || warmEnd === undefined || coldResumeStart === undefined
        || !events.some(event => event.event === "throttled" && event.tabId === seed.tabId
          && typeof event.timestamp === "number"
          && event.timestamp >= warmEnd && event.timestamp <= coldResumeStart)) {
        reasons.push("throttled_event_not_verified");
      }
    }
  }
  if (benchmark === "B06" && (!invocations[0]?.cancelled
    || invocations[0].timedOut
    || !invocations[0].threadId
    || !matchedByInvocation[0]?.some(turn => turn.status === "aborted"))) {
    reasons.push("cancellation_not_verified");
  }
  if (benchmark === "B05" && !samples.some(sample =>
    typeof sample.runningTabs === "number" && sample.runningTabs >= 2)) {
    reasons.push("concurrent_browser_workload_not_verified");
  }
  const percentile = (values: number[], p: number): number | null => {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    return sorted.length ? sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] : null;
  };
  const hasFreshPoolTurns = completed.some(turn => resolveAcquisitionKind(turn) === "fresh_pool");
  const allocationGroups = hasFreshPoolTurns ? ["cold", "retained", "fresh_pool"] : ["cold", "retained"];
  const groups = allocationGroups.map(allocation => {
    const group = completed.filter(turn => resolveAcquisitionKind(turn) === allocation);
    const timing = (key: string) => group.map(turn => object(turn.timings)[key])
      .filter((value): value is number => typeof value === "number");
    const cacheHits = group.filter(turn => turn.capabilityCache === "hit");
    const cacheMisses = group.filter(turn => turn.capabilityCache === "miss");
    const cacheNotApplicable = group.filter(turn => turn.capabilityCache === "not-applicable");
    const cacheObserved = cacheHits.length + cacheMisses.length;
    const missReasons: Record<string, number> = {};
    for (const turn of cacheMisses) {
      const reason = typeof turn.capabilityCacheMissReason === "string"
        ? turn.capabilityCacheMissReason : "unknown";
      missReasons[reason] = (missReasons[reason] ?? 0) + 1;
    }
    return {
      allocation, count: group.length,
      medianAcquireMs: percentile(timing("acquireMs"), 0.5),
      p95AcquireMs: percentile(timing("acquireMs"), 0.95),
      medianTotalMs: percentile(timing("totalMs"), 0.5),
      p95TotalMs: percentile(timing("totalMs"), 0.95),
      medianModelSelectionMs: percentile(timing("modelSelectionMs"), 0.5),
      p95ModelSelectionMs: percentile(timing("modelSelectionMs"), 0.95),
      medianProviderPreparationMs: percentile(timing("providerPreparationMs"), 0.5),
      medianComposerReadyMs: percentile(timing("composerReadyMs"), 0.5),
      medianComposerIdleMs: percentile(timing("composerIdleMs"), 0.5),
      medianClipboardSetupMs: percentile(timing("clipboardSetupMs"), 0.5),
      medianResponseExtractionMs: percentile(timing("responseExtractionMs"), 0.5),
      capabilityCache: {
        hits: cacheHits.length,
        misses: cacheMisses.length,
        notApplicable: cacheNotApplicable.length,
        unreported: group.length - cacheObserved - cacheNotApplicable.length,
        hitRate: cacheObserved ? cacheHits.length / cacheObserved : null,
        missReasons,
        armed: group.filter(turn => turn.capabilityCacheArmed === true).length,
        armFailed: group.filter(turn => turn.capabilityCacheArmed === false).length,
        committed: group.filter(turn => turn.capabilityCacheCommitted === true).length,
        commitFailed: group.filter(turn => turn.capabilityCacheCommitted === false).length,
      },
    };
  });
  const eligibleNewTurns = completed.filter(turn => {
    const kind = resolveAcquisitionKind(turn);
    return kind === "fresh_pool" || (kind === "cold" && turn.conversationIntent !== "resume");
  });
  const freshHits = eligibleNewTurns.filter(turn => resolveAcquisitionKind(turn) === "fresh_pool");
  const freshColdFallbacks = eligibleNewTurns.length - freshHits.length;
  const freshTiming = (key: string) => freshHits.map(turn => object(turn.timings)[key])
    .filter((value): value is number => typeof value === "number");
  const unusedExpired = events.filter(event => event.event === "fresh_expired").length;
  const prewarmReadyEvents = events.filter(event => event.event === "fresh_prewarm_ready");
  const prewarmFailed = events.filter(event => event.event === "fresh_prewarm_failed").length;
  const prewarmSkipped = events.filter(event => event.event === "fresh_prewarm_skipped").length;
  const prewarmDurations = prewarmReadyEvents
    .map(event => object(event.timings).freshPrewarmMs)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const freshPool = {
    hits: freshHits.length,
    coldFallbacks: freshColdFallbacks,
    eligibleNewTurns: eligibleNewTurns.length,
    hitRate: eligibleNewTurns.length ? freshHits.length / eligibleNewTurns.length : null,
    unusedExpired,
    prewarmReady: prewarmReadyEvents.length,
    prewarmFailed,
    prewarmSkipped,
    medianPrewarmMs: percentile(prewarmDurations, 0.5),
    medianAcquireMs: percentile(freshTiming("acquireMs"), 0.5),
    p95AcquireMs: percentile(freshTiming("acquireMs"), 0.95),
    medianTotalMs: percentile(freshTiming("totalMs"), 0.5),
    p95TotalMs: percentile(freshTiming("totalMs"), 0.95),
  };
  const resourceSummary = Object.fromEntries([
    "cpuPercent", "workingSetKb", "rendererWorkingSetKb",
    "runningTabs", "retainedTabs", "warmTabs", "preloadedTabs",
    "pendingSlotWaiters", "pendingKeyWaiters",
  ].map(key => {
    const values = samples.map(sample => sample[key])
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    return [key, {
      count: values.length,
      mean: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
      p95: percentile(values, 0.95),
      max: values.length ? Math.max(...values) : null,
    }];
  }));
  return {
    valid: reasons.length === 0,
    reasons,
    matchedTurnCount: owned.length,
    unattributedTurnCount: foreign.length,
    completedTurnCount: completed.length,
    groups,
    freshPool,
    // Không trộn resource metrics với số liệu đã lọc theo trace khi workload bị nhiễu.
    resourceMetricsUsable: reasons.length === 0,
    resourceSampleCount: samples.length,
    resourceSummary: reasons.length === 0 ? resourceSummary : null,
    matchedTraceIds: [...ownedIds],
  };
}

export class PerformanceBenchmarkRunner {
  private readonly client: PerformanceClient;
  private readonly controller = new AbortController();

  public constructor(private readonly options: BenchmarkOptions) {
    this.client = new PerformanceClient(join(options.coreHome, "runtime", "launcher-browser.json"));
  }

  public cancel(): void { this.controller.abort(); }

  private async health(): Promise<JsonObject> {
    const response = await fetch(`${this.options.gateway}/healthz`, {
      redirect: "error", signal: AbortSignal.timeout(5000),
    });
    const body = object(await response.json());
    if (!response.ok || body.status !== "ok" || body.accepting_turns !== true
      || typeof body.active_http_turns !== "number" || typeof body.active_browser_turns !== "number") {
      throw new Error("Launcher health check failed");
    }
    return body;
  }

  private async waitForIdle(timeoutMs = 30000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let idlePolls = 0;
    while (Date.now() < deadline) {
      const health = await this.health();
      idlePolls = health.active_http_turns === 0 && health.active_browser_turns === 0 ? idlePolls + 1 : 0;
      if (idlePolls >= 2) return;
      await delay(500);
    }
    throw new Error("Launcher did not become idle");
  }

  private async invoke(label: string, resumeId?: string, ephemeral = false, cancelActive = false): Promise<BenchmarkInvocation> {
    this.controller.signal.throwIfAborted();
    const startedAt = Date.now();
    const events = new CodexBenchmarkEvents();
    let cancelled = false;
    let timedOut = false;
    let spawnFailed = false;
    const child = spawn(this.options.codexBin, buildCodexArgs(this.options.gateway, resumeId, ephemeral, this.options.modelId), {
      shell: false,
      windowsHide: true,
      env: { ...process.env, CODEX_HOME: this.options.codexHome },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const reader = createInterface({ input: child.stdout });
    reader.on("line", line => events.accept(line));
    let exited = false;
    const cancel = () => {
      if (!exited && child.kill("SIGTERM")) cancelled = true;
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      cancel();
    }, this.options.timeoutMs);
    this.controller.signal.addEventListener("abort", cancel, { once: true });
    const exit = new Promise<number | null>(resolveExit => {
      child.once("error", () => { spawnFailed = true; resolveExit(null); });
      child.once("close", code => resolveExit(code));
    }).then(code => { exited = true; return code; });
    let cancelPoll: ReturnType<typeof setInterval> | undefined;
    let checking = false;
    if (cancelActive) {
      cancelPoll = setInterval(async () => {
        if (checking || exited || !events.threadId) return;
        checking = true;
        try {
          const health = await this.health();
          if (!exited && Number(health.active_browser_turns) > 0) cancel();
        } catch {
          // Timeout vẫn giới hạn vòng đời child nếu health không khả dụng.
        } finally { checking = false; }
      }, 500);
    }
    try {
      const exitCode = await exit;
      return {
        label, startedAt, endedAt: Date.now(), threadId: events.threadId,
        exitCode, completed: events.completed, exactReply: events.exactReply,
        cancelled, timedOut, failed: events.failed || spawnFailed,
      };
    } finally {
      clearTimeout(timeout);
      if (cancelPoll) clearInterval(cancelPoll);
      this.controller.signal.removeEventListener("abort", cancel);
      reader.close();
    }
  }

  private async save(name: string, value: unknown): Promise<void> {
    await writeFile(join(this.options.outputDir, name), JSON.stringify(value, null, 2) + "\n", {
      encoding: "utf8", flag: "wx", mode: 0o600,
    });
  }

  public async prepare(): Promise<void> {
    if (!(await stat(join(this.options.codexHome, "config.toml"))).isFile()) throw new Error("CODEX_HOME config.toml is missing");
    if (!(await stat(this.options.codexBin)).isFile()) throw new Error("Codex native executable is missing");
    await stat(join(this.options.coreHome, "diagnostics", "turn-traces"));
    await this.waitForIdle();
    const status = await this.client.list();
    if (status.recordingId || status.storageError) throw new Error("Recording already active or performance storage unavailable");
    await mkdir(this.options.outputDir, { recursive: true, mode: 0o700 });
    // Store giữ tối đa 6 phiên: lưu các baseline hiện có trước khi thêm phiên mới.
    for (const session of status.sessions) {
      const detail = await this.client.get(session.id);
      await this.save(`baseline-${session.id}.json`, detail.session);
    }
  }

  public async run(benchmark: BenchmarkCase): Promise<boolean> {
    this.controller.signal.throwIfAborted();
    await this.waitForIdle();
    const name = `${benchmark}-cli-${randomUUID().slice(0, 8)}`;
    const before = await this.client.status();
    if (before.recordingId || before.storageError) throw new Error("Another recording is active or storage failed");
    const start = await this.client.start(name);
    const id = start.recordingId;
    if (!id || start.activeSession?.name !== name) throw new Error("Recording ownership not established");
    const invocations: BenchmarkInvocation[] = [];
    let executionFailed = start.storageError;
    let cleanupFailed = false;
    let session: unknown = null;
    const invoke = async (label: string, resumeId?: string, ephemeral = false) => {
      const result = await this.invoke(label, resumeId, ephemeral);
      invocations.push(result);
      if (result.exitCode !== 0 || !result.completed || !result.exactReply || result.failed || result.timedOut) {
        executionFailed = true;
      }
      await this.waitForIdle();
      return result;
    };
    try {
      if (executionFailed) throw new Error("Recording storage failed");
      if (benchmark === "B01") {
        await delay(this.options.idleMs, this.controller.signal);
      } else if (benchmark === "B02B") {
        for (let i = 0; i < this.options.count; i++) {
          await invoke(`cold-${i + 1}`, undefined, true);
          if (this.options.gapMs > 0 && i + 1 < this.options.count) {
            await delay(this.options.gapMs, this.controller.signal);
          }
        }
      } else if (benchmark === "B03" || benchmark === "B04") {
        const seed = await invoke("seed");
        if (executionFailed || !seed.threadId) throw new Error("Seed session failed");
        if (benchmark === "B03") {
          for (let i = 0; i < this.options.count; i++) {
            await invoke(`retained-${i + 1}`, seed.threadId);
            if (executionFailed) break;
          }
        } else {
          await invoke("warm-control", seed.threadId);
          if (executionFailed) throw new Error("Warm control failed");
          await delay(this.options.warmGapMs, this.controller.signal);
          await invoke("after-throttling", seed.threadId);
        }
      } else if (benchmark === "B05") {
        for (const concurrency of [2, 4]) {
          const wave = await Promise.allSettled(Array.from({ length: concurrency }, (_, i) =>
            this.invoke(`concurrent-${concurrency}-${i + 1}`, undefined, true)));
          for (const result of wave) {
            if (result.status === "fulfilled") invocations.push(result.value);
            else executionFailed = true;
          }
          await this.waitForIdle();
        }
      } else {
        invocations.push(await this.invoke("cancel-active-turn", undefined, true, true));
      }
    } catch {
      executionFailed = true;
    } finally {
      try { await this.waitForIdle(); } catch { cleanupFailed = true; }
      try {
        const current = await this.client.status();
        // Không dừng recording của người khác. Không thao tác UI/CLI recording song song.
        if (current.recordingId === id) {
          const stopped = await this.client.stop();
          if (stopped.storageError || stopped.recordingId !== null || stopped.session?.id !== id) cleanupFailed = true;
        } else {
          cleanupFailed = true;
        }
        session = (await this.client.get(id)).session;
      } catch { cleanupFailed = true; }
    }
    let traces: TraceMetadata[] = [];
    try {
      traces = await readTraceMetadata(join(this.options.coreHome, "diagnostics", "turn-traces"), start.activeSession.startedAt);
    } catch { executionFailed = true; }
    const evaluation = evaluateRecording(benchmark, session, invocations, traces, {
      providerId: this.options.providerId,
      modelId: this.options.modelId,
    });
    const valid = evaluation.valid === true && !executionFailed && !cleanupFailed && !this.controller.signal.aborted;
    await this.save(`${benchmark}-${id}.json`, {
      benchmark, recordingId: id, providerId: this.options.providerId,
      model: this.options.modelId, reasoningEffort: "low",
      gapSeconds: this.options.gapMs / 1000,
      valid, executionFailed, cleanupFailed, invocations, evaluation, session,
    });
    console.log(JSON.stringify({ benchmark, recordingId: id, valid, executionFailed, cleanupFailed, evaluation }));
    return valid;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      case: { type: "string" },
      provider: { type: "string", default: "chatgpt" },
      model: { type: "string" },
      "codex-bin": { type: "string" },
      "codex-home": { type: "string" },
      "core-home": { type: "string" },
      "output-dir": { type: "string" },
      port: { type: "string", default: "17841" },
      count: { type: "string", default: "5" },
      "gap-seconds": { type: "string", default: "0" },
      "warm-gap-seconds": { type: "string", default: "105" },
      "idle-seconds": { type: "string", default: "60" },
      "timeout-seconds": { type: "string", default: "180" },
      help: { type: "boolean" },
    },
    strict: true,
  });
  if (values.help) {
    console.log("bun run scripts/performance-benchmark.ts --case B01|B02B|B03|B04|B05|B06|all --codex-bin PATH --codex-home PATH [--provider chatgpt|gemini|ai-studio|m365] [--model SLUG] [--core-home PATH] [--count 1..20] [--gap-seconds 0..120] [--output-dir PATH] [--port 17841] [--warm-gap-seconds 105] [--idle-seconds 60] [--timeout-seconds 180]");
    return;
  }
  const selected = values.case;
  if (!selected || (selected !== "all" && !CASES.includes(selected as BenchmarkCase))
    || !values["codex-bin"] || !values["codex-home"]) {
    throw new Error("Required: --case, --codex-bin (native executable), --codex-home. See --help.");
  }
  const target = resolveBenchmarkTarget(values.provider, values.model);
  const bounded = (raw: string | undefined, min: number, max: number): number => {
    const number = Number(raw);
    if (!Number.isInteger(number) || number < min || number > max) throw new Error(`Expected integer in range ${min}..${max}`);
    return number;
  };
  const codexBin = resolve(values["codex-bin"]);
  if (process.platform === "win32" && !codexBin.toLowerCase().endsWith(".exe")) {
    throw new Error("Windows requires the native codex.exe, not a PowerShell or CMD shim");
  }
  const outputDir = resolve(values["output-dir"] ?? join("output", "performance", `${Date.now()}-${randomUUID().slice(0, 8)}`));
  const runner = new PerformanceBenchmarkRunner({
    codexBin, codexHome: resolve(values["codex-home"]),
    coreHome: resolve(values["core-home"] ?? getConfigDir()),
    outputDir, gateway: `http://127.0.0.1:${bounded(values.port, 1, 65535)}`,
    providerId: target.providerId,
    modelId: target.modelId,
    count: bounded(values.count, 1, 20),
    gapMs: bounded(values["gap-seconds"], 0, 120) * 1000,
    idleMs: bounded(values["idle-seconds"], 10, 300) * 1000,
    warmGapMs: bounded(values["warm-gap-seconds"], 100, 600) * 1000,
    timeoutMs: bounded(values["timeout-seconds"], 30, 600) * 1000,
  });
  const onSignal = () => runner.cancel();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await runner.prepare();
    console.log(`Benchmark reports: ${outputDir}`);
    for (const benchmark of selected === "all" ? CASES : [selected as BenchmarkCase]) {
      if (!(await runner.run(benchmark))) {
        process.exitCode = 1;
        break;
      }
    }
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : "Benchmark failed");
    process.exitCode = 1;
  });
}
