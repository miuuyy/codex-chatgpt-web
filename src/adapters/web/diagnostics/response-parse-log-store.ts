import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getConfigDir } from "../../../config";
import type { StrictWebResponseResult } from "../protocol/strict-response-parser";
import { diagnosticsSettingsStore } from "./diagnostics-settings-store";
import type {
  DiagnosticsEventCategory,
  DiagnosticsSeverity,
  DiagnosticsSettingsReader,
  ResponseParseLogContext,
  ResponseParseLogRecord,
  ResponseParseLogSnapshot,
  ResponseParseLogStoreOptions,
  ResponseParseResultKind,
  ResponseParseSource,
  RuntimeDiagnosticEventInput,
} from "./types";

export type {
  DiagnosticsEventCategory,
  DiagnosticsSeverity,
  ResponseParseLogContext,
  ResponseParseLogRecord,
  ResponseParseLogSnapshot,
  ResponseParseLogStoreOptions,
  ResponseParseResultKind,
  ResponseParseSource,
  RuntimeDiagnosticEventInput,
};

const DEFAULT_PREVIEW_LENGTH = 500;
const DEFAULT_LIST_LIMIT = 500;
const MB_BYTES = 1024 * 1024;
const KB_BYTES = 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

function isTestProcess(): boolean {
  return (
    process.env.NODE_ENV === "test" ||
    process.argv.some(
      arg => arg === "test" || /\.test\.[cm]?[jt]sx?$/i.test(arg),
    )
  );
}

function clipText(
  text: string | undefined,
  maxBytes: number,
): { value?: string; truncated: boolean } {
  if (text === undefined) return { truncated: false };
  const byteLength = Buffer.byteLength(text, "utf8");
  if (byteLength <= maxBytes) {
    return { value: text, truncated: false };
  }
  const clipped = Buffer.from(text, "utf8")
    .subarray(0, maxBytes)
    .toString("utf8");
  return {
    value: `${clipped}\n[truncated ${byteLength - maxBytes} bytes]`,
    truncated: true,
  };
}

