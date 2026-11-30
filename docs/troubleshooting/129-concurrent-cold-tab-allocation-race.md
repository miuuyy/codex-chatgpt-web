# 129 — Race condition khi cấp phát browser tab đồng thời

**Trạng thái:** ⏳ Chờ User Test & Confirm

**Ngày:** 2026-11-30

## TL;DR

- Các request tạo conversation mới đồng thời có thể vượt giới hạn tab hoặc tạo trùng surface cho cùng conversation.
- Nguyên nhân: kiểm tra capacity trước khi thực hiện asynchronous creation, nhưng tab chưa xuất hiện trong `turnTabs`.
- Khắc phục bằng reservation đồng bộ trước khi cấp phát, tính reservation vào capacity và giải phóng trong `finally`.
- Regression tests đã PASS; chưa kiểm chứng trên Electron runtime thực tế sau bản sửa.

## Phạm vi

Shared launcher browser lifecycle: ChatGPT, Gemini, Google AI Studio và M365 Copilot.

## Nguyên nhân

`TurnTabManager.beginTurn()` kiểm tra số lượng tab hiện có trước khi gọi `createTurnTab()`. Trong thời gian chờ background worker host và bootstrap, request khác có thể tiếp tục kiểm tra trên cùng trạng thái chưa cập nhật.

Hai regression test ban đầu tái hiện được:

1. Bốn request M365 đồng thời đều bắt đầu cấp phát dù giới hạn provider là ba surface.
2. Hai request ChatGPT cùng conversation identity bắt đầu tạo hai surface thay vì tuần tự hóa.

Ngoài ra, việc chọn ordinal trước asynchronous readiness có thể khiến các tab đang cấp phát đồng thời nhận cùng ordinal.

## Giải pháp

- Thêm `pendingAllocations` trong `TurnTabManager`.
- Tính cả reservation chưa materialize vào giới hạn toàn cục và giới hạn provider.
- Kiểm tra reservation khi tìm conversation đang chạy.
- Không cho phép matching conversation key đơn thuần bỏ qua capacity.
- Giữ nguyên cơ chế reactive scheduler, không serialize toàn bộ provider.
- Kiểm tra lại trạng thái sau AI Studio cooldown.
- Chọn ordinal ngay trước khi tạo surface.
- Dọn reservation trong `finally`, đánh thức waiter khi cấp phát thất bại.
- Chặn thay đổi profile của provider đang cấp phát; chặn manual operation và khởi tạo external login trong giai đoạn này.
- Không thay đổi giới hạn tab, retention TTL hoặc chính sách xác thực.

## Kiểm thử

Các test sử dụng asynchronous gate để tái hiện race condition một cách xác định, không phụ thuộc tốc độ mạng.

| Kiểm thử | Kết quả |
| --- | --- |
| Hai regression test trước bản sửa | FAIL — tái hiện lỗi |
| Browser lifecycle regression suite sau bản sửa | 105/105 PASS |
| Scheduler suite sau khi bổ sung failure cleanup và profile guard | 12/12 PASS |
| `git diff --check` | PASS |
| Electron live E2E sau triển khai | Chưa chạy |

## File liên quan

- `launcher/electron/browser/turn-tab-manager.cjs`
- `launcher/electron/browser/providers/base-browser-provider.cjs`
- `launcher/electron/browser/browser-host.cjs`
- `launcher/tests/turn-tab-scheduler.test.cjs`

## Lưu ý cho Phase 5

Reservation là nền tảng bảo đảm capacity trước khi triển khai fresh conversation surface pool.
Không dùng pool hoặc prewarming để vượt giới hạn tab hiện tại.
Không coi kết quả unit test là bằng chứng cải thiện latency trên runtime thực tế.
