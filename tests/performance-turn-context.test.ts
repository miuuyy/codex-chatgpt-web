import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import { PerformanceTurnContext } from "../src/adapters/web/execution/performance-turn-context";

describe("PerformanceTurnContext", () => {
  test("records capability cache telemetry and preserves explicit false values", () => {
    const page = {} as Page;
    const metrics = PerformanceTurnContext.attach(page, performance.now());
    expect(metrics.snapshot().capabilityCache).toBeUndefined();
    metrics.setCapabilityCacheOutcome("miss", "document-guard-rejected");
    metrics.setCapabilityCacheArmed(false);
    metrics.setCapabilityCacheCommitted(false);
    expect(metrics.snapshot()).toMatchObject({
      capabilityCache: "miss",
      capabilityCacheMissReason: "document-guard-rejected",
      capabilityCacheArmed: false,
      capabilityCacheCommitted: false,
    });
    metrics.setCapabilityCacheArmed(true);
    metrics.setCapabilityCacheCommitted(true);
    expect(metrics.snapshot()).toMatchObject({
      capabilityCacheArmed: true,
      capabilityCacheCommitted: true,
    });
    metrics.setCapabilityCacheOutcome("hit");
    expect(metrics.snapshot().capabilityCache).toBe("hit");
    expect(metrics.snapshot().capabilityCacheMissReason).toBeUndefined();
    PerformanceTurnContext.detach(page, metrics);
  });

  test("new lease does not inherit capability cache telemetry from previous lease", () => {
    const page = {} as Page;
    const previous = PerformanceTurnContext.attach(page, performance.now());
    previous.setCapabilityCacheOutcome("miss", "cold-allocation");
    previous.setCapabilityCacheArmed(true);
    previous.setCapabilityCacheCommitted(true);
    previous.addDuration("modelSelectionMs", 500);
    const current = PerformanceTurnContext.attach(page, performance.now());
    expect(current.snapshot()).toEqual({ timings: {} });
    PerformanceTurnContext.detach(page, previous);
    expect(PerformanceTurnContext.get(page)).toBe(current);
    current.setCapabilityCacheOutcome("not-applicable", "unmanaged");
    expect(current.snapshot()).toEqual({
      capabilityCache: "not-applicable",
      capabilityCacheMissReason: "unmanaged",
      timings: {},
    });
    PerformanceTurnContext.detach(page, current);
  });

  test("đo thời gian từng phase và giữ nguyên kết quả hoặc lỗi của worker", async () => {
    const page = {} as Page;
    const metrics = PerformanceTurnContext.attach(page, performance.now());
    expect(await metrics.measure("navigationMs", async () => "ok")).toBe("ok");
    const failure = new Error("worker failed");
    await expect(metrics.measure("providerPreparationMs", async () => {
      throw failure;
    })).rejects.toBe(failure);

    metrics.addDuration("navigationMs", 10);
    metrics.addDuration("navigationMs", -1);
    metrics.addDuration("navigationMs", Number.NaN);
    metrics.setModel("gpt-6.2");
    metrics.setReusedCdp(true);
    metrics.markFirstText();
    expect(metrics.snapshot().timings.timeToFirstTextMs).toBeUndefined();
    metrics.markSubmitted();
    metrics.markFirstText();

    const snapshot = metrics.snapshot();
    expect(snapshot.modelId).toBe("gpt-6.2");
    expect(snapshot.reusedCdp).toBe(true);
    expect(snapshot.timings.navigationMs).toBeGreaterThanOrEqual(10);
    expect(snapshot.timings.providerPreparationMs).toBeGreaterThanOrEqual(0);
    expect(snapshot.timings.timeToSubmitMs).toBeGreaterThanOrEqual(0);
    expect(snapshot.timings.timeToFirstTextMs).toBeGreaterThanOrEqual(0);

    metrics.markSubmitted();
    metrics.markFirstText();
    expect(metrics.snapshot()).toEqual(snapshot);
    PerformanceTurnContext.detach(page, metrics);
    expect(PerformanceTurnContext.get(page)).toBeUndefined();
  });

  test("reuse cùng Page tạo context mới và cleanup cũ không xóa context mới", () => {
    const page = {} as Page;
    const previous = PerformanceTurnContext.attach(page, performance.now());
    previous.addDuration("navigationMs", 100);
    const current = PerformanceTurnContext.attach(page, performance.now());
    expect(current.snapshot().timings).toEqual({});
    PerformanceTurnContext.detach(page, previous);
    expect(PerformanceTurnContext.get(page)).toBe(current);
    PerformanceTurnContext.detach(page, current);
    expect(PerformanceTurnContext.get(page)).toBeUndefined();
  });
});
