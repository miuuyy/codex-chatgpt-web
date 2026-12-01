import type { CodexJsonSchemaOutputFormat } from "../../../types";
import { parseAndValidateJsonSchemaResponse } from "../protocol/json-schema-response";
import {
  parseStrictWebResponse,
  type StrictWebResponseResult,
} from "../protocol/strict-response-parser";
import {
  getResponseParseLogStore,
  type ResponseParseLogStore,
} from "./response-parse-log-store";
import { classifyRuntimeDiagnosticError } from "./runtime-error-classifier";
import type {
  ResponseParseLogContext,
  ResponseParseLogRecord,
  RuntimeDiagnosticEventInput,
} from "./types";

/**
 * Lớp bọc chẩn đoán quanh `parseStrictWebResponse()`.
 *
 * Giữ cho parser thuần túy không phụ thuộc I/O hay Electron, đồng thời
 * ghi nhận đầy đủ context (provider, traceId, attempt, source) khi parse ở production.
 */
export class ResponseParseDiagnostics {
  constructor(
    private readonly store: ResponseParseLogStore = getResponseParseLogStore(),
  ) {}

  public parseStrict(
    rawResponse: string,
    context: Omit<ResponseParseLogContext, "parserDurationMs">,
  ): StrictWebResponseResult {
    const start = performance.now();
    const result = parseStrictWebResponse(rawResponse);
    const parserDurationMs = Math.round((performance.now() - start) * 100) / 100;

    try {
      this.store.record(
        {
          ...context,
          normalizedResponse: context.normalizedResponse ?? rawResponse,
          parserDurationMs,
        },
        result,
      );
    } catch {
      // Non-fatal: diagnostic logging must never break turn execution
    }

    return result;
  }

  public parseJsonSchema(
    rawResponse: string,
    outputFormat: CodexJsonSchemaOutputFormat,
    context: Omit<ResponseParseLogContext, "parserDurationMs">,
  ): StrictWebResponseResult {
    const start = performance.now();
    const result = parseAndValidateJsonSchemaResponse(rawResponse, outputFormat);
    const parserDurationMs = Math.round((performance.now() - start) * 100) / 100;

    this.record(
      {
        ...context,
        normalizedResponse: context.normalizedResponse ?? rawResponse,
        parserDurationMs,
      },
      result,
    );

    return result;
  }

  public record(
    context: ResponseParseLogContext,
    result: StrictWebResponseResult,
  ): ResponseParseLogRecord | null {
    try {
      return this.store.record(context, result);
    } catch {
      return null;
    }
  }

  public recordRuntimeEvent(
    input: RuntimeDiagnosticEventInput,
  ): ResponseParseLogRecord | null {
    try {
      return this.store.recordRuntimeEvent(input);
    } catch {
      return null;
    }
  }

  public recordRuntimeError(
    error: unknown,
    context: Omit<ResponseParseLogContext, "parserDurationMs"> & {
      rawResponse?: string;
    },
  ): ResponseParseLogRecord | null {
    const classified = classifyRuntimeDiagnosticError(error);
    if (!classified) return null;

    return this.recordRuntimeEvent({
      providerId: context.providerId,
      category: classified.category,
      severity: context.severity ?? "error",
      errorCode: classified.errorCode,
      errorMessage: classified.errorMessage,
      traceId: context.traceId,
      traceFilePath: context.traceFilePath,
      conversationId: context.conversationId,
      attempt: context.attempt,
      source: context.source ?? "web",
      rawResponse: context.rawResponse,
      extractedResponse: context.extractedResponse,
      normalizedResponse: context.normalizedResponse,
      stack: classified.stack,
    });
  }
}

export const responseParseDiagnostics = new ResponseParseDiagnostics();

export function getResponseParseDiagnostics(): ResponseParseDiagnostics {
  return responseParseDiagnostics;
}
