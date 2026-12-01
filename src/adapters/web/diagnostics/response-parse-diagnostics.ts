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
import type {
  ResponseParseLogContext,
  ResponseParseLogRecord,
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
}

export const responseParseDiagnostics = new ResponseParseDiagnostics();

export function getResponseParseDiagnostics(): ResponseParseDiagnostics {
  return responseParseDiagnostics;
}
