# 128 — ChatGPT chọn nhầm camera input khi đính kèm nhiều ảnh

**Trạng thái:** ⏳ Chờ User Test & Confirm

**Ngày:** 2026-11-30

## TL;DR

- Upload một ảnh thành công nhưng upload hai ảnh trả HTTP 502.
- Selector `input[type="file"][accept*="image"]` kết hợp `.first()` chọn nhầm input camera `Take a photo`.
- Input camera không có thuộc tính `multiple`, dẫn đến lỗi `Non-multiple file input can only accept single file`.
- Loại bỏ camera input, yêu cầu `multiple` khi upload batch và kiểm tra capability của file chooser trước khi nạp file.

## Evidence

- Cold turn, một ảnh: HTTP 200, nhận diện chính xác marker `099D65157E`, duration 22740 ms.
- Resume turn, hai ảnh: HTTP 502 sau 529 ms.
- Diagnostic với hai ảnh mới: HTTP 502 sau 4974 ms, xác nhận lỗi `setInputFiles`.
- Locator thực tế trỏ tới input có `accept="image/*"`, `capture="environment"` và `aria-label="Take a photo"`.

Reports:

- `output/phase41-attachment-1796034391585.jsonl`
- `output/phase41-attachment-resume-diagnostic-1796034530008.jsonl`

## Root cause

CSS selector list trả kết quả theo thứ tự DOM, không theo thứ tự ưu tiên của các selector trong chuỗi. Vì vậy `.first()` có thể chọn camera input trước file upload input.

Playwright không cho phép nạp nhiều file vào input không hỗ trợ `multiple`.

## Thay đổi

- `src/adapters/chatgpt/selectors.ts`: loại trừ input có `capture`, nhãn `Take a photo` hoặc thuộc tính `disabled`.
- `src/adapters/chatgpt/attachments.ts`: yêu cầu `[multiple]` khi có nhiều ảnh, kiểm tra `fileChooser.isMultiple()` trước khi nạp batch.
- Bổ sung abort check và timeout 8000 ms cho thao tác nạp file.
- Không tự retry upload sau lỗi, không gửi từng phần hoặc bỏ qua ảnh để tiếp tục submit prompt.
- Giữ nguyên cơ chế kiểm tra upload settlement và giới hạn tối đa ba ảnh.

## Validation

- Browser worker, ChatGPT adapter và V2 Responses: 32 PASS, 0 FAIL, 273 assertions.
- TypeScript typecheck: PASS.
- Git diff check: PASS.
- Live regression sau bản sửa: PASS 6/6 requests qua hai lần restart runtime.

### Live regression — 2026-11-30

| Kịch bản | Lần 1 (PID 6888) | Lần 2 (PID 32664) |
| --- | --- | --- |
| Cold turn, 1 ảnh | PASS — 25782 ms | PASS — 26069 ms |
| Resume, 2 ảnh | PASS — 17552 ms | PASS — 18802 ms |
| Resume, 3 ảnh | PASS — 17994 ms | PASS — 16997 ms |

- Tất cả 6 requests trả HTTP 200.
- Nhận diện chính xác 12/12 marker theo thứ tự attachment.
- Conversation ID ổn định trong mỗi đợt kiểm thử và khác nhau giữa hai đợt.
- Không tái diễn lỗi non-multiple file input.
- Client không thực hiện retry.
- Profile kiểm thử: `default` (Plus), API `/v2/responses`.
- Chưa kiểm chứng độc lập số lần submit/upload ở browser bằng trace.

Evidence:

- `output/phase42-attachment-1796034968226.jsonl`
- `output/phase42-attachment-retest-1796035343417.jsonl`

## Acceptance

1. Cold turn với một ảnh tổng hợp: nhận diện chính xác nội dung ảnh.
2. Resume cùng conversation với hai ảnh mới: nhận diện đủ nội dung theo thứ tự.
3. Upload ba ảnh trong một request: nhận diện đủ ba marker.
4. Không chọn camera input.
5. Không phát sinh duplicate submit hoặc upload retry ngoài ý muốn.
6. Gateway trở về trạng thái không có active turn.

## Giới hạn

Unit test sử dụng mock locator và file chooser. Live regression xác nhận kết quả upload thực tế thông qua nội dung ảnh được nhận diện, nhưng chưa ghi trace xác định input DOM cụ thể được chọn. Nếu giao diện không cung cấp input hoặc file chooser hỗ trợ multiple thì thao tác sẽ thất bại rõ ràng thay vì âm thầm bỏ ảnh.

Kiểm thử raw API không thay thế nghiệm thu attachment qua `/v1/responses` hoặc Codex CLI. Chưa xác minh Free attachment, quota upload hoặc retry attachment trên môi trường live.

Liên quan: [119 — Bảo toàn ảnh đính kèm qua retry](119-chatgpt-first-turn-image-attachments-lost-on-retry.md).
