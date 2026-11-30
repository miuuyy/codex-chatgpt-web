import type { Page } from "playwright-core";

export type CapabilityCacheOutcome = "hit" | "miss" | "not-applicable";

export type CapabilityCacheMissReason =
  | "cold-allocation"
  | "missing-conversation"
  | "effort-mismatch"
  | "document-guard-rejected"
  | "picker-unavailable"
  | "picker-disabled"
  | "unmanaged";

export interface TurnPerformanceMetadata {
  modelId?: string;
  reusedCdp?: boolean;
  capabilityCache?: CapabilityCacheOutcome;
  capabilityCacheMissReason?: CapabilityCacheMissReason;
  capabilityCacheArmed?: boolean;
  capabilityCacheCommitted?: boolean;
  timings: Record<string, number>;
}

/**
 * Context đo lường gắn với Playwright Page của một Launcher lease.
 * Không lưu prompt, response, URL hoặc thông tin xác thực.
 *
 * WeakMap tránh giữ Page sống sau khi browser connection được giải phóng.
 * Mỗi lease tạo context mới để không lẫn metric giữa các lượt reuse.
 */
export class PerformanceTurnContext {
  private static readonly contexts = new WeakMap<Page, PerformanceTurnContext>();
  private readonly timings: Record<string, number> = {};
  private firstSubmissionRecorded = false;
  private firstTextRecorded = false;
  private submittedAt: number | undefined;
  private modelId: string | undefined;
  private reusedCdp: boolean | undefined;
  private capabilityCache: CapabilityCacheOutcome | undefined;
  private capabilityCacheMissReason: CapabilityCacheMissReason | undefined;
  private capabilityCacheArmed: boolean | undefined;
  private capabilityCacheCommitted: boolean | undefined;

  private constructor(private readonly startedAt: number) {}

  public static attach(page: Page, startedAt: number): PerformanceTurnContext {
    const context = new PerformanceTurnContext(startedAt);
    this.contexts.set(page, context);
    return context;
  }

  public static get(page: Page): PerformanceTurnContext | undefined {
    return this.contexts.get(page);
  }

  public static detach(page: Page, expected?: PerformanceTurnContext): void {
    if (expected && this.contexts.get(page) === expected) {
      this.contexts.delete(page);
    }
  }

  public setModel(modelId: string | undefined): void {
    if (modelId) this.modelId = modelId;
  }

  public setReusedCdp(value: boolean | undefined): void {
    if (typeof value === "boolean") this.reusedCdp = value;
  }

  public setCapabilityCacheOutcome(
    outcome: CapabilityCacheOutcome,
    reason?: CapabilityCacheMissReason,
  ): void {
    this.capabilityCache = outcome;
    this.capabilityCacheMissReason = outcome === "hit" ? undefined : reason;
  }

  public setCapabilityCacheArmed(value: boolean): void {
    this.capabilityCacheArmed = value;
  }

  public setCapabilityCacheCommitted(value: boolean): void {
    this.capabilityCacheCommitted = value;
  }

  public addDuration(field: string, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    this.timings[field] = (this.timings[field] ?? 0) + durationMs;
  }

  public async measure<T>(field: string, operation: () => Promise<T>): Promise<T> {
    const startedAt = performance.now();
    try {
      return await operation();
    } finally {
      this.addDuration(field, performance.now() - startedAt);
    }
  }

  public markSubmitted(): void {
    const now = performance.now();
    if (!this.firstSubmissionRecorded) {
      this.firstSubmissionRecorded = true;
      this.submittedAt = now;
      this.timings.timeToSubmitMs = Math.max(0, now - this.startedAt);
    }
  }

  public markFirstText(): void {
    if (this.firstTextRecorded || this.submittedAt === undefined) return;
    this.firstTextRecorded = true;
    this.timings.timeToFirstTextMs = Math.max(0, performance.now() - this.submittedAt);
  }

  public snapshot(): TurnPerformanceMetadata {
    return {
      ...(this.modelId ? { modelId: this.modelId } : {}),
      ...(this.reusedCdp !== undefined ? { reusedCdp: this.reusedCdp } : {}),
      ...(this.capabilityCache !== undefined ? { capabilityCache: this.capabilityCache } : {}),
      ...(this.capabilityCacheMissReason !== undefined
        ? { capabilityCacheMissReason: this.capabilityCacheMissReason } : {}),
      ...(this.capabilityCacheArmed !== undefined
        ? { capabilityCacheArmed: this.capabilityCacheArmed } : {}),
      ...(this.capabilityCacheCommitted !== undefined
        ? { capabilityCacheCommitted: this.capabilityCacheCommitted } : {}),
      timings: { ...this.timings },
    };
  }
}