function parseLine(line: string): ResponseParseLogRecord | null {
  try {
    const parsed = JSON.parse(line) as ResponseParseLogRecord;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.id !== "string" ||
      typeof parsed.timestamp !== "string" ||
      typeof parsed.providerId !== "string"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Lưu chỉ mục chẩn đoán parse dưới dạng JSONL.
 *
 * Parser vẫn là pure function; tầng orchestration gọi record() sau khi parse
 * để bổ sung provider/trace/attempt mà bản thân parser không biết.
 */
export class ResponseParseLogStore {
  private readonly customFilePath?: string;
  private readonly explicitMaxFileBytes?: number;
  private readonly explicitMaxRecordBytes?: number;
  private readonly explicitRetentionMs?: number;
  private readonly now: () => Date;
  private readonly explicitEnabled?: boolean;
  private readonly settingsStore: DiagnosticsSettingsReader;
  private storageError = false;

  constructor(options: ResponseParseLogStoreOptions = {}) {
    this.customFilePath = options.filePath?.trim() || undefined;
    this.explicitMaxFileBytes = options.maxFileBytes;
    this.explicitMaxRecordBytes = options.maxRecordBytes;
    this.explicitRetentionMs = options.retentionMs;
    this.now = options.now ?? (() => new Date());
    this.explicitEnabled = options.enabled;
    this.settingsStore = options.settingsStore ?? diagnosticsSettingsStore;
  }

  private resolveEffectiveLimits() {
    const settings = this.settingsStore.getSnapshot().settings;
    return {
      enabled: settings.enabled,
      maxFileBytes: this.explicitMaxFileBytes ?? settings.maxFileMb * MB_BYTES,
      maxRecordBytes:
        this.explicitMaxRecordBytes ?? settings.maxRecordKb * KB_BYTES,
      retentionMs: this.explicitRetentionMs ?? settings.retentionDays * DAY_MS,
    };
  }

  public resolveFilePath(): string {
    return (
      this.customFilePath ??
      join(getConfigDir(), "diagnostics", "response-parse.jsonl")
    );
  }

  public record(
    context: ResponseParseLogContext,
    result: StrictWebResponseResult,
  ): ResponseParseLogRecord | null {
    if (!context.providerId.trim()) return null;
    if (!this.shouldWrite()) return null;

    const { maxRecordBytes } = this.resolveEffectiveLimits();
    const rawResponse = result.rawResponse ?? context.normalizedResponse ?? "";
    const keepFullPayload = result.kind === "protocol_error";
    const raw = clipText(
      keepFullPayload ? rawResponse : undefined,
      maxRecordBytes,
    );
    const extracted = clipText(
      keepFullPayload ? context.extractedResponse : undefined,
      maxRecordBytes,
    );
    const normalized = clipText(
      keepFullPayload ? context.normalizedResponse : undefined,
      maxRecordBytes,
    );
    const timestamp = this.now().toISOString();
    const record: ResponseParseLogRecord = {
      id: `rp_${randomUUID()}`,
      timestamp,
      providerId: context.providerId.trim(),
      category: context.category ?? "parse",
      severity:
        context.severity ??
        (result.kind === "protocol_error" ? "error" : "info"),
      ...(context.traceId ? { traceId: context.traceId } : {}),
      ...(context.traceFilePath ? { traceFilePath: context.traceFilePath } : {}),
      ...(context.conversationId
        ? { conversationId: context.conversationId }
        : {}),
      ...(Number.isInteger(context.attempt)
        ? { attempt: context.attempt }
        : {}),
      source: context.source ?? "unknown",
      resultKind: result.kind,
      ...(result.kind === "protocol_error"
        ? {
            errorCode: result.code,
            errorMessage: result.message,
          }
        : {}),
      rawLength: Buffer.byteLength(rawResponse, "utf8"),
      preview: rawResponse.slice(0, DEFAULT_PREVIEW_LENGTH),
      ...(raw.value !== undefined ? { rawResponse: raw.value } : {}),
      ...(extracted.value !== undefined
        ? { extractedResponse: extracted.value }
        : {}),
      ...(normalized.value !== undefined
        ? { normalizedResponse: normalized.value }
        : {}),
      ...(Number.isFinite(context.parserDurationMs)
        ? { parserDurationMs: context.parserDurationMs }
        : {}),
      ...(raw.truncated || extracted.truncated || normalized.truncated
        ? { truncated: true }
        : {}),
    };

    return this.writeRecord(record);
  }

  public recordRuntimeEvent(
    input: RuntimeDiagnosticEventInput,
  ): ResponseParseLogRecord | null {
    if (!input.providerId.trim()) return null;
    if (!this.shouldWrite()) return null;

    const { maxRecordBytes } = this.resolveEffectiveLimits();
    const severity: DiagnosticsSeverity = input.severity ?? "error";
    const resultKind: ResponseParseResultKind =
      severity === "warn" ? "warning" : "runtime_error";
    const rawResponse = input.rawResponse ?? "";
    const raw = clipText(
      rawResponse ? rawResponse : undefined,
      maxRecordBytes,
    );
    const extracted = clipText(input.extractedResponse, maxRecordBytes);
    const normalized = clipText(input.normalizedResponse, maxRecordBytes);
    const stack = clipText(input.stack, maxRecordBytes);
    const previewSource = rawResponse || input.errorMessage;
    const timestamp = this.now().toISOString();

    const record: ResponseParseLogRecord = {
      id: `rp_${randomUUID()}`,
      timestamp,
      providerId: input.providerId.trim(),
      category: input.category,
      severity,
      ...(input.traceId ? { traceId: input.traceId } : {}),
      ...(input.traceFilePath ? { traceFilePath: input.traceFilePath } : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(Number.isInteger(input.attempt) ? { attempt: input.attempt } : {}),
      source: input.source ?? "web",
      resultKind,
      errorCode: input.errorCode,
      errorMessage: input.errorMessage,
      rawLength: Buffer.byteLength(rawResponse, "utf8"),
      preview: previewSource.slice(0, DEFAULT_PREVIEW_LENGTH),
      ...(raw.value !== undefined ? { rawResponse: raw.value } : {}),
      ...(extracted.value !== undefined
        ? { extractedResponse: extracted.value }
        : {}),
      ...(normalized.value !== undefined
        ? { normalizedResponse: normalized.value }
        : {}),
      ...(stack.value !== undefined ? { stack: stack.value } : {}),
      ...(raw.truncated ||
      extracted.truncated ||
      normalized.truncated ||
      stack.truncated
        ? { truncated: true }
        : {}),
    };

    return this.writeRecord(record);
  }

  private writeRecord(
    record: ResponseParseLogRecord,
  ): ResponseParseLogRecord | null {
    const filePath = this.resolveFilePath();
    try {
      mkdirSync(dirname(filePath), {
        recursive: true,
        mode: 0o700,
      });
      this.rotateIfNeeded(
        filePath,
        Buffer.byteLength(JSON.stringify(record), "utf8") + 1,
      );
      appendFileSync(filePath, `${JSON.stringify(record)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      this.storageError = false;
      return record;
    } catch {
      this.storageError = true;
      return null;
    }
  }

  public snapshot(limit = DEFAULT_LIST_LIMIT): ResponseParseLogSnapshot {
    const filePath = this.resolveFilePath();
    const nowMs = this.now().getTime();
    const { retentionMs } = this.resolveEffectiveLimits();
    const records = this.readRecords(filePath)
      .filter((record) => {
        const ts = Date.parse(record.timestamp);
        if (!Number.isFinite(ts)) return false;
        return nowMs - ts <= retentionMs;
      })
      .slice(-Math.max(1, Math.min(2_000, limit)))
      .reverse();

    return {
      records,
      filePath,
      storageError: this.storageError,
    };
  }

  public clear(): ResponseParseLogSnapshot {
    const filePath = this.resolveFilePath();
    try {
      mkdirSync(dirname(filePath), {
        recursive: true,
        mode: 0o700,
      });
      writeFileSync(filePath, "", {
        encoding: "utf8",
        mode: 0o600,
      });
      rmSync(`${filePath}.1`, { force: true });
      this.storageError = false;
    } catch {
      this.storageError = true;
    }
    return this.snapshot();
  }

  private shouldWrite(): boolean {
    if (this.explicitEnabled === false) return false;
    if (!this.resolveEffectiveLimits().enabled) return false;
    if (this.explicitEnabled === true) return true;
    if (process.env.CODEX_RESPONSE_PARSE_LOG?.trim().toLowerCase() === "off") {
      return false;
    }
    if (this.customFilePath) return true;
    if (process.env.CODEX_CHATGPT_WEB_HOME?.trim()) return true;
    return !isTestProcess();
  }

  private readRecords(filePath: string): ResponseParseLogRecord[] {
    const records: ResponseParseLogRecord[] = [];
    for (const candidate of [`${filePath}.1`, filePath]) {
      if (!existsSync(candidate)) continue;
      try {
        const lines = readFileSync(candidate, "utf8").split(/\r?\n/);
        for (const line of lines) {
          if (!line.trim()) continue;
          const parsed = parseLine(line);
          if (parsed) records.push(parsed);
        }
      } catch {
        this.storageError = true;
      }
    }
    return records;
  }

  private rotateIfNeeded(filePath: string, pendingBytes: number): void {
    const { maxFileBytes } = this.resolveEffectiveLimits();
    const currentBytes = existsSync(filePath) ? statSync(filePath).size : 0;
    if (currentBytes + pendingBytes < maxFileBytes) return;
    rmSync(`${filePath}.1`, { force: true });
    if (existsSync(filePath)) {
      renameSync(filePath, `${filePath}.1`);
    }
  }
}

let defaultStore: ResponseParseLogStore | undefined;

export function getResponseParseLogStore(): ResponseParseLogStore {
  defaultStore ??= new ResponseParseLogStore();
  return defaultStore;
}
