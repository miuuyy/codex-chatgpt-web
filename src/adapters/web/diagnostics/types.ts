import type { StrictWebResponseResult } from "../protocol/strict-response-parser";

export type ResponseParseSource =
  | "dom"
  | "clipboard"
  | "web"
  | "assistant"
  | "unknown";

export interface ResponseParseLogContext {
  providerId: string;
  traceId?: string;
  traceFilePath?: string;
  conversationId?: string;
  attempt?: number;
  source?: ResponseParseSource;
  extractedResponse?: string;
  normalizedResponse?: string;
  parserDurationMs?: number;
}

export interface ResponseParseLogRecord {
  id: string;
  timestamp: string;
  providerId: string;
  traceId?: string;
  traceFilePath?: string;
  conversationId?: string;
  attempt?: number;
  source: ResponseParseSource;
  resultKind: StrictWebResponseResult["kind"];
  errorCode?: string;
  errorMessage?: string;
  rawLength: number;
  preview: string;
  rawResponse?: string;
  extractedResponse?: string;
  normalizedResponse?: string;
  parserDurationMs?: number;
  truncated?: boolean;
}

export interface ResponseParseLogSnapshot {
  records: ResponseParseLogRecord[];
  filePath: string;
  storageError: boolean;
}

export interface ResponseParseLogStoreOptions {
  filePath?: string;
  maxFileBytes?: number;
  maxRecordBytes?: number;
  retentionMs?: number;
  now?: () => Date;
  enabled?: boolean;
}
