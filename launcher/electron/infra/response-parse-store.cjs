const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_LIST_LIMIT = 2000;
const MAX_TURN_TRACE_SCAN_DIRS = 200;
const MAX_TURN_TRACE_SCAN_FILES = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

function isPathInside(rootDir, targetPath) {
  if (!rootDir || !targetPath) return false;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function parseJsonlRecord(line) {
  try {
    const parsed = JSON.parse(line);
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

function toListItem(record) {
  const {
    rawResponse,
    extractedResponse,
    normalizedResponse,
    ...metadata
  } = record;
  return {
    ...metadata,
    hasRawPayload: Boolean(
      rawResponse !== undefined ||
      extractedResponse !== undefined ||
      normalizedResponse !== undefined,
    ),
  };
}

class ResponseParseDiagnosticsStore {
  constructor(options = {}) {
    const coreHome = options.coreHome || "";
    this.filePath =
      options.filePath ||
      path.join(coreHome, "diagnostics", "response-parse.jsonl");
    this.turnTracesDir =
      options.turnTracesDir ||
      path.join(coreHome, "diagnostics", "turn-traces");
    this.retentionMs = Number.isFinite(options.retentionMs)
      ? options.retentionMs
      : DEFAULT_RETENTION_MS;
    this.maxListLimit = Number.isFinite(options.maxListLimit)
      ? Math.max(1, Math.min(DEFAULT_MAX_LIST_LIMIT, options.maxListLimit))
      : DEFAULT_MAX_LIST_LIMIT;
    this.now = typeof options.now === "function" ? options.now : () => new Date();
    this.storageError = false;
  }

  list(filters = {}) {
    const allRecords = this.readRetainedRecords();
    const nowMs = this.now().getTime();
    const providers = new Set();
    const errorCodes = new Set();
    let errors = 0;
    let toolCalls = 0;
    let finalAnswers = 0;
    let last24hErrors = 0;

    for (const record of allRecords) {
      providers.add(record.providerId);
      if (record.errorCode) errorCodes.add(record.errorCode);
      if (record.resultKind === "protocol_error") {
        errors += 1;
        const ts = Date.parse(record.timestamp);
        if (Number.isFinite(ts) && nowMs - ts <= DAY_MS) {
          last24hErrors += 1;
        }
      } else if (record.resultKind === "tool_calls") {
        toolCalls += 1;
      } else if (record.resultKind === "final_answer") {
        finalAnswers += 1;
      }
    }

    const filtered = this.applyFilters(allRecords, filters, nowMs);
    return {
      records: filtered.map(toListItem),
      summary: {
        total: allRecords.length,
        errors,
        toolCalls,
        finalAnswers,
        last24hErrors,
        providers: [...providers].sort(),
        errorCodes: [...errorCodes].sort(),
      },
      filePath: this.filePath,
      storageError: this.storageError,
    };
  }

  detail(recordId) {
    if (typeof recordId !== "string" || !recordId.trim()) return null;
    const cleanId = recordId.trim();
    const records = this.readRetainedRecords();
    const record = records.find((item) => item.id === cleanId);
    if (!record) return null;

    const tracePath = this.resolveTurnTraceFile(record);
    let turnTraceAttempt = null;
    if (tracePath) {
      turnTraceAttempt = this.readTurnTraceAttempt(tracePath, record);
    }

    return {
      record,
      turnTraceAvailable: Boolean(tracePath),
      turnTracePath: tracePath,
      turnTraceAttempt,
    };
  }

  resolveOpenableTurnTracePath(recordId) {
    if (typeof recordId !== "string" || !recordId.trim()) return null;
    const cleanId = recordId.trim();
    const records = this.readRetainedRecords();
    const record = records.find((item) => item.id === cleanId);
    if (!record) return null;
    return this.resolveTurnTraceFile(record);
  }

  clear() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), {
        recursive: true,
        mode: 0o700,
      });
      fs.writeFileSync(this.filePath, "", { encoding: "utf8", mode: 0o600 });
      fs.rmSync(`${this.filePath}.1`, { force: true });
      this.storageError = false;
    } catch {
      this.storageError = true;
    }
    return this.list();
  }

  readRetainedRecords() {
    const nowMs = this.now().getTime();
    const records = [];
    for (const candidate of [`${this.filePath}.1`, this.filePath]) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const lines = fs.readFileSync(candidate, "utf8").split(/\r?\n/);
        for (const line of lines) {
          if (!line.trim()) continue;
          const parsed = parseJsonlRecord(line);
          if (!parsed) continue;
          const ts = Date.parse(parsed.timestamp);
          if (!Number.isFinite(ts)) continue;
          if (nowMs - ts > this.retentionMs) continue;
          records.push(parsed);
        }
        this.storageError = false;
      } catch {
        this.storageError = true;
      }
    }
    return records.slice(-this.maxListLimit).reverse();
  }

  applyFilters(records, filters, nowMs) {
    const providerId =
      typeof filters.providerId === "string" && filters.providerId.trim()
        ? filters.providerId.trim()
        : null;
    const resultKind =
      typeof filters.resultKind === "string" && filters.resultKind.trim()
        ? filters.resultKind.trim()
        : null;
    const errorCode =
      typeof filters.errorCode === "string" && filters.errorCode.trim()
        ? filters.errorCode.trim()
        : null;
    const onlyRetries = filters.onlyRetries === true;
    const sinceMs =
      Number.isFinite(filters.sinceMs) && filters.sinceMs > 0
        ? filters.sinceMs
        : null;
    const query =
      typeof filters.query === "string" && filters.query.trim()
        ? filters.query.trim().toLowerCase()
        : null;

    return records.filter((record) => {
      if (providerId && record.providerId !== providerId) return false;
      if (resultKind && record.resultKind !== resultKind) return false;
      if (errorCode && record.errorCode !== errorCode) return false;
      if (onlyRetries && (!Number.isInteger(record.attempt) || record.attempt <= 1)) {
        return false;
      }
      if (sinceMs !== null) {
        const ts = Date.parse(record.timestamp);
        if (!Number.isFinite(ts) || nowMs - ts > sinceMs) return false;
      }
      if (query) {
        const haystack = [
          record.traceId,
          record.conversationId,
          record.errorCode,
          record.errorMessage,
          record.preview,
          record.providerId,
        ]
          .filter(Boolean)
          .join("\n")
          .toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    });
  }

  resolveTurnTraceFile(record) {
    if (!this.turnTracesDir) return null;
    if (typeof record.traceFilePath === "string" && record.traceFilePath.trim()) {
      const candidate = path.resolve(record.traceFilePath.trim());
      if (
        isPathInside(this.turnTracesDir, candidate) &&
        candidate.toLowerCase().endsWith(".json") &&
        fs.existsSync(candidate)
      ) {
        return candidate;
      }
    }

    const traceId = typeof record.traceId === "string" ? record.traceId.trim() : "";
    if (!traceId || !fs.existsSync(this.turnTracesDir)) return null;

    const traceSlug = traceId.slice(0, 12);
    let scannedDirs = 0;
    let scannedFiles = 0;
    let fallbackMatch = null;

    try {
      const entries = fs.readdirSync(this.turnTracesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (scannedDirs >= MAX_TURN_TRACE_SCAN_DIRS || scannedFiles >= MAX_TURN_TRACE_SCAN_FILES) {
          break;
        }
        const entryPath = path.join(this.turnTracesDir, entry.name);
        if (entry.isDirectory()) {
          scannedDirs += 1;
          let files;
          try {
            files = fs.readdirSync(entryPath, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const fileEntry of files) {
            if (scannedFiles >= MAX_TURN_TRACE_SCAN_FILES) break;
            if (!fileEntry.isFile() || !fileEntry.name.endsWith(".json")) continue;
            scannedFiles += 1;
            const filePath = path.join(entryPath, fileEntry.name);
            if (!isPathInside(this.turnTracesDir, filePath)) continue;
            if (traceSlug && fileEntry.name.includes(traceSlug)) {
              const verified = this.readTraceMetaId(filePath);
              if (verified === traceId) return filePath;
              if (!fallbackMatch && !verified) fallbackMatch = filePath;
            }
          }
        } else if (entry.isFile() && entry.name.endsWith(".json")) {
          scannedFiles += 1;
          if (!isPathInside(this.turnTracesDir, entryPath)) continue;
          if (traceSlug && entry.name.includes(traceSlug)) {
            const verified = this.readTraceMetaId(entryPath);
            if (verified === traceId) return entryPath;
          }
        }
      }
    } catch {
      return null;
    }

    return fallbackMatch;
  }

  readTraceMetaId(filePath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      return typeof parsed?.meta?.turnTraceId === "string"
        ? parsed.meta.turnTraceId
        : null;
    } catch {
      return null;
    }
  }

  readTurnTraceAttempt(tracePath, record) {
    try {
      const parsed = JSON.parse(fs.readFileSync(tracePath, "utf8"));
      const attempts = Array.isArray(parsed?.cookedPromptsByAttempt)
        ? parsed.cookedPromptsByAttempt
        : [];
      if (attempts.length === 0) return null;

      let matched = null;
      if (Number.isInteger(record.attempt) && record.attempt >= 1) {
        matched =
          attempts[record.attempt - 1] ??
          attempts.find((item) => item?.attempt === record.attempt - 1) ??
          attempts.at(-1);
      } else {
        matched = attempts.at(-1);
      }
      if (!matched || typeof matched !== "object") return null;
      return {
        attempt: matched.attempt,
        isRetry: Boolean(matched.isRetry),
        rawWebResponse:
          typeof matched.rawWebResponse === "string"
            ? matched.rawWebResponse
            : undefined,
        sanitizedWebResponse:
          typeof matched.sanitizedWebResponse === "string"
            ? matched.sanitizedWebResponse
            : undefined,
        parsedProtocolResult: matched.parsedProtocolResult,
        durationMs:
          typeof matched.durationMs === "number" ? matched.durationMs : undefined,
        error: typeof matched.error === "string" ? matched.error : undefined,
      };
    } catch {
      return null;
    }
  }
}

function createResponseParseStore(options = {}) {
  return new ResponseParseDiagnosticsStore(options);
}

module.exports = {
  DEFAULT_MAX_LIST_LIMIT,
  DEFAULT_RETENTION_MS,
  ResponseParseDiagnosticsStore,
  createResponseParseStore,
  isPathInside,
};
