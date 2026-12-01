137 – Mở rộng Response Parse Diagnostics thành Unified Turn Diagnostics có `category` (Phương án A)

**Trạng thái:** ⏳ Chờ User Test & Confirm

**Providers:** `web`, `diagnostics`, `launcher`, `electron`

## ⚡ TL;DR

**Triệu chứng:** `ResponseParseDiagnostics` trước đây chỉ ghi nhận lỗi khi đã có `rawResponse` đi qua parser, còn các lỗi tầng Browser (`BrowserHardTimeoutError`, Model Picker, auth), Quota/Failover và `loop_guard` chưa xuất hiện trên màn hình Diagnostics của Launcher.
**Nguyên nhân gốc rễ:** Schema `ResponseParseLogRecord` và `WebTurnEngine` chưa phân biệt `category`/`severity` và chưa có nhánh ghi nhận runtime events ở các khối `catch`/guard ngoài bước parse.
**Cách sửa:** Mở rộng `types.ts`, `ResponseParseLogStore` và `ResponseParseDiagnostics` hỗ trợ `category` (`parse | browser | quota | loop_guard | bridge`), `severity`, `stack`, `recordRuntimeEvent()` và `recordRuntimeError()` (tự động bỏ qua `AbortError`); gắn ghi log tại `WebTurnEngine` và thêm bộ lọc **Category** + hiển thị `Runtime error`/`Warning`/`Stack trace` trong `ResponseParseSurface.tsx` (tương thích ngược log cũ mặc định `category = "parse"`).

## Chi tiết thay đổi

1. [types.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/diagnostics/types.ts), [runtime-error-classifier.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/diagnostics/runtime-error-classifier.ts), [response-parse-log-store.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/diagnostics/response-parse-log-store.ts), [response-parse-diagnostics.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/diagnostics/response-parse-diagnostics.ts): Hỗ trợ ghi `runtime_error` / `warning` có phân loại `category`, `severity`, `stack` cùng tệp `response-parse.jsonl`.
2. [engine.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/engine.ts): Ghi runtime error trong `catch (attemptError)` & turn `catch (error)`, cảnh báo `QUOTA_PROFILE_FAILOVER`, và `loop_guard` (`REPEATED_FAILED_TOOL_NUDGE` / `LOOP_GUARD_ABORTED`).
3. [response-parse-store.cjs](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/electron/infra/response-parse-store.cjs), [types.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/src/types.ts), [ResponseParseSurface.tsx](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/src/components/ResponseParseSurface.tsx), [styles.css](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/src/styles.css): Bổ sung filter `Category`, cột `Category`, trạng thái `Parse error` / `Runtime error` / `Warning`, `Errors` summary và `Stack trace` trong Overview.
4. [response-parse-diagnostics.test.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/tests/response-parse-diagnostics.test.ts) & [response-parse-diagnostics.test.cjs](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/tests/response-parse-diagnostics.test.cjs): Bổ sung test phân loại runtime, lọc category và tương thích ngược log cũ.
