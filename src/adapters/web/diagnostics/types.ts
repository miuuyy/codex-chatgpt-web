import type { StrictWebResponseResult } from "../protocol/strict-response-parser";

export type DiagnosticsEventCategory =
  | "parse"
  | "browser"
  | "quota"
  | "loop_guard"
  | "bridge";

export type DiagnosticsSeverity = "info" | "warn" | "error";

export type ResponseParseResultKind =
  | StrictWebResponseResult["kind"]
  | "runtime_error"
  | "warning";

export type ResponseParseSource =
  | "dom"
  | "clipboard"
  | "web"
  | "assistant"
  | "unknown";

export interface ResponseParseLogContext {
  providerId: string;
  category?: DiagnosticsEventCategory;
  severity?: DiagnosticsSeverity;
  traceId?: string;
  traceFilePath?: string;
  conversationId?: string;
  attempt?: number;
  source?: ResponseParseSource;
  extractedResponse?: string;
  normalizedResponse?: string;
  parserDurationMs?: number;
}

export interface RuntimeDiagnosticEventInput {
  providerId: string;
  category: Exclude<DiagnosticsEventCategory, "parse">;
  severity?: DiagnosticsSeverity;
  errorCode: string;
  errorMessage: string;
  traceId?: string;
  traceFilePath?: string;
  conversationId?: string;
  attempt?: number;
  source?: ResponseParseSource;
  rawResponse?: string;
  extractedResponse?: string;
  normalizedResponse?: string;
  stack?: string;
}

export interface ResponseParseLogRecord {
  id: string;
  timestamp: string;
  providerId: string;
  category?: DiagnosticsEventCategory;
  severity?: DiagnosticsSeverity;
  traceId?: string;
  traceFilePath?: string;
  conversationId?: string;
  attempt?: number;
  source: ResponseParseSource;
  resultKind: ResponseParseResultKind;
  errorCode?: string;
  errorMessage?: string;
  rawLength: number;
  preview: string;
  rawResponse?: string;
  extractedResponse?: string;
  normalizedResponse?: string;
  stack?: string;
  parserDurationMs?: number;
  truncated?: boolean;
}

export interface ResponseParseLogSnapshot {
  records: ResponseParseLogRecord[];
  filePath: string;
  storageError: boolean;
}

export interface DiagnosticsLogSettings {
  version: 1;
  enabled: boolean;
  maxFileMb: number;
  retentionDays: number;
  maxRecordKb: number;
  updatedAt: string | null;
}

export interface DiagnosticsSettingsReader {
  getSnapshot(): { settings: DiagnosticsLogSettings };
}

export interface ResponseParseLogStoreOptions {
  filePath?: string;
  maxFileBytes?: number;
  maxRecordBytes?: number;
  retentionMs?: number;
  now?: () => Date;
  enabled?: boolean;
  settingsStore?: DiagnosticsSettingsReader;
}
