"use strict";

/**
 * Thu thập tài nguyên Electron và trạng thái tab hiện tại.
 *
 * Chỉ đọc metadata có sẵn trong Main Process, không truy vấn DOM,
 * không mở kết nối CDP và không đánh thức renderer đang nghỉ.
 */
class PerformanceResourceCollector {
  constructor({ app, getBrowserHost, maxTabs }) {
    this.app = app;
    this.getBrowserHost = getBrowserHost;
    this.maxTabs = maxTabs;
  }

  collect() {
    return {
      timestamp: Date.now(),
      ...this.collectProcessMetrics(),
      ...this.collectBrowserMetrics(),
    };
  }

  collectProcessMetrics() {
    let metrics;
    try {
      metrics = this.app.getAppMetrics();
    } catch {
      return {};
    }

    if (!Array.isArray(metrics)) return {};

    let cpuPercent = 0;
    let workingSetKb = 0;
    let rendererWorkingSetKb = 0;
    let rendererCount = 0;
    let hasCpu = false;
    let hasMemory = false;
    let hasRendererMemory = false;

    for (const processMetric of metrics) {
      const cpu = processMetric.cpu?.percentCPUUsage;
      const memory = processMetric.memory?.workingSetSize;
      const isRenderer = processMetric.type === "Tab"
        || processMetric.type === "Renderer";

      if (Number.isFinite(cpu) && cpu >= 0) {
        cpuPercent += cpu;
        hasCpu = true;
      }
      if (Number.isFinite(memory) && memory >= 0) {
        workingSetKb += memory;
        hasMemory = true;
        if (isRenderer) {
          rendererWorkingSetKb += memory;
          hasRendererMemory = true;
        }
      }
      if (isRenderer) rendererCount += 1;
    }

    return {
      processCount: metrics.length,
      rendererCount,
      ...(hasCpu ? { cpuPercent } : {}),
      ...(hasMemory ? { workingSetKb } : {}),
      ...(hasRendererMemory || rendererCount === 0 ? { rendererWorkingSetKb } : {}),
    };
  }

  collectBrowserMetrics() {
    const host = this.getBrowserHost();
    if (!host) return {};

    const tabs = [...(host.turnTabs?.values() ?? [])];
    const scheduler = host.turnTabManager?.scheduler;

    let runningTabs = 0;
    let retainedTabs = 0;
    let warmTabs = 0;
    let preloadedTabs = 0;

    for (const tab of tabs) {
      if (tab.status === "running") runningTabs += 1;
      if (tab.status === "ready") {
        retainedTabs += 1;
        if (tab.warmGraceActive === true) warmTabs += 1;
      }
      if (tab.status === "preloaded") preloadedTabs += 1;
    }
    preloadedTabs += host.turnTabManager?.freshSurfacePool?.count?.() ?? 0;

    let pendingKeyWaiters = 0;
    let pendingSlotWaiters = 0;
    if (scheduler) {
      for (const waiters of scheduler.keyWaiters.values()) {
        pendingKeyWaiters += waiters.length;
      }
      pendingSlotWaiters = scheduler.pendingSlotCount();
    }

    return {
      runningTabs,
      retainedTabs,
      warmTabs,
      preloadedTabs,
      primaryViews: host.primaryViewManager?.values().length ?? 0,
      pendingKeyWaiters,
      pendingSlotWaiters,
      ...(Number.isFinite(this.maxTabs) ? { maxTabs: this.maxTabs } : {}),
    };
  }
}

module.exports = { PerformanceResourceCollector };
