140 – Gỡ khuyến khích `<commentary>` khỏi prompt và chặn viết báo cáo từng phần chung với tool call (`rp_5260be79`)

**Trạng thái:** ⏳ Chờ User Test & Confirm

**Providers:** `web` (`chatgpt`, `gemini`, `ai-studio`, `m365-copilot`), `prompt`, `protocol`

## ⚡ TL;DR

**Triệu chứng:** Từ sau commit `b9a77d0`, ChatGPT thường viết báo cáo từng phần (`## 2.`, `## 3.`, bảng Markdown) rải vào `commentary` của các Action Turn rồi dừng cụt ở cuối (case `rp_5260be79-986f-42d2-b7e7-6dedfe367d0f`) với 2 câu nhận xét ngắn thay vì bản tổng kết hoàn chỉnh.
**Nguyên nhân gốc rễ:** Prompt (`templates.ts`) chủ động gợi ý viết `<commentary>` ở mọi Action Turn và `buildFormatRetryPrompt`, còn `strict-response-parser.ts` cho phép gộp mọi văn bản trước tool call không giới hạn độ dài hay heading/bảng.
**Cách sửa:** Gỡ lời khuyến khích `<commentary>` khỏi `templates.ts` (yêu cầu chỉ viết báo cáo ở Final Answer cuối cùng); đồng thời bổ sung `isReportLikeCommentary()` trong `strict-response-parser.ts` chỉ cứu hộ lời dẫn ngắn (`<= 800` ký tự, không có Markdown heading/bảng) và từ chối báo cáo từng phần lẫn với tool call (`MULTIPLE_RESPONSE_ENVELOPES` / `MIXED_TOOL_AND_TEXT_CONTENT`).

## Chi tiết thay đổi

1. [templates.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/prompt/templates.ts): Gỡ `<commentary>` mẫu & hướng dẫn viết commentary ở `buildUnifiedToolProtocol`, `buildShortOutputFormatAnchor` và `buildFormatRetryPrompt`.
2. [strict-response-parser.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/protocol/strict-response-parser.ts): Thêm `isReportLikeCommentary()` chặn commentary > `800` ký tự hoặc chứa Markdown heading `#`/`##` hoặc bảng Markdown trong `mergeSplitResponseEnvelopes()` và `parseStrictWebResponse()`.
3. [m365-multi-tool-and-prompt.test.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/tests/m365-multi-tool-and-prompt.test.ts) & [m365-strict-response-protocol.test.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/tests/m365-strict-response-protocol.test.ts): Cập nhật assertion prompt và thêm test tái hiện `turn-009` + commentary quá dài/heading.
