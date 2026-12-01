const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createResponseParseStore,
  isPathInside,
} = require("../electron/infra/response-parse-store.cjs");

const launcherRoot = path.resolve(__dirname, "..");

test("ResponseParseDiagnosticsStore đọc .1 + file chính, lọc retention, strip payload ở list() và hỗ trợ filters", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-rp-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const diagDir = path.join(tmpDir, "diagnostics");
  fs.mkdirSync(diagDir, { recursive: true });
  const filePath = path.join(diagDir, "response-parse.jsonl");

  const now = new Date("2026-12-01T10:00:00.000Z");
  const expiredRecord = {
    id: "rp_expired",
    timestamp: "2026-11-20T10:00:00.000Z",
    providerId: "chatgpt",
    source: "web",
    resultKind: "protocol_error",
    errorCode: "OLD_ERROR",
    rawLength: 10,
    preview: "old",
    rawResponse: "old full raw",
  };
  const rotatedRecord = {
    id: "rp_1",
    timestamp: "2026-12-01T08:00:00.000Z",
    providerId: "chatgpt",
    traceId: "trace-aaa-111",
    conversationId: "conv-1",
    attempt: 1,
    source: "dom",
    resultKind: "protocol_error",
    errorCode: "MISSING_RESPONSE_ENVELOPE",
    errorMessage: "Missing envelope",
    rawLength: 24,
    preview: "bad response",
    rawResponse: "bad response full raw",
    extractedResponse: "extracted dom",
    normalizedResponse: "normalized dom",
  };
  const recentRetrySuccess = {
    id: "rp_2",
    timestamp: "2026-12-01T09:30:00.000Z",
    providerId: "gemini",
    traceId: "trace-bbb-222",
    conversationId: "conv-2",
    attempt: 2,
    source: "web",
    resultKind: "tool_calls",
    rawLength: 120,
    preview: "<webResponse><tool_call>...</tool_call></webResponse>",
  };

  fs.writeFileSync(`${filePath}.1`, `${JSON.stringify(expiredRecord)}\n${JSON.stringify(rotatedRecord)}\n`, "utf8");
  fs.writeFileSync(filePath, `${JSON.stringify(recentRetrySuccess)}\n`, "utf8");

  const store = createResponseParseStore({
    coreHome: tmpDir,
    now: () => now,
  });

  const all = store.list();
  assert.equal(all.records.length, 2);
  assert.equal(all.records[0].id, "rp_2");
  assert.equal(all.records[1].id, "rp_1");
  assert.equal(all.records[1].rawResponse, undefined, "list() phải ẩn rawResponse để bảo mật và nhẹ IPC");
  assert.equal(all.records[1].hasRawPayload, true);
  assert.equal(all.summary.total, 2);
  assert.equal(all.summary.errors, 1);
  assert.equal(all.summary.last24hErrors, 1);
  assert.equal(all.summary.toolCalls, 1);
  assert.deepEqual(all.summary.errorCodes, ["MISSING_RESPONSE_ENVELOPE"]);

  const filteredRetry = store.list({ onlyRetries: true });
  assert.equal(filteredRetry.records.length, 1);
  assert.equal(filteredRetry.records[0].id, "rp_2");

  const filteredQuery = store.list({ query: "TRACE-AAA" });
  assert.equal(filteredQuery.records.length, 1);
  assert.equal(filteredQuery.records[0].id, "rp_1");

  const cleared = store.clear();
  assert.equal(cleared.records.length, 0);
  assert.equal(fs.existsSync(`${filePath}.1`), false);
});

