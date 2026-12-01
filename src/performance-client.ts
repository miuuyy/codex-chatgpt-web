import { join } from "node:path";
import { getConfigDir } from "./config";
import { readLauncherBrowserHostDescriptor } from "./launcher-browser-host";

export interface PerformanceSessionSummary {
  id: string;
  name: string;
  startedAt: number;
  endedAt: number | null;
  interrupted: boolean;
  sampleCount: number;
  turnCount: number;
  tabEventCount: number;
}

export interface PerformanceStatus {
  recordingId: string | null;
  storageError: boolean;
  sampleIntervalMs: number;
  activeSession: PerformanceSessionSummary | null;
}

interface PerformanceSessionList extends PerformanceStatus {
  sessions: PerformanceSessionSummary[];
}

interface PerformanceMutationResult extends PerformanceStatus {
  session: PerformanceSessionSummary | null;
}

/**
 * CLI chỉ điều khiển PerformanceStore của Electron đang chạy.
 * Không mở CDP, không tạo store mới và không ghi trực tiếp history file.
 */
export class PerformanceClient {
  constructor(
    private readonly descriptorPath = join(getConfigDir(), "runtime", "launcher-browser.json"),
    private readonly timeoutMs = 15_000,
  ) {}

  private async request<T extends PerformanceStatus>(
    route: string,
    method: "GET" | "POST" = "GET",
    payload?: Record<string, unknown>,
  ): Promise<T> {
    const descriptor = readLauncherBrowserHostDescriptor(this.descriptorPath);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(`${descriptor.control.endpoint}/v1/performance/${route}`, {
        method,
        redirect: "error",
        headers: {
          authorization: `Bearer ${descriptor.control.token}`,
          accept: "application/json",
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify(payload ?? {}) } : {}),
        signal: controller.signal,
      });
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok) {
        const detail = typeof body?.error === "string" && /^[a-z_]{1,80}$/.test(body.error)
          ? `: ${body.error}`
          : "";
        throw new Error(`HTTP ${response.status}${detail}`);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)
        || !(body.recordingId === null || typeof body.recordingId === "string")
        || typeof body.storageError !== "boolean"
        || typeof body.sampleIntervalMs !== "number") {
        throw new Error("Invalid performance control response");
      }
      return body as unknown as T;
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error("Performance control request timed out; check status before retrying");
      }
      throw new Error(
        `Launcher performance control failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  public start(name?: string): Promise<PerformanceMutationResult> {
    if (name !== undefined && (!name.trim() || name.length > 100)) {
      throw new Error("Recording name must contain 1 to 100 characters");
    }
    return this.request("start", "POST", name === undefined ? {} : { name: name.trim() });
  }

  public stop(): Promise<PerformanceMutationResult> {
    return this.request("stop", "POST", {});
  }

  public status(): Promise<PerformanceStatus> {
    return this.request("status");
  }

  public async list(): Promise<PerformanceSessionList> {
    const result = await this.request<PerformanceSessionList>("sessions");
    if (!Array.isArray(result.sessions)) {
      throw new Error("Invalid performance session list");
    }
    return result;
  }

  public async get(selector: string): Promise<PerformanceStatus & { session: unknown }> {
    if (!selector.trim()) throw new Error("Session ID or name is required");
    const { sessions } = await this.list();
    const byId = sessions.find(session => session.id === selector);
    const matches = byId ? [byId] : sessions.filter(session => session.name === selector);
    if (matches.length === 0) {
      throw new Error("Performance session not found");
    }
    if (matches.length > 1) {
      throw new Error("Multiple sessions have this name; use the exact session ID from performance list");
    }
    return this.request(`sessions/${encodeURIComponent(matches[0].id)}`);
  }
}
