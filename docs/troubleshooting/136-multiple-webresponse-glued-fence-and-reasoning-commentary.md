136 – Lỗi parse 3 khối `<webResponse>` ngăn bởi fence dính (`rp_f2e85c6a`) và chuyển `commentary` sang `reasoning` summary

**Trạng thái:** ⏳ Chờ User Test & Confirm

**Providers:** `web` (`chatgpt`, `gemini`, `ai-studio`, `m365-copilot`), `bridge`

## ⚡ TL;DR

**Triệu chứng:** Case `rp_f2e85c6a-02ae-4632-97a2-77f08bc43c88` bị parse nhầm 3 khối `<webResponse>` (ngăn bằng ``````xml dính liền) thành `final_answer` làm rò `<tool_call>` ra UI; ngoài ra `commentary` hiển thị thành tin nhắn thường thay vì thu gọn khi ra `final_answer`.
**Nguyên nhân gốc rễ:** `containsSiblingEnvelope` chỉ match `/<\/webResponse>\s*<webResponse>/` nên bỏ lọt fence dính giữa các khối và khiến `stripMarkdownCode()` nuốt mất `<tool_call>`; còn `emitWebProtocolResponse` phát `text_delta` `phase: "commentary"` thay vì `reasoning` summary và `normalizeFinalAnswerContent` chưa ẩn `<commentary>` trong `final_answer`.
**Cách sửa:** Siết `containsSiblingEnvelope` với `SIBLING_ENVELOPE_REGEX` + `hasStandaloneEnvelopeCloseBeforeReopen` để fail-closed `MULTIPLE_RESPONSE_ENVELOPES`, xóa khối `<commentary>...</commentary>` ngoài code trong `final_answer`, và chuyển `commentary` tool call sang `thinking_delta` (`forceVisibleSummary: true`) đi qua `bridge.ts` thành `type: "reasoning"`.

## Chi tiết thay đổi

1. [strict-response-parser.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/protocol/strict-response-parser.ts): Thêm `SIBLING_ENVELOPE_REGEX` và `hasStandaloneEnvelopeCloseBeforeReopen()`, bổ sung `stripCommentaryBlocksOutsideMarkdownCode()` cho `normalizeFinalAnswerContent()`.
2. [types.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/types.ts), [emit-response.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/protocol/emit-response.ts), [bridge.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/bridge.ts): Thêm `forceVisibleSummary?: boolean` cho `thinking_delta`, phát `commentary` thành `thinking_delta` (`forceVisibleSummary: true`) để vượt qua `hideThinkingSummary` khi Codex không gửi `reasoning.summary`.
3. [templates.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/prompt/templates.ts): Cập nhật `buildShortOutputFormatAnchor()` nhấn mạnh cấm viết chữ sau tool call (kể cả câu chờ `<tool_result>`) và giữ độ dài gọn.
4. [m365-strict-response-protocol.test.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/tests/m365-strict-response-protocol.test.ts) & [web-protocol-commentary-emit.test.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/tests/web-protocol-commentary-emit.test.ts): Bổ sung regression test cho `rp_f2e85c6a`, ẩn `<commentary>` ở `final_answer`, và emit/bridge `thinking_delta` `forceVisibleSummary`.
