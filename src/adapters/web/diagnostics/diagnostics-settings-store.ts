import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../../../config";
import type { DiagnosticsLogSettings } from "./types";

export const DEFAULT_DIAGNOSTICS_LOG_SETTINGS: Readonly<DiagnosticsLogSettings> = {
  version: 1,
  enabled: true,
  maxFileMb: 10,
  retentionDays: 7,
  maxRecordKb: 256,
  updatedAt: null,
};

export function createDefaultDiagnosticsLogSettings(): DiagnosticsLogSettings {
  return { ...DEFAULT_DIAGNOSTICS_LOG_SETTINGS };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function sanitizeDiagnosticsLogSettings(raw: unknown): DiagnosticsLogSettings {
  const defaults = createDefaultDiagnosticsLogSettings();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  const updatedAt =
    typeof obj.updatedAt === "string" && Number.isFinite(Date.parse(obj.updatedAt))
      ? obj.updatedAt
      : null;

  return {
    version: 1,
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : defaults.enabled,
    maxFileMb: clampInt(obj.maxFileMb, defaults.maxFileMb, 1, 100),
    retentionDays: clampInt(obj.retentionDays, defaults.retentionDays, 1, 90),
    maxRecordKb: clampInt(obj.maxRecordKb, defaults.maxRecordKb, 32, 2048),
    updatedAt,
  };
}

export interface DiagnosticsSettingsSnapshot {
  settings: DiagnosticsLogSettings;
  filePath: string;
}

interface CachedFileState {
  filePath: string;
  mtimeMs: number;
  size: number;
  snapshot: DiagnosticsSettingsSnapshot;
}

/**
 * Kho đọc và hot-reload cấu hình lưu trữ Diagnostics từ `<configDir>/diagnostics-settings.json`.
 */
export class DiagnosticsSettingsStore {
  private cache: CachedFileState | null = null;

  constructor(private readonly customFilePath?: string) {}

  public resolveFilePath(): string {
    return (
      this.customFilePath ??
      join(getConfigDir(), "diagnostics-settings.json")
    );
  }

  public getSnapshot(): DiagnosticsSettingsSnapshot {
    const filePath = this.resolveFilePath();
    if (
      !this.customFilePath &&
      !process.env.CODEX_CHATGPT_WEB_HOME?.trim() &&
      (process.env.NODE_ENV === "test" ||
        process.argv.some(
          (arg) => arg === "test" || /\.test\.[cm]?[jt]sx?$/i.test(arg),
        ))
    ) {
      return { settings: createDefaultDiagnosticsLogSettings(), filePath };
    }
    if (!existsSync(filePath)) {
      this.cache = null;
      return { settings: createDefaultDiagnosticsLogSettings(), filePath };
    }

    try {
      const stats = statSync(filePath);
      if (
        this.cache &&
        this.cache.filePath === filePath &&
        this.cache.mtimeMs === stats.mtimeMs &&
        this.cache.size === stats.size
      ) {
        return this.cache.snapshot;
      }

      const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      const settings = sanitizeDiagnosticsLogSettings(raw);
      const snapshot: DiagnosticsSettingsSnapshot = { settings, filePath };
      this.cache = {
        filePath,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        snapshot,
      };
      return snapshot;
    } catch {
      this.cache = null;
      return { settings: createDefaultDiagnosticsLogSettings(), filePath };
    }
  }

  public clearCache(): void {
    this.cache = null;
  }
}

export const diagnosticsSettingsStore = new DiagnosticsSettingsStore();
