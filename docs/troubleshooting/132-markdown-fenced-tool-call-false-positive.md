132 – Tool call minh họa trong Markdown fence bị nhận nhầm là action

**Trạng thái:** ⏳ Chờ User Test & Confirm

**Providers:** `m365-copilot`, `web` (mọi adapter dùng `parseStrictWebResponse`)

## ⚡ TL;DR

**Triệu chứng:** Nội dung commentary chứa ví dụ `<tool_call>` trong Markdown fenced code block bị parser nhận là tool frame thật, dẫn đến cắt sai commentary hoặc trả lỗi protocol.

**Nguyên nhân gốc rễ:** Parser dùng regex tìm tool frame ở đầu dòng nhưng không theo dõi trạng thái đang nằm trong fenced code block.

**Cách sửa:** Thay regex bằng scanner theo từng dòng, bỏ qua `<tool_call>` và `<custom_tool_call name="apply_patch">` bên trong fence bằng backtick hoặc dấu ngã; chỉ parse tool frame thật nằm ngoài fence.

## Thay đổi

- `src/adapters/web/protocol/strict-response-parser.ts`
  - Thêm `findFirstLineStartToolFrameOutsideMarkdownCode()`.
  - Theo dõi ký tự và độ dài fence đang mở.
  - Chỉ trả vị trí tool frame ở đầu dòng khi không nằm trong fence.
  - Giữ nguyên cơ chế fail-closed cho control marker không hợp lệ.

- `tests/m365-strict-response-protocol.test.ts`
  - Bổ sung ca ví dụ `<tool_call>` trong Markdown fence, theo sau bởi tool call thật.
  - Bổ sung các transcript thực tế có commentary, split envelope và lệnh PowerShell.

## Xác minh

- `git diff --check`: PASS.
- `bun test tests/m365-strict-response-protocol.test.ts`: 38 PASS, 0 FAIL, 118 assertions.

## Lưu ý

- Test hiện tập trung vào fence bằng backtick; nên bổ sung coverage riêng cho `~~~`, CRLF, fence chưa đóng, custom tool call trong fence và marker có indentation.
- Chưa chạy toàn bộ test suite.
