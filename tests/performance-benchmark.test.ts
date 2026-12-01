import { describe, expect, test } from "bun:test";
import {
  buildCodexArgs,
  CodexBenchmarkEvents,
  DEFAULT_MODEL_BY_PROVIDER,
  evaluateRecording,
  resolveBenchmarkTarget,
  type BenchmarkInvocation,
} from "../scripts/performance-benchmark";

const gateway = "http://127.0.0.1:17841";
const threadId = "01a22ab9-0307-7892-aeba-0e8d056669e9";

function invocation(label: string, startedAt: number, endedAt: number): BenchmarkInvocation {
  return {
    label, startedAt, endedAt, threadId,
    exitCode: 0, completed: true, exactReply: true,
    cancelled: false, timedOut: false, failed: false,
  };
}

function turn(traceId: string, allocation: string, tabId = "tab-a") {
  return {
    traceId, allocation, tabId,
    providerId: "chatgpt",
    modelId: "chatgpt/gpt-6.2",
    profileId: "profile-a",
    status: "completed",
    timings: { acquireMs: allocation === "cold" ? 2000 : 5, totalMs: 25000 },
  };
}

function session(turns: unknown[], tabEvents: unknown[] = []) {
  return {
    interrupted: false,
    endedAt: 200000,
    dropped: { turns: 0, samples: 0, tabEvents: 0 },
    turns,
    tabEvents,
    samples: [{ runningTabs: 0 }, { runningTabs: 0 }],
  };
}

