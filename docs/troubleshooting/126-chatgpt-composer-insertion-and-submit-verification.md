# 126 — ChatGPT Composer mất nội dung trước khi gửi prompt

**Trạng thái:** ⏳ Chờ User Test & Confirm

**Ngày:** 2026-11-30

## TL;DR

- B04 lần đầu có failed turn với prompt dài 13.897 ký tự; CLI retry thành công.
- Worker cũ có thể chọn nhầm editor, chỉ kiểm tra 80% độ dài prompt ngắn và chưa xác minh nội dung prompt dài.
- Lỗi đọc DOM từng bị coi là composer trống; timeout khi click Send có thể dẫn đến click lại.
- Phase 4 bổ sung xác minh nội dung composer, phân biệt lỗi đọc và nội dung trống, chỉ click Send một lần trong mỗi lần gọi submit.
- Chưa xác định nguyên nhân gốc của sự cố B04 trên browser thật.

## Evidence

- Failed trace: `YZXCSbgneMcvlqw_`.
- Error: `[chatgpt-worker] Composer trống trước khi bấm nút Send.`
- Report: `output/performance/1796025722972-9043b3da/B04-ea603493-bbd6-406a-b401-8827ee2d310e.json`.
- B04 lần thứ hai không tái diễn.

## Thay đổi

File: `src/adapters/chatgpt/chatgpt-browser-worker.ts`.

1. Thao tác trên locator của composer đang hiển thị, không fallback sang editor ẩn.
2. Kiểm tra editor còn kết nối DOM, có thể chỉnh sửa và đã nhận focus trước khi chèn prompt dài.
3. Đối chiếu toàn bộ ký tự không phải whitespace sau insertion; không dùng ngưỡng 80% độ dài.
4. Poll lại composer hiện tại khi có remount hoặc lỗi đọc tạm thời.
5. Chỉ thực hiện một lần click Send; sau đó quan sát Stop button hoặc generation request.
6. Không coi composer rỗng là bằng chứng gửi thành công.
7. Bỏ thao tác Space/Backspace lặp lại trong submit.
8. Log metadata độ dài và trạng thái click, không log nội dung prompt.

Không sửa nội dung Markdown gửi đi. So sánh bỏ whitespace chỉ phục vụ xác minh DOM, không chứng minh mọi khoảng trắng được bảo toàn.

## Giới hạn

- Chưa có bảo đảm exactly-once giữa các HTTP request độc lập do client retry.
- Chưa thay đổi retry policy của shared engine hoặc Codex CLI.
- Cần kiểm chứng trên DOM thực tế, đặc biệt prompt dài, multiline, attachment và concurrent tabs.

## Validation

- Unit regression hiện tại: 25 PASS, 0 FAIL, 174 assertions cho browser worker và document capability cache.
- Test mới kiểm tra click timeout nhưng generation đã bắt đầu và composer remount trước khi gửi.
- Live E2E lần 1 sau restart: FAIL tại bước submit.

## Phase 4.1 — Regression phát hiện sau restart (16:32)

- Thread: `01a22bcc-291d-7832-a11b-014f304e4a1b`.
- Failed trace: `IwH9YSAeb-7glQIm`, duration 29.650 ms.
- Error: `Không thể xác nhận prompt đã được gửi trong 15 giây (clickAttempted=true, composerLength=885)`.
- Codex CLI tự retry; agent đã hủy invocation để tránh gửi trùng khi trạng thái dispatch chưa rõ.
- Retry trace: `VYffLRYo_4pXOo9g`, aborted.
- Gateway sau khi hủy: health OK, active HTTP turns = 0, active browser turns = 0.

### Phân tích

Phase 4 đánh dấu clickAttempted trước khi gọi Playwright click. Nếu click thất bại trong giai đoạn kiểm tra actionability, worker không phân biệt được với timeout sau dispatch và chỉ tiếp tục quan sát.

Đây là điểm yếu đã xác định trong implementation, chưa phải bằng chứng rằng actionability timeout là nguyên nhân thực tế của failed trace. Metadata cũ không đủ để phân biệt.

### Bản sửa bổ sung

1. Thực hiện Playwright click với `trial: true` để kiểm tra actionability trước khi dispatch.
2. Cho phép retry giai đoạn trial trong deadline hiện có vì trial không gửi click.
3. Đọc lại composer và đối chiếu toàn bộ ký tự không phải whitespace với prompt dự kiến ngay trước dispatch.
4. Kiểm tra Stop button và generation request trước dispatch.
5. Tăng timeout của click thật từ 1.500 ms lên tối đa 4.000 ms trong deadline hiện có.
6. Sau khi thử dispatch click thật, tuyệt đối không click lại trong cùng submit.
7. Bổ sung metadata `clickOutcome`, `trialFailures` và độ dài composer quan sát được.

Không fallback CDP click, force click hoặc keyboard submit sau dispatch không xác định.

### Validation bổ sung

- ChatGPT browser worker suite: 16 PASS, 0 FAIL, 122 assertions.
- Typecheck: PASS.
- Git diff check: PASS.
- Unit test xác nhận trial có thể retry nhưng click thật chỉ thực hiện một lần.
- Unit test xác nhận composer bị thay đổi sau trial không được gửi.
- Live E2E bản sửa bổ sung: smoke test PASS sau restart lúc 16:47.
- Exactly-once giữa các HTTP request độc lập vẫn chưa được bảo đảm.

### Kết quả live Phase 4.1

Gateway PID `38344`, khởi động lúc 16:47:24.

| Kịch bản | Kết quả |
| --- | --- |
| Submit prompt dài 13.813 ký tự | PASS |
| Submit hai protocol retry prompts, mỗi prompt 900 ký tự | PASS |
| Strict protocol của invocation đầu tiên | FAIL — MISSING_TRANSPORT_FENCE |
| Smoke test với prompt tuân thủ transport protocol | PASS |
| Submit prompt dài 13.915 ký tự | PASS |
| Protocol retry của smoke test thành công | 0 |
| Gateway cleanup | PASS |

Invocation đầu tiên nhận được đúng marker `PHASE41SMOKE1649` trong cả ba attempt nhưng thiếu transport wrapper. Không tái diễn lỗi submit timeout.

Invocation thứ hai:

- Thread: `01a22bdf-4744-7f71-9587-400e4193549d`.
- Trace: `4sWtTQSmJQp-DcjF`.
- Model yêu cầu: `chatgpt/gpt-6.2`.
- Final answer: `PHASE41PASS1652`.
- CLI exit code: 0.
- Trace status: completed.
- Duration: 109.523 ms.
- Parsed protocol: final_answer.
- Active HTTP/browser turns sau test: 0/0.

Sử dụng provider override `phase41-local` chỉ trên dòng lệnh để tắt CLI retry, vì Codex không cho override provider tích hợp `openai`. Không thay đổi cấu hình lưu trữ.

Kết luận: đã xác minh smoke test gửi prompt và nhận phản hồi thành công sau bản sửa Phase 4.1. Chưa xác nhận độ ổn định qua concurrency, retained reuse, attachment hoặc cải thiện latency. Không sử dụng duration của smoke test này làm baseline performance.

## Acceptance

- Prompt ngắn và prompt dài được gửi đầy đủ.
- Không click Send lần hai trong cùng một lần submit.
- Không gửi khi composer chưa đọc được hoặc đang trống.
- Không mất attachment.
- B04/B05 chạy lại sau restart, không có failed turn do composer.
- Giữ nguyên scheduler, profile isolation và document cache guard.
