134 – Structured JSON Schema trả JSON trần bị Turndown chèn `\` cuối dòng và `&#x20;` gây lỗi `INVALID_JSON_SCHEMA_OUTPUT`

**Trạng thái:** ⏳ Chờ User Test & Confirm

**Providers:** `web` (`chatgpt`, `gemini`, `ai-studio`, `m365-copilot`), `assistant`

## ⚡ TL;DR

**Triệu chứng:** Ở lượt `STRUCTURED_JSON_OUTPUT`, ChatGPT trả về JSON hợp lệ nhưng nằm ngoài code block (`{ ... }`), khiến Turndown sinh `\` cuối dòng + `&#x20;` đầu dòng và `parseAndValidateJsonSchemaResponse()` báo lỗi `INVALID_JSON_SCHEMA_OUTPUT`.
**Nguyên nhân gốc rễ:** Prompt trước đây cho phép `(hoặc xuất JSON thuần hợp lệ)` ngoài code block, còn `unescapeTurndownMarkdown()` chưa khử hard line-break `\` trước `\n` và entity `&#x20;`/`&#32;`/`&nbsp;`.
**Cách sửa:** Siết prompt Web & Assistant Structured JSON Schema bắt buộc bọc trong DUY NHẤT 1 code block ```` ```json ... ``` ```` (cấm JSON trần), đồng thời bổ sung xử lý `\` cuối dòng và HTML space entity trong `unescapeTurndownMarkdown()` của `json-schema-response.ts`.

## Chi tiết thay đổi

1. [templates.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/prompt/templates.ts): Cập nhật `buildStructuredJsonOutputProtocol`, `STRUCTURED_JSON_OUTPUT_ANCHOR`, và `buildJsonSchemaRetryPrompt` bắt buộc đặt JSON trong code block ```` ```json ... ``` ```` (không xuất JSON trần).
2. [assistant-prompt-templates.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/assistant/assistant-prompt-templates.ts): Đồng bộ yêu cầu code block ```` ```json ... ``` ```` cho `buildAssistantStructuredJsonProtocol` và `buildAssistantFormatRetryPrompt`.
3. [json-schema-response.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/protocol/json-schema-response.ts): Bổ sung `TURNDOWN_HARD_BREAK_RE` và `TURNDOWN_SPACE_ENTITY_RE` trong `unescapeTurndownMarkdown()` để tự cứu nếu model vẫn xuất JSON trần.
4. [web-structured-output.test.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/tests/web-structured-output.test.ts) & [response-parse-diagnostics.test.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/tests/response-parse-diagnostics.test.ts): Bổ sung assertion prompt và test case Turndown `\` + `&#x20;`.
