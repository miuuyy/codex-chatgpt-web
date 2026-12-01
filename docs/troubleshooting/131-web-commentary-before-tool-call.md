# 131 – Commentary trước tool call bị chặn `MIXED_TOOL_AND_TEXT_CONTENT`

**Trạng thái:** ⏳ Chờ User Test & Confirm
**Providers:** `chatgpt-web`, `web` (mọi adapter dùng `parseStrictWebResponse`)

## ⚡ TL;DR
- **Triệu chứng:** ChatGPT (GPT-5.x) hay viết lời dẫn/tóm tắt tiến độ trước `<tool_call>` hoặc tách thành 2 khối `<webResponse>` (khối chữ + khối tool) → bị hủy batch `MIXED_TOOL_AND_TEXT_CONTENT` / `MULTIPLE_RESPONSE_ENVELOPES`, tốn thêm 1 vòng retry (~30s+). Không liên quan `SafeCommandGuard` (guard chỉ chặn wildcard `Get-Content *.ext`).
- **Nguyên nhân gốc rễ:** Prompt cấm lời dẫn đi ngược thói quen preamble của model; parser fail-closed với mọi chữ trước tool frame.
- **Cách sửa:** Hợp thức hóa commentary: chữ trước tool frame đầu tiên (có/không bọc `<commentary>`) → `commentary`, phát sang Codex dưới dạng `text_delta` `phase: "commentary"`. Gộp nhiều envelope khi các khối đầu chỉ có chữ. Vẫn fail-closed với chữ chen giữa/sau tool call và commentary chứa control marker.

## Thay đổi
- `src/adapters/web/protocol/strict-response-parser.ts`: `mergeSplitResponseEnvelopes`, tách commentary bằng `LINE_START_TOOL_FRAME_REGEX`, `tool_calls.commentary?`, final answer gỡ thẻ `<commentary>` nếu có.
- `src/adapters/web/protocol/emit-response.ts`: phát commentary `phase: "commentary"` trước tool call (bridge đã hỗ trợ phase).
- `src/assistant/assistant-response-parser.ts`: gộp `commentary` vào `commentaryText`.
- `src/adapters/web/prompt/templates.ts`: đổi luật cấm lời dẫn → cho phép 1 thẻ `<commentary>` ở đầu; sửa thiếu `}` ở `buildPureConversationAnchor` (giờ alias `buildShortOutputFormatAnchor`); sửa retry prompt `DISALLOWED_COMMAND` (bỏ cấm `foreach`, guard không còn chặn); cập nhật header.
- Tests: `tests/m365-strict-response-protocol.test.ts`, `tests/m365-multi-tool-and-prompt.test.ts`, `tests/web-protocol-commentary-emit.test.ts`.

## Lưu ý
- Trường hợp 2 khối codeblock chưa có Turn Trace xác minh chuỗi raw DOM scraper trả về; logic gộp chấp nhận khoảng giữa chỉ gồm whitespace/dòng fence. Nếu vẫn lỗi, kiểm tra `sanitizedWebResponse` trong Turn Trace.
