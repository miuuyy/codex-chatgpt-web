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
import type {
  ResponseParseLogContext,
  ResponseParseLogRecord,
  ResponseParseLogSnapshot,
  ResponseParseLogStoreOptions,
  ResponseParseSource,
} from "./types";

export type {
  ResponseParseLogContext,
  ResponseParseLogRecord,
  ResponseParseLogSnapshot,
  ResponseParseLogStoreOptions,
  ResponseParseSource,
};

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_RECORD_BYTES = 256 * 1024;
const DEFAULT_PREVIEW_LENGTH = 500;
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_LIST_LIMIT = 500;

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
  private readonly maxFileBytes: number;
  private readonly maxRecordBytes: number;
  private readonly retentionMs: number;
  private readonly now: () => Date;
  private readonly explicitEnabled?: boolean;
  private storageError = false;

  constructor(options: ResponseParseLogStoreOptions = {}) {
    this.customFilePath = options.filePath?.trim() || undefined;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxRecordBytes = options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES;
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.now = options.now ?? (() => new Date());
    this.explicitEnabled = options.enabled;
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

    const rawResponse = result.rawResponse ?? context.normalizedResponse ?? "";
    const keepFullPayload = result.kind === "protocol_error";
    const raw = clipText(
      keepFullPayload ? rawResponse : undefined,
      this.maxRecordBytes,
    );
    const extracted = clipText(
      keepFullPayload ? context.extractedResponse : undefined,
      this.maxRecordBytes,
    );
    const normalized = clipText(
      keepFullPayload ? context.normalizedResponse : undefined,
      this.maxRecordBytes,
    );
    const timestamp = this.now().toISOString();
    const record: ResponseParseLogRecord = {
      id: `rp_${randomUUID()}`,
      timestamp,
      providerId: context.providerId.trim(),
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
    const records = this.readRecords(filePath)
      .filter((record) => {
        const ts = Date.parse(record.timestamp);
        if (!Number.isFinite(ts)) return false;
        return nowMs - ts <= this.retentionMs;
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
    const currentBytes = existsSync(filePath) ? statSync(filePath).size : 0;
    if (currentBytes + pendingBytes < this.maxFileBytes) return;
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
