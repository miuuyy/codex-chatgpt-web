import type { DiagnosticsEventCategory } from "./types";

export interface ClassifiedRuntimeDiagnosticError {
  category: Exclude<DiagnosticsEventCategory, "parse" | "loop_guard">;
  errorCode: string;
  errorMessage: string;
  stack?: string;
}

/**
 * Phân loại lỗi runtime (ngoài bước parse protocol) thành category & mã lỗi chuẩn
 * để hiển thị thống nhất trên Diagnostics UI. Trả về `null` với AbortError.
 */
export function classifyRuntimeDiagnosticError(
  error: unknown,
): ClassifiedRuntimeDiagnosticError | null {
  const errorName = error instanceof Error ? error.name : "";
  const errorMessage =
    error instanceof Error
      ? error.message || errorName || "Unknown error"
      : String(error || "Unknown error");
  const stack = error instanceof Error ? error.stack : undefined;
  const lower = errorMessage.toLowerCase();

  if (
    errorName === "AbortError" ||
    lower.includes("turn aborted") ||
    lower.includes("operation was aborted")
  ) {
    return null;
  }

  if (
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    /\b429\b/.test(lower)
  ) {
    return { category: "quota", errorCode: "RATE_LIMIT", errorMessage, stack };
  }

  if (
    lower.includes("insufficient_quota") ||
    lower.includes("quota exceeded") ||
    lower.includes("usage limit") ||
    lower.includes("hết hạn mức") ||
    lower.includes("daily chat limit")
  ) {
    return {
      category: "quota",
      errorCode: "INSUFFICIENT_QUOTA",
      errorMessage,
      stack,
    };
  }

  if (errorName === "BrowserHardTimeoutError") {
    return {
      category: "browser",
      errorCode: "BROWSER_HARD_TIMEOUT",
      errorMessage,
      stack,
    };
  }

  if (errorName === "BrowserIdleTimeoutError") {
    return {
      category: "browser",
      errorCode: "BROWSER_IDLE_TIMEOUT",
      errorMessage,
      stack,
    };
  }

  if (
    lower.includes("model picker") ||
    lower.includes("không thể chuyển sang model") ||
    lower.includes("capability")
  ) {
    return {
      category: "browser",
      errorCode: "MODEL_PICKER_ERROR",
      errorMessage,
      stack,
    };
  }

  if (
    lower.includes("đăng nhập") ||
    lower.includes("login") ||
    lower.includes("session has expired") ||
    lower.includes("cloudflare") ||
    lower.includes("permission denied") ||
    /\b403\b/.test(lower)
  ) {
    return {
      category: "browser",
      errorCode: "BROWSER_AUTH_REQUIRED",
      errorMessage,
      stack,
    };
  }

  if (
    lower.includes("cdp") ||
    lower.includes("playwright") ||
    lower.includes("target closed") ||
    lower.includes("browser") ||
    lower.includes("composer") ||
    lower.includes("submit") ||
    lower.includes("upload") ||
    lower.includes("locator") ||
    lower.includes("timeout")
  ) {
    return {
      category: "browser",
      errorCode: "BROWSER_EXECUTION_ERROR",
      errorMessage,
      stack,
    };
  }

  return {
    category: "bridge",
    errorCode: "RUNTIME_ERROR",
    errorMessage,
    stack,
  };
}
