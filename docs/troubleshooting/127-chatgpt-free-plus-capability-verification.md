# 127 — Xác minh capability ChatGPT Free và Plus

**Trạng thái:** ⏳ Chờ User Test & Confirm

**Ngày:** 2026-11-30

## TL;DR

- B05 ghi nhận một failed turn do Model Switcher chưa sẵn sàng trong thời gian chờ 5 giây.
- Kiểm thử multi-profile cho thấy Plus sử dụng Model Switcher, Free sử dụng Think Toggle.
- Phase 4 tăng readiness timeout lên 10 giây, xác minh trạng thái thực tế trước và sau thao tác.
- Không dùng fuzzy substring matching giữa GPT-6 và GPT-6.2.
- Không cache capability khi chưa xác minh được effort attribute.

## Evidence

- B05 failed trace: `SPCo6dgCwNoF_GVU`.
- Model selection mất 5157.48 ms trước khi báo lỗi.
- CLI retry thành công với trace `0VR2E21eH2Hn5SFw`.
- Kiểm thử multi-profile xác nhận Plus picker có thể còn disabled sau 2 giây và Free chuyển từ picker placeholder sang Think Toggle.

## Thay đổi

File chính: `src/adapters/chatgpt/capability-picker.ts`.

- Chờ Model Switcher hoặc Think Toggle hợp lệ.
- Không suy diễn account-default khi thiếu cả hai control.
- Free chỉ chấp nhận account-default route; Think Toggle phải hiển thị duy nhất, enabled và có aria-pressed hợp lệ.
- Sau khi click Think, poll trạng thái mà không click lại khi timeout.
- Plus xác minh radio checked và label tương ứng model yêu cầu sau khi chuyển.
- Hỗ trợ model radio view đã mở mà không cần click lại view toggle.
- Legacy slider không được suy diễn bounds mặc định khi đọc DOM thất bại.
- Không báo effort thành công chỉ vì slider không xuất hiện.
- Giữ nguyên document cache guard; cache cục bộ yêu cầu effort attribute khớp chính xác.

## Validation

- Regression: 25 PASS, 0 FAIL, 174 assertions.
- Live capability Phase 4.1: 9/9 PASS.
- Live raw API multi-profile: 4/4 PASS.

## Kết quả live Phase 4.1 — 2026-11-30

### Plus — profile default

| Kịch bản | Duration (ms) | Kết quả |
| --- | ---: | --- |
| Cold GPT-6.2 Instant | 3387 | PASS |
| GPT-6.2 Medium | 596 | PASS |
| GPT-6.2 High | 487 | PASS |
| Chuyển sang GPT-6 Instant | 1305 | PASS |
| Chuyển lại GPT-6.2 Instant | 1056 | PASS |

Picker trả về modelSelected và effortAdjusted thành công; DOM effort attribute khớp yêu cầu ở cả năm trường hợp.

### Free — profile p2

| Kịch bản | Duration (ms) | Kết quả |
| --- | ---: | --- |
| Think OFF | 2020 | PASS |
| Think ON | 2011 | PASS |
| Think OFF | 777 | PASS |
| Từ chối chuyển GPT-6 | 25 | PASS |

DOM aria-pressed khớp trạng thái yêu cầu. Không xác nhận backend model version hoặc mức Medium/High riêng biệt trên Free.

Probe sử dụng hai browser lease mới, không gửi prompt, cleanup PASS. Lần chạy probe đầu tiên bị HTTP 400 do conversationKey không đúng định dạng; đã sửa script kiểm thử sang SHA-256 hex, không thay đổi production validation.

### Multi-profile raw API

Hai profile được pin tường minh, sử dụng cùng logical conversation key và hai conversation riêng biệt.

| Profile | Cold request (ms) | Resume request (ms) |
| --- | ---: | ---: |
| default | 29072 | 21214 |
| p2 | 16170 | 4923 |

- HTTP 200, exact marker: 4/4 PASS.
- Conversation ID được giữ nguyên khi resume trên từng profile.
- Conversation ID khác nhau giữa hai profile dù cùng logical key.
- Hai resume request overlap 4923 ms ở phía HTTP client.
- Active profile vẫn là default.
- Gateway PID 38344, health OK, active HTTP/browser turns 0/0.
- Không có performance recording đang chạy.

Evidence:

- `output/phase41-capability-1796033771576.jsonl`.
- `output/phase41-capability-e2e-1796033862765.jsonl`.

Giới hạn: raw API report chưa có trace header để xác minh browser tab reuse, cache hit hoặc thời gian thực thi đồng thời bên trong browser. Cần B03/B04/B05 để nghiệm thu các tiêu chí performance này. Không coi thời gian HTTP request là kết quả benchmark tài nguyên.

## Giới hạn

- Think Toggle chỉ xác minh trạng thái bật/tắt thinking, không xác minh backend model version hoặc mức Medium/High riêng biệt.
- Readiness timeout dài hơn có thể tăng latency khi UI thực sự lỗi.
- Chưa xác định nguyên nhân cold document cache commit thất bại.
- Không thay đổi profile routing, quota policy hoặc scheduler.

## Acceptance

1. Plus: kiểm tra cold start, retained cache, chuyển model và effort thực tế.
2. Free: bật/tắt Think, từ chối model không khả dụng.
3. Hai profile chạy đồng thời không sai routing hoặc conversation.
4. B05 chạy lại không phát sinh lỗi readiness trong workload tương đương.
