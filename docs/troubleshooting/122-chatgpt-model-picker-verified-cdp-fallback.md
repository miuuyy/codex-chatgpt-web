# 122 — ChatGPT Model Picker timeout và Verified CDP Click Fallback

> **Trạng thái:** ⏳ Chờ User Test & Confirm
> **Phạm vi:** `chatgpt`, `web`, `playwright`, `cdp`, `performance`
> **Keywords:** `clickWithVerifiedCdpFallback`, `Input.dispatchMouseEvent`, `TimeoutError`, `hit-test`

## ⚡ TL;DR

1. **Triệu chứng:** Model Picker đã visible và enabled nhưng Playwright click vẫn timeout sau 2 giây trên Launcher chạy nền.
2. **Nguyên nhân:** Quan sát thực tế cho thấy độ trễ xử lý input trong browser; raw CDP mouse events có thể mở menu sau khi Playwright timeout. Cơ chế nội bộ Chromium gây độ trễ chưa được xác định chắc chắn.
3. **Cách sửa:** Giữ Playwright làm đường chính; khi timeout, xác minh trạng thái DOM trước khi fallback sang CDP, kiểm tra hit-test và xác nhận kết quả sau click.

## Thiết kế Phase 2

- [verified-cdp-click.ts](../../src/adapters/web/browser/verified-cdp-click.ts): Shared Web Browser helper, không phụ thuộc selector hoặc logic của provider.
- [capability-picker.ts](../../src/adapters/chatgpt/capability-picker.ts): Áp dụng helper cho ba vị trí mở Model Picker.
- [verified-cdp-click.test.ts](../../tests/verified-cdp-click.test.ts): Unit tests kiểm chứng fallback, cancellation và cleanup.

### Luồng xử lý

1. Thử Playwright locator click với timeout hiện tại.
2. Nếu timeout, kiểm tra postcondition:
   - `satisfied`: UI đã đạt trạng thái mong muốn, không click thêm.
   - `ready`: Được phép thực hiện fallback nếu target vượt qua hit-test.
   - `unsafe`: Dừng và báo lỗi.
3. Tạo CDP session gắn với đúng Page hiện tại.
4. Kiểm tra target còn kết nối với DOM, enabled, nằm trong viewport, không bị che.
5. Gửi mouseMoved, kiểm tra lại trạng thái và tọa độ, sau đó mới gửi mousePressed/mouseReleased.
6. Xác nhận postcondition trong giới hạn thời gian và dọn dẹp CDP session.

Không sử dụng force click, DOM click, bringToFront hoặc thay đổi focus của tab khác.
Không tự động lặp mousePressed khi fallback thất bại.

## Khả năng mở rộng

Helper nằm trong Shared Web Browser layer. Gemini, Google AI Studio, M365 Copilot và các Web Adapter mới có thể tích hợp mà không cần sao chép logic CDP.

Mỗi provider phải cung cấp hàm `readState()` riêng để xác định ba trạng thái `satisfied`, `ready`, `unsafe`. Chỉ tích hợp khi có postcondition đáng tin cậy.

Phase 2 hiện chỉ kích hoạt cho ChatGPT Model Picker. Không thay đổi các adapter khác và không tự động áp dụng cho nút Send, Submit, Delete hoặc các thao tác có side effect không thể đảo ngược.

Capability Document Cache của Phase 1 vẫn đặc thù ChatGPT; chỉ nên tách thành shared abstraction sau khi xác định lifecycle và DOM contract của provider thứ hai.

## Kết quả kiểm thử

| Hạng mục | Kết quả |
| --- | --- |
| Unit tests cho shared helper | 13 PASS |
| Regression tests | 67 PASS |
| TypeScript typecheck | PASS |
| Git diff check | PASS |
| Chromium fixture: click thông thường | 148 ms, 1 press |
| Chromium fixture: timeout sau khi menu đã mở | 59 ms, không click thêm |
| Chromium fixture: Playwright TimeoutError thật, overlay được gỡ | 395 ms, CDP recovery thành công |
| Chromium fixture: overlay vẫn che target | 371 ms, từ chối fallback, 0 press |

## Giới hạn và nghiệm thu

- Các phép đo Chromium sử dụng HTML fixture cô lập với timeout 350 ms, không phải benchmark ChatGPT production.
- Không bảo đảm loại bỏ hoàn toàn race giữa thao tác UI bên ngoài và CDP dispatch.
- Timeout của Promise không đồng nghĩa hủy được CDP command đang thực thi.
- Chưa xác nhận hiệu quả Phase 2 trên Gateway/Launcher đã nạp code mới.
- Cần E2E Codex CLI kết hợp Phase 1 và Phase 2, kiểm tra retained turns, reconnect, model switch và timeout trên Launcher thực tế.