describe("PerformanceBenchmarkRunner", () => {
  test("cold invocation giữ sandbox read-only, route local và ephemeral", () => {
    const args = buildCodexArgs(gateway, undefined, true);
    expect(args).toContain("--sandbox");
    expect(args).toContain("read-only");
    expect(args).toContain("--ephemeral");
    expect(args).toContain("--json");
    expect(args).toContain('openai_base_url="http://127.0.0.1:17841/v1"');
    expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
  });

  test("resume sử dụng thread ID chính xác và không dùng ephemeral", () => {
    const args = buildCodexArgs(gateway, threadId);
    expect(args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(args).toContain(threadId);
    expect(args).toContain('sandbox_mode="read-only"');
    expect(args).not.toContain("--last");
    expect(args).not.toContain("--ephemeral");
    expect(() => buildCodexArgs(gateway, threadId, true)).toThrow();
  });

  test("JSONL xác nhận thread, phản hồi chính xác và turn completed", () => {
    const events = new CodexBenchmarkEvents();
    events.accept("non-JSON warning");
    events.accept(JSON.stringify({ type: "thread.started", thread_id: threadId }));
    events.accept(JSON.stringify({
      type: "item.completed", item: { type: "agent_message", text: "OK\n" },
    }));
    events.accept(JSON.stringify({ type: "turn.completed" }));
    expect(events.threadId).toBe(threadId);
    expect(events.completed).toBe(true);
    expect(events.exactReply).toBe(true);
    expect(events.failed).toBe(false);
  });

  test("JSONL không coi câu chứa OK hoặc turn.failed là thành công", () => {
    const events = new CodexBenchmarkEvents();
    events.accept(JSON.stringify({
      type: "item.completed", item: { type: "agent_message", text: "OK, đã xong" },
    }));
    events.accept(JSON.stringify({ type: "turn.failed" }));
    expect(events.exactReply).toBe(false);
    expect(events.failed).toBe(true);
    expect(events.completed).toBe(false);
  });

  test("B03 xác nhận cùng thread, cùng tab và retained allocation", () => {
    const calls = [invocation("seed", 1000, 5000), invocation("reuse", 10000, 15000)];
    const traces = [
      { threadId, traceId: "trace-a", capturedAt: 2000 },
      { threadId, traceId: "trace-b", capturedAt: 11000 },
    ];
    const result = evaluateRecording("B03", session([
      turn("trace-a", "cold"), turn("trace-b", "retained"),
    ]), calls, traces);
    expect(result.valid).toBe(true);
    expect(result.matchedTurnCount).toBe(2);
    expect(result.unattributedTurnCount).toBe(0);
  });

  test("B03 correlates adjacent invocations with a 500ms gap", () => {
    const result = evaluateRecording("B03", session([
      turn("trace-a", "cold"),
      turn("trace-b", "retained"),
      turn("trace-c", "retained"),
    ]), [
      invocation("seed", 1000, 5000),
      invocation("retained-1", 5500, 9500),
      invocation("retained-2", 10000, 14000),
    ], [
      { threadId, traceId: "trace-a", capturedAt: 2000 },
      { threadId, traceId: "trace-b", capturedAt: 5785 },
      { threadId, traceId: "trace-c", capturedAt: 10258 },
    ]);

    expect(result.valid).toBe(true);
    expect(result.reasons).toEqual([]);
    expect(result.matchedTurnCount).toBe(3);
    expect(result.unattributedTurnCount).toBe(0);
  });

  test("B03 rejects a trace outside invocation windows", () => {
    const result = evaluateRecording("B03", session([
      turn("trace-a", "cold"),
      turn("trace-b", "retained"),
    ]), [
      invocation("seed", 1000, 5000),
      invocation("retained-1", 5500, 9500),
    ], [
      { threadId, traceId: "trace-a", capturedAt: 2000 },
      { threadId, traceId: "trace-b", capturedAt: 5250 },
    ]);

    expect(result.valid).toBe(false);
    expect(result.reasons).toContain("unattributed_browser_turns");
    expect(result.unattributedTurnCount).toBe(1);
  });

  test("B03 rejects ambiguous trace ownership", () => {
    const result = evaluateRecording("B03", session([
      turn("trace-a", "cold"),
      turn("trace-b", "retained"),
    ]), [
      invocation("seed", 1000, 5000),
      invocation("retained-1", 4500, 9500),
    ], [
      { threadId, traceId: "trace-a", capturedAt: 2000 },
      { threadId, traceId: "trace-b", capturedAt: 4750 },
    ]);

    expect(result.valid).toBe(false);
    expect(result.reasons).toContain("unattributed_browser_turns");
    expect(result.unattributedTurnCount).toBe(1);
  });

  test("B03 không hợp lệ nếu retained allocation sử dụng tab khác", () => {
    const result = evaluateRecording("B03", session([
      turn("trace-a", "cold"), turn("trace-b", "retained", "tab-b"),
    ]), [invocation("seed", 1000, 5000), invocation("reuse", 10000, 15000)], [
      { threadId, traceId: "trace-a", capturedAt: 2000 },
      { threadId, traceId: "trace-b", capturedAt: 11000 },
    ]);
    expect(result.valid).toBe(false);
    expect(result.reasons).toContain("same_tab_retained_reuse_not_verified");
  });

  test("B03 phân biệt cache hit, miss và lượt chưa có telemetry", () => {
    const calls = [
      invocation("seed", 1000, 5000),
      invocation("reuse-1", 10000, 15000),
      invocation("reuse-2", 20000, 25000),
      invocation("reuse-3", 30000, 35000),
    ];
    const traces = [
      { threadId, traceId: "trace-a", capturedAt: 2000 },
      { threadId, traceId: "trace-b", capturedAt: 11000 },
      { threadId, traceId: "trace-c", capturedAt: 21000 },
      { threadId, traceId: "trace-d", capturedAt: 31000 },
    ];
    const result = evaluateRecording("B03", session([
      {
        ...turn("trace-a", "cold"),
        capabilityCache: "miss",
        capabilityCacheMissReason: "cold-allocation",
        capabilityCacheArmed: true,
        capabilityCacheCommitted: true,
        timings: { modelSelectionMs: 500, providerPreparationMs: 800 },
      },
      {
        ...turn("trace-b", "retained"),
        capabilityCache: "hit",
        capabilityCacheCommitted: true,
        timings: { modelSelectionMs: 8, providerPreparationMs: 120 },
      },
      {
        ...turn("trace-c", "retained"),
        capabilityCache: "miss",
        capabilityCacheMissReason: "document-guard-rejected",
        capabilityCacheArmed: false,
        capabilityCacheCommitted: false,
        timings: { modelSelectionMs: 400, providerPreparationMs: 700 },
      },
      turn("trace-d", "retained"),
    ]), calls, traces);
    expect(result.valid).toBe(true);
    expect(result.groups).toMatchObject([
      {
        allocation: "cold",
        medianModelSelectionMs: 500,
        capabilityCache: {
          hits: 0,
          misses: 1,
          hitRate: 0,
          armed: 1,
          committed: 1,
          missReasons: { "cold-allocation": 1 },
        },
      },
      {
        allocation: "retained",
        medianModelSelectionMs: 8,
        p95ModelSelectionMs: 400,
        capabilityCache: {
          hits: 1,
          misses: 1,
          notApplicable: 0,
          unreported: 1,
          hitRate: 0.5,
          armFailed: 1,
          committed: 1,
          commitFailed: 1,
          missReasons: { "document-guard-rejected": 1 },
        },
      },
    ]);
  });

  test("B04 cần throttled event của đúng tab giữa warm control và resume", () => {
    const calls = [
      invocation("seed", 1000, 5000),
      invocation("warm-control", 10000, 15000),
      invocation("after-throttling", 120000, 130000),
    ];
    const traces = [
      { threadId, traceId: "trace-a", capturedAt: 2000 },
      { threadId, traceId: "trace-b", capturedAt: 11000 },
      { threadId, traceId: "trace-c", capturedAt: 121000 },
    ];
    const turns = [
      turn("trace-a", "cold"), turn("trace-b", "retained"), turn("trace-c", "retained"),
    ];
    const valid = evaluateRecording("B04", session(turns, [
      { event: "throttled", tabId: "tab-a", timestamp: 105000 },
    ]), calls, traces);
    expect(valid.valid).toBe(true);
    const invalid = evaluateRecording("B04", session(turns, [
      { event: "throttled", tabId: "other-tab", timestamp: 105000 },
    ]), calls, traces);
    expect(invalid.valid).toBe(false);
    expect(invalid.reasons).toContain("throttled_event_not_verified");
  });

  test("không trộn browser turn của conversation điều khiển vào benchmark", () => {
    const result = evaluateRecording("B02B", session([
      turn("trace-a", "cold"), turn("foreign-trace", "retained"),
    ]), [invocation("cold", 1000, 5000)], [
      { threadId, traceId: "trace-a", capturedAt: 2000 },
      { threadId: "controller-thread", traceId: "foreign-trace", capturedAt: 3000 },
    ]);
    expect(result.valid).toBe(false);
    expect(result.matchedTurnCount).toBe(1);
    expect(result.unattributedTurnCount).toBe(1);
    expect(result.resourceMetricsUsable).toBe(false);
    expect(result.reasons).toContain("unattributed_browser_turns");
  });

  test("B01 chỉ hợp lệ khi không có browser workload", () => {
    expect(evaluateRecording("B01", session([]), [], []).valid).toBe(true);
    expect(evaluateRecording("B01", session([turn("foreign", "cold")]), [], []).valid).toBe(false);
  });

  test("B06 yêu cầu CLI cancellation và aborted browser turn", () => {
    const call = {
      ...invocation("cancel", 1000, 5000),
      cancelled: true, completed: false, exactReply: false, exitCode: null,
    };
    const traces = [{ threadId, traceId: "trace-a", capturedAt: 2000 }];
    const result = evaluateRecording("B06", session([
      { ...turn("trace-a", "cold"), status: "aborted" },
    ]), [call], traces);
    expect(result.valid).toBe(true);
    const earlyAbort = evaluateRecording("B06", session([
      {
        traceId: "trace-a",
        providerId: "chatgpt",
        profileId: "default",
        allocation: "unknown",
        status: "aborted",
        timings: { acquireMs: 280, totalMs: 280 },
      },
    ]), [call], traces);
    expect(earlyAbort.valid).toBe(true);
    const wrongModelAbort = evaluateRecording("B06", session([
      { ...turn("trace-a", "cold"), modelId: "gemini/other", status: "aborted" },
    ]), [call], traces);
    expect(wrongModelAbort.valid).toBe(false);
    expect(wrongModelAbort.reasons).toContain("unexpected_provider_or_model");
    const invalid = evaluateRecording("B06", session([
      turn("trace-a", "cold"),
    ]), [call], traces);
    expect(invalid.valid).toBe(false);
    expect(invalid.reasons).toContain("cancellation_not_verified");
    const timeout = evaluateRecording("B06", session([
      { ...turn("trace-a", "cold"), status: "aborted" },
    ]), [{ ...call, timedOut: true }], traces);
    expect(timeout.valid).toBe(false);
    expect(timeout.reasons).toContain("cancellation_not_verified");
  });

  test("B05 chỉ hợp lệ khi quan sát được ít nhất hai browser tab chạy đồng thời", () => {
    const otherThread = "01a22ab9-0307-7892-aeba-0e8d056669e8";
    const calls = [
      invocation("concurrent-1", 1000, 5000),
      { ...invocation("concurrent-2", 1000, 5000), threadId: otherThread },
    ];
    const traces = [
      { threadId, traceId: "trace-a", capturedAt: 2000 },
      { threadId: otherThread, traceId: "trace-b", capturedAt: 2100 },
    ];
    const data = session([turn("trace-a", "cold"), turn("trace-b", "cold", "tab-b")]);
    const invalid = evaluateRecording("B05", data, calls, traces);
    expect(invalid.valid).toBe(false);
    expect(invalid.reasons).toContain("concurrent_browser_workload_not_verified");
    expect(invalid.resourceSummary).toBeNull();
    const valid = evaluateRecording("B05", {
      ...data,
      samples: [{ runningTabs: 0 }, { runningTabs: 2 }, { runningTabs: 0 }],
    }, calls, traces);
    expect(valid.valid).toBe(true);
    expect(valid.resourceSummary).toBeDefined();
  });

  test("resource summary không biến metric bị thiếu thành số 0", () => {
    const result = evaluateRecording("B01", {
      ...session([]),
      samples: [
        { runningTabs: 0, cpuPercent: 2, workingSetKb: 1000 },
        { runningTabs: 0, cpuPercent: 4 },
      ],
    }, [], []);
    expect(result.valid).toBe(true);
    expect(result.resourceSummary).toMatchObject({
      cpuPercent: { count: 2, mean: 3, p95: 4, max: 4 },
      workingSetKb: { count: 1, mean: 1000, p95: 1000, max: 1000 },
      rendererWorkingSetKb: { count: 0, mean: null, p95: null, max: null },
    });
  });

  test("recording bị gián đoạn hoặc dropped records không được đánh dấu hợp lệ", () => {
    const result = evaluateRecording("B01", {
      ...session([]),
      interrupted: true,
      dropped: { samples: 1, turns: 0, tabEvents: 0 },
    }, [], []);
    expect(result.valid).toBe(false);
    expect(result.reasons).toContain("recording_not_closed");
    expect(result.reasons).toContain("records_dropped");
  });

  test("B02B và B05 tính freshPool.hitRate, groups fresh_pool và chấp nhận fresh_pool seed trong B03", () => {
    const otherThread = "01a22ab9-0307-7892-aeba-0e8d056669e8";
    const b02bResult = evaluateRecording("B02B", session([
      { ...turn("trace-cold", "cold"), acquisitionKind: "cold", conversationIntent: "new" },
      {
        ...turn("trace-fresh", "fresh_pool", "tab-b"),
        acquisitionKind: "fresh_pool",
        conversationIntent: "new",
        timings: { acquireMs: 120, totalMs: 12000 },
      },
    ]), [
      invocation("cold-1", 1000, 5000),
      { ...invocation("cold-2", 10000, 15000), threadId: otherThread },
    ], [
      { threadId, traceId: "trace-cold", capturedAt: 2000, acquisitionKind: "cold" },
      { threadId: otherThread, traceId: "trace-fresh", capturedAt: 11000, acquisitionKind: "fresh_pool" },
    ]);
    expect(b02bResult.valid).toBe(true);
    expect(b02bResult.freshPool).toMatchObject({
      hits: 1,
      coldFallbacks: 1,
      eligibleNewTurns: 2,
      hitRate: 0.5,
      medianAcquireMs: 120,
      medianTotalMs: 12000,
    });
    expect(b02bResult.groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ allocation: "fresh_pool", count: 1, medianAcquireMs: 120 }),
      ]),
    );

    const b05Result = evaluateRecording("B05", {
      ...session([
        { ...turn("trace-a", "fresh_pool", "tab-a"), acquisitionKind: "fresh_pool", conversationIntent: "new" },
        { ...turn("trace-b", "fresh_pool", "tab-b"), acquisitionKind: "fresh_pool", conversationIntent: "new" },
      ]),
      samples: [{ runningTabs: 0 }, { runningTabs: 2, preloadedTabs: 1 }],
    }, [
      invocation("concurrent-1", 1000, 5000),
      { ...invocation("concurrent-2", 1000, 5000), threadId: otherThread },
    ], [
      { threadId, traceId: "trace-a", capturedAt: 2000 },
      { threadId: otherThread, traceId: "trace-b", capturedAt: 2100 },
    ]);
    expect(b05Result.valid).toBe(true);
    expect(b05Result.freshPool).toMatchObject({ hits: 2, coldFallbacks: 0, hitRate: 1 });
    expect((b05Result.resourceSummary as Record<string, unknown>).preloadedTabs).toMatchObject({ max: 1 });

    const b03FreshSeed = evaluateRecording("B03", session([
      { ...turn("trace-seed", "fresh_pool", "tab-a"), acquisitionKind: "fresh_pool", conversationIntent: "new" },
      { ...turn("trace-reuse", "retained", "tab-a"), acquisitionKind: "retained", conversationIntent: "resume" },
    ]), [
      invocation("seed", 1000, 5000),
      invocation("retained-1", 10000, 15000),
    ], [
      { threadId, traceId: "trace-seed", capturedAt: 2000 },
      { threadId, traceId: "trace-reuse", capturedAt: 11000 },
    ]);
    expect(b03FreshSeed.valid).toBe(true);
    expect(b03FreshSeed.freshPool).toMatchObject({ hits: 1, coldFallbacks: 0, eligibleNewTurns: 1, hitRate: 1 });
  });

  test("hỗ trợ đa adapter, model mặc định/tùy chỉnh và đếm freshPool lifecycle events", () => {
    expect(resolveBenchmarkTarget()).toEqual({
      providerId: "chatgpt",
      modelId: DEFAULT_MODEL_BY_PROVIDER.chatgpt,
    });
    expect(resolveBenchmarkTarget("gemini")).toEqual({
      providerId: "gemini",
      modelId: DEFAULT_MODEL_BY_PROVIDER.gemini,
    });
    expect(resolveBenchmarkTarget("ai-studio", "ai-studio/gemini-2.5-pro")).toEqual({
      providerId: "ai-studio",
      modelId: "ai-studio/gemini-2.5-pro",
    });
    expect(resolveBenchmarkTarget("m365")).toEqual({
      providerId: "m365",
      modelId: DEFAULT_MODEL_BY_PROVIDER.m365,
    });
    expect(() => resolveBenchmarkTarget("unknown-provider")).toThrow("Unsupported provider");

    const geminiArgs = buildCodexArgs(gateway, undefined, true, "gemini/4-neon");
    expect(geminiArgs).toContain("gemini/4-neon");

    const otherThread = "01a22ab9-0307-7892-aeba-0e8d056669e8";
    const geminiResult = evaluateRecording("B02B", session([
      {
        traceId: "trace-gem-1",
        allocation: "cold",
        acquisitionKind: "cold",
        conversationIntent: "new",
        tabId: "tab-1",
        providerId: "gemini",
        modelId: "gemini/4-neon",
        profileId: "default",
        status: "completed",
        timings: { acquireMs: 1800, totalMs: 15000 },
      },
      {
        traceId: "trace-gem-2",
        allocation: "fresh_pool",
        acquisitionKind: "fresh_pool",
        conversationIntent: "new",
        tabId: "tab-2",
        providerId: "gemini",
        modelId: "gemini/4-neon",
        profileId: "default",
        status: "completed",
        timings: { acquireMs: 35, totalMs: 11000 },
      },
    ], [
      { event: "fresh_prewarm_ready", providerId: "gemini", timings: { freshPrewarmMs: 4200 } },
      { event: "fresh_prewarm_ready", providerId: "gemini", timings: { freshPrewarmMs: 3800 } },
      { event: "fresh_expired", providerId: "gemini" },
      { event: "fresh_prewarm_failed", providerId: "gemini" },
      { event: "fresh_prewarm_skipped", providerId: "gemini" },
    ]), [
      invocation("cold-1", 1000, 5000),
      { ...invocation("cold-2", 20000, 25000), threadId: otherThread },
    ], [
      { threadId, traceId: "trace-gem-1", capturedAt: 2000, acquisitionKind: "cold" },
      { threadId: otherThread, traceId: "trace-gem-2", capturedAt: 21000, acquisitionKind: "fresh_pool" },
    ], { providerId: "gemini", modelId: "gemini/4-neon" });

    expect(geminiResult.valid).toBe(true);
    expect(geminiResult.freshPool).toMatchObject({
      hits: 1,
      coldFallbacks: 1,
      hitRate: 0.5,
      unusedExpired: 1,
      prewarmReady: 2,
      prewarmFailed: 1,
      prewarmSkipped: 1,
      medianPrewarmMs: 3800,
    });

    const mismatch = evaluateRecording("B02B", session([
      turn("trace-wrong", "cold"),
    ]), [invocation("cold-1", 1000, 5000)], [
      { threadId, traceId: "trace-wrong", capturedAt: 2000 },
    ], { providerId: "m365", modelId: DEFAULT_MODEL_BY_PROVIDER.m365 });
    expect(mismatch.valid).toBe(false);
    expect(mismatch.reasons).toContain("unexpected_provider_or_model");
  });
});