test("ResponseParseDiagnosticsStore.detail() tải hybrid Turn Trace và chặn path traversal", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-rp-trace-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const turnTracesDir = path.join(tmpDir, "diagnostics", "turn-traces");
  const sessionDir = path.join(turnTracesDir, "thread-1");
  fs.mkdirSync(sessionDir, { recursive: true });

  const traceId = "trace1234567890abcdef";
  const traceFilePath = path.join(sessionDir, `turn-001_2026-12-01_DEFAULT_${traceId.slice(0, 12)}.json`);
  fs.writeFileSync(
    traceFilePath,
    JSON.stringify({
      meta: { turnTraceId: traceId },
      cookedPromptsByAttempt: [
        {
          attempt: 0,
          isRetry: false,
          rawWebResponse: "raw from turn trace",
          sanitizedWebResponse: "sanitized from turn trace",
          parsedProtocolResult: { kind: "final_answer", content: "ok" },
          durationMs: 1200,
        },
      ],
    }),
    "utf8",
  );

  const filePath = path.join(tmpDir, "diagnostics", "response-parse.jsonl");
  const okRecord = {
    id: "rp_ok",
    timestamp: new Date().toISOString(),
    providerId: "chatgpt",
    traceId,
    attempt: 1,
    source: "web",
    resultKind: "final_answer",
    rawLength: 2,
    preview: "ok",
  };
  const traversalRecord = {
    id: "rp_evil",
    timestamp: new Date().toISOString(),
    providerId: "chatgpt",
    traceId: "none",
    traceFilePath: path.join(tmpDir, "secret.json"),
    attempt: 1,
    source: "web",
    resultKind: "protocol_error",
    errorCode: "ERR",
    rawLength: 1,
    preview: "x",
  };
  fs.writeFileSync(path.join(tmpDir, "secret.json"), "{}", "utf8");
  fs.writeFileSync(
    filePath,
    `${JSON.stringify(okRecord)}\n${JSON.stringify(traversalRecord)}\n`,
    "utf8",
  );

  const store = createResponseParseStore({ coreHome: tmpDir });
  const detail = store.detail("rp_ok");
  assert.ok(detail);
  assert.equal(detail.turnTraceAvailable, true);
  assert.equal(detail.turnTracePath, traceFilePath);
  assert.equal(detail.turnTraceAttempt.rawWebResponse, "raw from turn trace");
  assert.equal(detail.turnTraceAttempt.sanitizedWebResponse, "sanitized from turn trace");

  assert.equal(store.resolveOpenableTurnTracePath("rp_ok"), traceFilePath);
  assert.equal(store.resolveOpenableTurnTracePath("rp_evil"), null);
  assert.equal(isPathInside(turnTracesDir, path.join(tmpDir, "secret.json")), false);
});

test("Response Parser UI, preload, IPC router và main.cjs được nối đầy đủ", () => {
  const appSource = fs.readFileSync(path.join(launcherRoot, "src", "App.tsx"), "utf8");
  const surfaceSource = fs.readFileSync(
    path.join(launcherRoot, "src", "components", "ResponseParseSurface.tsx"),
    "utf8",
  );
  const preloadSource = fs.readFileSync(path.join(launcherRoot, "electron", "preload.cjs"), "utf8");
  const ipcRouterSource = fs.readFileSync(path.join(launcherRoot, "electron", "app", "ipc-router.cjs"), "utf8");
  const mainSource = fs.readFileSync(path.join(launcherRoot, "electron", "main.cjs"), "utf8");

  assert.match(mainSource, /createResponseParseStore/);
  assert.match(mainSource, /responseParseStore:/);
  for (const channel of [
    "launcher:response-parse-list",
    "launcher:response-parse-detail",
    "launcher:response-parse-clear",
    "launcher:response-parse-save-settings",
    "launcher:response-parse-open-trace",
  ]) {
    assert.match(ipcRouterSource, new RegExp(channel));
  }
  for (const method of [
    "listResponseParseLogs",
    "getResponseParseDetail",
    "clearResponseParseLogs",
    "saveResponseParseSettings",
    "openResponseParseTurnTrace",
  ]) {
    assert.match(preloadSource, new RegExp(`${method}:`));
  }
  assert.match(appSource, /ResponseParseSurface/);
  assert.match(appSource, /navigateSurface\("response-parser"\)/);
  assert.match(surfaceSource, /role="tablist"/);
  assert.match(surfaceSource, /role="tabpanel"/);
  assert.match(surfaceSource, /role="status"/);
  assert.match(surfaceSource, /aria-label="Category filter"/);
});

