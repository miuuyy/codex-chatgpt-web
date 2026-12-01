import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BrowserHardTimeoutError,
  BrowserIdleTimeoutError,
} from "../src/adapters/web/browser";
import {
  DiagnosticsSettingsStore,
  ResponseParseDiagnostics,
  ResponseParseLogStore,
  classifyRuntimeDiagnosticError,
  sanitizeDiagnosticsLogSettings,
} from "../src/adapters/web/diagnostics";
import { AssistantResponseParser } from "../src/assistant/assistant-response-parser";
import type { StrictWebResponseResult } from "../src/adapters/web/protocol/strict-response-parser";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rp-diag-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ResponseParseDiagnostics & ResponseParseLogStore", () => {
  test("lưu đầy đủ payload khi protocol_error và chỉ lưu metadata + preview khi thành công", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "diagnostics", "response-parse.jsonl");
    const now = new Date("2026-12-01T08:00:00.000Z");
    const store = new ResponseParseLogStore({
      filePath,
      now: () => now,
    });

    const errResult: StrictWebResponseResult = {
      kind: "protocol_error",
      code: "MISSING_RESPONSE_ENVELOPE",
      message: "Thiếu thẻ <webResponse>",
      rawResponse: "raw bad response body",
    };
    const errRecord = store.record(
      {
        providerId: "chatgpt",
        traceId: "trace-err-1",
        traceFilePath: "/tmp/turn-001.json",
        conversationId: "conv-1",
        attempt: 1,
        source: "dom",
        extractedResponse: "extracted-dom-text",
        normalizedResponse: "normalized-text",
        parserDurationMs: 0.42,
      },
      errResult,
    );

    expect(errRecord).not.toBeNull();
    expect(errRecord!.id.startsWith("rp_")).toBe(true);
    expect(errRecord!.rawResponse).toBe("raw bad response body");
    expect(errRecord!.extractedResponse).toBe("extracted-dom-text");
    expect(errRecord!.normalizedResponse).toBe("normalized-text");
    expect(errRecord!.traceFilePath).toBe("/tmp/turn-001.json");
    expect(errRecord!.errorCode).toBe("MISSING_RESPONSE_ENVELOPE");

    const longSuccess = "A".repeat(700);
    const okResult: StrictWebResponseResult = {
      kind: "final_answer",
      content: longSuccess,
      rawResponse: longSuccess,
    };
    const okRecord = store.record(
      {
        providerId: "gemini",
        traceId: "trace-ok-1",
        attempt: 1,
        source: "web",
        extractedResponse: longSuccess,
        normalizedResponse: longSuccess,
      },
      okResult,
    );

    expect(okRecord).not.toBeNull();
    expect(okRecord!.rawResponse).toBeUndefined();
    expect(okRecord!.extractedResponse).toBeUndefined();
    expect(okRecord!.normalizedResponse).toBeUndefined();
    expect(okRecord!.preview.length).toBe(500);
    expect(okRecord!.rawLength).toBe(700);

    const snapshot = store.snapshot();
    expect(snapshot.records.length).toBe(2);
    expect(snapshot.records[0].traceId).toBe("trace-ok-1");
    expect(snapshot.records[1].traceId).toBe("trace-err-1");
  });

  test("cắt ngắn payload vượt maxRecordBytes và gắn cờ truncated", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "response-parse.jsonl");
    const store = new ResponseParseLogStore({
      filePath,
      maxRecordBytes: 64,
    });

    const huge = "X".repeat(200);
    const rec = store.record(
      {
        providerId: "m365-copilot",
        traceId: "trace-trunc",
        extractedResponse: huge,
        normalizedResponse: huge,
      },
      {
        kind: "protocol_error",
        code: "INVALID_TOOL_CALL",
        message: "Err",
        rawResponse: huge,
      },
    );

    expect(rec?.truncated).toBe(true);
    expect(rec?.rawResponse).toContain("[truncated");
  });

  test("rotate sang .1 khi vượt maxFileBytes, lọc retention và clear() xóa sạch", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "response-parse.jsonl");
    let currentNow = new Date("2026-12-01T08:00:00.000Z");
    const store = new ResponseParseLogStore({
      filePath,
      maxFileBytes: 420,
      retentionMs: 24 * 60 * 60 * 1000,
      now: () => currentNow,
    });

    store.record(
      { providerId: "chatgpt", traceId: "t-old" },
      { kind: "final_answer", content: "hi", rawResponse: "hi" },
    );

    // Advance 2 days so the first record expires
    currentNow = new Date("2026-12-03T08:00:00.000Z");
    for (let i = 0; i < 4; i += 1) {
      store.record(
        { providerId: "chatgpt", traceId: `t-new-${i}` },
        {
          kind: "protocol_error",
          code: "MISSING_RESPONSE_ENVELOPE",
          message: "missing",
          rawResponse: `bad-${i}-${"Z".repeat(120)}`,
        },
      );
    }

    expect(existsSync(`${filePath}.1`)).toBe(true);
    expect(statSync(filePath).size).toBeGreaterThan(0);

    const snap = store.snapshot();
    expect(snap.records.some((r) => r.traceId === "t-old")).toBe(false);
    expect(snap.records.some((r) => r.traceId === "t-new-3")).toBe(true);

    const cleared = store.clear();
    expect(cleared.records.length).toBe(0);
    expect(existsSync(`${filePath}.1`)).toBe(false);
    expect(readFileSync(filePath, "utf8")).toBe("");
  });

  test("ResponseParseDiagnostics.parseStrict() giữ nguyên kết quả parseStrictWebResponse() và ghi log", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "response-parse.jsonl");
    const store = new ResponseParseLogStore({ filePath });
    const diagnostics = new ResponseParseDiagnostics(store);

    const valid = diagnostics.parseStrict(
      "````markdown\n<webResponse>\nHello\n</webResponse>\n````",
      {
        providerId: "ai-studio",
        traceId: "trace-valid",
        attempt: 1,
        source: "web",
      },
    );
    expect(valid.kind).toBe("final_answer");

    const invalid = diagnostics.parseStrict("<tool_call name=\"shell_command\"></tool_call>", {
      providerId: "ai-studio",
      traceId: "trace-invalid",
      attempt: 2,
      source: "web",
    });
    expect(invalid.kind).toBe("protocol_error");

    const records = store.snapshot().records;
    expect(records.length).toBe(2);
    expect(records[0].traceId).toBe("trace-invalid");
    expect(records[0].parserDurationMs).toBeGreaterThanOrEqual(0);
    expect(records[0].rawResponse).toContain("<tool_call");
    expect(records[1].rawResponse).toBeUndefined();
  });

  test("AssistantResponseParser không ghi log khi không inject diagnostics, và ghi đúng khi được inject", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "assistant-parse.jsonl");
    const store = new ResponseParseLogStore({ filePath });
    const diagnostics = new ResponseParseDiagnostics(store);

    const pureParser = new AssistantResponseParser();
    const pureRes = pureParser.parse("Natural answer");
    expect(pureRes.kind).toBe("final_answer");
    expect(existsSync(filePath)).toBe(false);

    const diagParser = new AssistantResponseParser(diagnostics);
    const errRes = diagParser.parse("   ", {
      providerId: "chatgpt",
      traceId: "req-empty",
      attempt: 1,
    });
    expect(errRes.kind).toBe("protocol_error");

    const records = store.snapshot().records;
    expect(records.length).toBe(1);
    expect(records[0].source).toBe("assistant");
    expect(records[0].errorCode).toBe("EMPTY_RESPONSE");
    expect(records[0].traceId).toBe("req-empty");
  });

  test("ResponseParseDiagnostics.parseJsonSchema() ghi log đầy đủ cho cả JSON hợp lệ và lỗi schema", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "json-schema-parse.jsonl");
    const store = new ResponseParseLogStore({ filePath });
    const diagnostics = new ResponseParseDiagnostics(store);

    const outputFormat = {
      type: "json_schema" as const,
      name: "codex_output_schema",
      strict: true,
      schema: {
        type: "object",
        properties: {
          title: { type: "string", minLength: 1, maxLength: 60 },
          description: { type: "string", minLength: 1 },
        },
        required: ["title", "description"],
        additionalProperties: false,
      },
    };

    const valid = diagnostics.parseJsonSchema(
      '{"title":"Xin chào","description":"Mô tả ngắn"}',
      outputFormat,
      {
        providerId: "chatgpt",
        traceId: "trace-json-ok",
        attempt: 1,
        source: "web",
      },
    );
    expect(valid.kind).toBe("final_answer");

    const invalidJsonPayload = "title: Phản hồi lời chào\ndescription: YAML không hợp lệ";
    const invalid = diagnostics.parseJsonSchema(
      invalidJsonPayload,
      outputFormat,
      {
        providerId: "chatgpt",
        traceId: "trace-json-err",
        traceFilePath: "/tmp/turn-json-err.json",
        attempt: 1,
        source: "web",
        extractedResponse: invalidJsonPayload,
        normalizedResponse: invalidJsonPayload,
      },
    );
    expect(invalid.kind).toBe("protocol_error");
    if (invalid.kind === "protocol_error") {
      expect(invalid.code).toBe("INVALID_JSON_SCHEMA_OUTPUT");
    }

    const records = store.snapshot().records;
    expect(records.length).toBe(2);
    expect(records[0].traceId).toBe("trace-json-err");
    expect(records[0].errorCode).toBe("INVALID_JSON_SCHEMA_OUTPUT");
    expect(records[0].rawResponse).toBe(invalidJsonPayload);
    expect(records[0].extractedResponse).toBe(invalidJsonPayload);
    expect(records[0].normalizedResponse).toBe(invalidJsonPayload);
    expect(records[0].traceFilePath).toBe("/tmp/turn-json-err.json");
    expect(records[0].parserDurationMs).toBeGreaterThanOrEqual(0);
    expect(records[1].traceId).toBe("trace-json-ok");
    expect(records[1].rawResponse).toBeUndefined();
  });

  test("recordRuntimeEvent() và recordRuntimeError() phân loại browser, quota, loop_guard và bỏ qua AbortError", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "unified-diagnostics.jsonl");
    const store = new ResponseParseLogStore({ filePath });
    const diagnostics = new ResponseParseDiagnostics(store);

    // AbortError phải trả về null và không ghi log rác
    const aborted = diagnostics.recordRuntimeError(
      new DOMException("ChatGPT turn aborted", "AbortError"),
      { providerId: "chatgpt", traceId: "trace-abort" },
    );
    expect(aborted).toBeNull();
    expect(classifyRuntimeDiagnosticError(new DOMException("aborted", "AbortError"))).toBeNull();

    // BrowserHardTimeoutError -> category: "browser", BROWSER_HARD_TIMEOUT
    const hardTimeoutRec = diagnostics.recordRuntimeError(
      new BrowserHardTimeoutError(60_000),
      {
        providerId: "chatgpt",
        traceId: "trace-hard-timeout",
        attempt: 1,
        source: "web",
      },
    );
    expect(hardTimeoutRec).not.toBeNull();
    expect(hardTimeoutRec!.category).toBe("browser");
    expect(hardTimeoutRec!.severity).toBe("error");
    expect(hardTimeoutRec!.resultKind).toBe("runtime_error");
    expect(hardTimeoutRec!.errorCode).toBe("BROWSER_HARD_TIMEOUT");
    expect(hardTimeoutRec!.stack).toContain("BrowserHardTimeoutError");

    // BrowserIdleTimeoutError -> category: "browser", BROWSER_IDLE_TIMEOUT
    const idleRec = diagnostics.recordRuntimeError(
      new BrowserIdleTimeoutError(15_000),
      { providerId: "gemini", traceId: "trace-idle-timeout" },
    );
    expect(idleRec!.category).toBe("browser");
    expect(idleRec!.errorCode).toBe("BROWSER_IDLE_TIMEOUT");

    // Quota error -> category: "quota", INSUFFICIENT_QUOTA
    const quotaRec = diagnostics.recordRuntimeError(
      new Error("You've reached the daily chat limit (insufficient_quota)"),
      { providerId: "m365-copilot", traceId: "trace-quota" },
    );
    expect(quotaRec!.category).toBe("quota");
    expect(quotaRec!.errorCode).toBe("INSUFFICIENT_QUOTA");

    // Model picker error -> category: "browser", MODEL_PICKER_ERROR
    const pickerRec = diagnostics.recordRuntimeError(
      new Error("Không thể chuyển sang model 'gpt-5.6-quick'"),
      { providerId: "m365-copilot", traceId: "trace-picker" },
    );
    expect(pickerRec!.category).toBe("browser");
    expect(pickerRec!.errorCode).toBe("MODEL_PICKER_ERROR");

    // loop_guard warning
    const warnRec = diagnostics.recordRuntimeEvent({
      providerId: "chatgpt",
      category: "loop_guard",
      severity: "warn",
      errorCode: "REPEATED_FAILED_TOOL_NUDGE",
      errorMessage: "Phát hiện lặp apply_patch lỗi",
      traceId: "trace-loop-warn",
    });
    expect(warnRec!.category).toBe("loop_guard");
    expect(warnRec!.severity).toBe("warn");
    expect(warnRec!.resultKind).toBe("warning");

    // Parse record mặc định vẫn gắn category = "parse"
    const parseRec = diagnostics.parseStrict("plain text without fence", {
      providerId: "chatgpt",
      traceId: "trace-parse-default",
      source: "dom",
    });
    expect(parseRec.kind).toBe("protocol_error");

    const all = store.snapshot().records;
    expect(all.length).toBe(6);
    expect(all[0].category).toBe("parse");
    expect(all[0].severity).toBe("error");
    expect(all[1].category).toBe("loop_guard");
    expect(all[1].resultKind).toBe("warning");
    expect(all[5].category).toBe("browser");
  });

  test("DiagnosticsSettingsStore clamp giá trị hợp lệ và ResponseParseLogStore hot-reload theo settings", () => {
    expect(
      sanitizeDiagnosticsLogSettings({
        enabled: false,
        maxFileMb: 0,
        retentionDays: 999,
        maxRecordKb: 10,
      }),
    ).toEqual({
      version: 1,
      enabled: false,
      maxFileMb: 1,
      retentionDays: 90,
      maxRecordKb: 32,
      updatedAt: null,
    });

    const dir = makeTempDir();
    const settingsPath = join(dir, "diagnostics-settings.json");
    const logPath = join(dir, "response-parse.jsonl");
    const settingsStore = new DiagnosticsSettingsStore(settingsPath);
    let currentNow = new Date("2026-12-01T12:00:00.000Z");
    const logStore = new ResponseParseLogStore({
      filePath: logPath,
      settingsStore,
      now: () => currentNow,
    });

    // Ghi 1 bản ghi với cấu hình maxRecordKb = 32 KB -> payload 40 KB bị cắt
    writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 1,
        enabled: true,
        maxFileMb: 5,
        retentionDays: 1,
        maxRecordKb: 32,
      }),
      "utf8",
    );
    const bigRaw = "X".repeat(40 * 1024);
    const rec = logStore.record(
      { providerId: "chatgpt", traceId: "trace-32kb", source: "dom" },
      {
        kind: "protocol_error",
        code: "MISSING_RESPONSE_ENVELOPE",
        message: "err",
        rawResponse: bigRaw,
      },
    );
    expect(rec).not.toBeNull();
    expect(rec!.truncated).toBe(true);
    expect(Buffer.byteLength(rec!.rawResponse!, "utf8")).toBeLessThan(33 * 1024);

    // Chuyển enabled: false -> ngừng ghi bản ghi mới (hot-reload không cần restart)
    writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 1,
        enabled: false,
        maxFileMb: 5,
        retentionDays: 1,
        maxRecordKb: 32,
      }),
      "utf8",
    );
    const skipped = logStore.record(
      { providerId: "chatgpt", traceId: "trace-disabled", source: "dom" },
      {
        kind: "protocol_error",
        code: "MISSING_RESPONSE_ENVELOPE",
        message: "err",
        rawResponse: "ignored",
      },
    );
    expect(skipped).toBeNull();

    // Đẩy thời gian vượt quá retentionDays = 1 -> snapshot lọc bỏ bản ghi cũ
    currentNow = new Date("2026-12-03T00:00:00.000Z");
    expect(logStore.snapshot().records.length).toBe(0);
  });
});
