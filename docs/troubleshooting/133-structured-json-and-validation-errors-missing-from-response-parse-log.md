133 – Lỗi parse Structured JSON Schema và lỗi hậu kiểm validation không ghi vào Response Parse Diagnostics

**Trạng thái:** ⏳ Chờ User Test & Confirm

**Providers:** `web` (`chatgpt`, `gemini`, `ai-studio`, `m365-copilot`), `assistant`

## ⚡ TL;DR

**Triệu chứng:** Turn gặp lỗi `INVALID_JSON_SCHEMA_OUTPUT` (hoặc lỗi hậu kiểm `UNKNOWN_TOOL`, `INVALID_TOOL_CALL`, `UNEXPECTED_PROPOSED_PLAN`) có xuất hiện trong Turn Trace và retry trên ChatGPT, nhưng không hiện bản ghi nào trong `response-parse.jsonl` / màn hình **Diagnostics → Response Parser**.
**Nguyên nhân gốc rễ:** Nhánh `structuredOutputFormat` gọi trực tiếp `parseAndValidateJsonSchemaResponse()` và `return` sớm trước lớp `ResponseParseDiagnostics`, đồng thời `WebTurnEngine` và `AssistantResponsesService` chỉ ghi log trước bước `validateWebProtocolResponse()` nên bỏ sót các lỗi validation phát sinh ở tầng sau.
**Cách sửa:** Bổ sung `ResponseParseDiagnostics.parseJsonSchema()`, chuyển cả `WebTurnEngine` và `AssistantResponsesService` sang gọi `parseJsonSchema()`, và dời `responseParseDiagnostics.record()` xuống sau khi `validateWebProtocolResponse()` / kiểm tra `<proposed_plan>` hoàn tất tại mọi nhánh trả về.

## Chi tiết thay đổi

1. [response-parse-diagnostics.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/diagnostics/response-parse-diagnostics.ts): Thêm `parseJsonSchema()` bọc `parseAndValidateJsonSchemaResponse()` kèm đo `parserDurationMs`.
2. [engine.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/engine.ts): Dùng `responseParseDiagnostics.parseJsonSchema()` cho nhánh `structuredOutputFormat`; ghi `responseParseDiagnostics.record()` cho cả `limitError`, `pendingDescribeCalls` và `validatedResult`.
3. [assistant-responses-service.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/assistant/assistant-responses-service.ts): Dùng `responseParseDiagnostics.parseJsonSchema()` cho `structuredFormat` và ghi `responseParseDiagnostics.record()` khi `validateWebProtocolResponse()` trả `protocol_error`.
4. [response-parse-diagnostics.test.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/tests/response-parse-diagnostics.test.ts): Bổ sung test `ResponseParseDiagnostics.parseJsonSchema()` cho cả JSON hợp lệ và JSON hỏng kiểu Turndown.