test("ResponseParseDiagnosticsStore hỗ trợ category filter, runtime_error, warning và mặc định parse cho log cũ", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-rp-cat-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const diagDir = path.join(tmpDir, "diagnostics");
  fs.mkdirSync(diagDir, { recursive: true });
  const filePath = path.join(diagDir, "response-parse.jsonl");
  const now = new Date("2026-12-01T12:00:00.000Z");

  const legacyParseError = {
    id: "rp_legacy",
    timestamp: "2026-12-01T11:00:00.000Z",
    providerId: "chatgpt",
    resultKind: "protocol_error",
    errorCode: "MISSING_RESPONSE_ENVELOPE",
    rawLength: 20,
    preview: "legacy",
  };
  const browserRuntimeError = {
    id: "rp_browser",
    timestamp: "2026-12-01T11:10:00.000Z",
    providerId: "chatgpt",
    category: "browser",
    severity: "error",
    resultKind: "runtime_error",
    errorCode: "BROWSER_HARD_TIMEOUT",
    errorMessage: "Timed out",
    rawLength: 0,
    preview: "Timed out",
    stack: "BrowserHardTimeoutError: Timed out",
  };
  const loopWarning = {
    id: "rp_loop_warn",
    timestamp: "2026-12-01T11:20:00.000Z",
    providerId: "gemini",
    category: "loop_guard",
    severity: "warn",
    resultKind: "warning",
    errorCode: "REPEATED_FAILED_TOOL_NUDGE",
    errorMessage: "Loop nudge",
    rawLength: 0,
    preview: "Loop nudge",
  };

  fs.writeFileSync(
    filePath,
    [legacyParseError, browserRuntimeError, loopWarning].map((r) => JSON.stringify(r)).join("\n") + "\n",
    "utf8",
  );

  const store = createResponseParseStore({ coreHome: tmpDir, now: () => now });
  const all = store.list();
  assert.equal(all.summary.total, 3);
  assert.equal(all.summary.errors, 2);
  assert.equal(all.summary.runtimeErrors, 1);
  assert.equal(all.summary.warnings, 1);
  assert.equal(all.summary.last24hErrors, 2);
  assert.deepEqual(all.summary.categories, ["browser", "loop_guard", "parse"]);

  const onlyParse = store.list({ category: "parse" });
  assert.equal(onlyParse.records.length, 1);
  assert.equal(onlyParse.records[0].id, "rp_legacy");
  assert.equal(onlyParse.records[0].category, "parse");
  assert.equal(onlyParse.records[0].severity, "error");

  const onlyBrowser = store.list({ category: "browser", resultKind: "runtime_error" });
  assert.equal(onlyBrowser.records.length, 1);
  assert.equal(onlyBrowser.records[0].id, "rp_browser");
  assert.equal(onlyBrowser.records[0].hasRawPayload, true);

  const detail = store.detail("rp_browser");
  assert.equal(detail.record.stack, "BrowserHardTimeoutError: Timed out");
  assert.equal(detail.record.category, "browser");
});

test("ResponseParseDiagnosticsStore.saveSettings() lưu diagnostics-settings.json, clamp giá trị và cập nhật retentionDays + currentDiskBytes", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-rp-settings-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const diagDir = path.join(tmpDir, "diagnostics");
  fs.mkdirSync(diagDir, { recursive: true });
  const filePath = path.join(diagDir, "response-parse.jsonl");
  const now = new Date("2026-12-05T12:00:00.000Z");

  const twoDaysAgo = {
    id: "rp_2d",
    timestamp: "2026-12-03T10:00:00.000Z",
    providerId: "chatgpt",
    resultKind: "final_answer",
    rawLength: 10,
    preview: "2d ago",
  };
  const recent = {
    id: "rp_now",
    timestamp: "2026-12-05T11:30:00.000Z",
    providerId: "chatgpt",
    resultKind: "tool_calls",
    rawLength: 10,
    preview: "now",
  };
  fs.writeFileSync(
    filePath,
    `${JSON.stringify(twoDaysAgo)}\n${JSON.stringify(recent)}\n`,
    "utf8",
  );

  const store = createResponseParseStore({ coreHome: tmpDir, now: () => now });
  const initial = store.list();
  assert.equal(initial.settings.retentionDays, 7);
  assert.equal(initial.summary.total, 2);
  assert.ok(initial.currentDiskBytes > 0);

  // Clamp biên ngoài khoảng (maxFileMb: 500 -> 100, retentionDays: 1, maxRecordKb: 1 -> 32)
  const updated = store.saveSettings({
    enabled: false,
    maxFileMb: 500,
    retentionDays: 1,
    maxRecordKb: 1,
  });
  assert.equal(updated.settings.enabled, false);
  assert.equal(updated.settings.maxFileMb, 100);
  assert.equal(updated.settings.retentionDays, 1);
  assert.equal(updated.settings.maxRecordKb, 32);
  assert.equal(updated.summary.total, 1);
  assert.equal(updated.records[0].id, "rp_now");

  const savedRaw = JSON.parse(
    fs.readFileSync(path.join(tmpDir, "diagnostics-settings.json"), "utf8"),
  );
  assert.equal(savedRaw.enabled, false);
  assert.equal(savedRaw.maxFileMb, 100);
});
