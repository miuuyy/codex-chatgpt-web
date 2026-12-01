# 141 — Thiếu Turn Trace khi turn bị hủy/lỗi trong pha acquire (`B06`)

**Trạng thái:** ⏳ Chờ User Test & Confirm
**Ngày:** 2026-12-01
**Phạm vi:** `src/adapters/web/engine.ts`, `src/adapters/web/execution/turn-trace-recorder.ts`, `scripts/performance-benchmark.ts` (`B06`)

## ⚡ TL;DR
- **Triệu chứng:** Benchmark `B06` (`SIGTERM` sau 500ms khi `active_browser_turns > 0`) thất bại với `unattributed_browser_turns` và `cancellation_not_verified` dù Launcher đã abort và đóng tab sạch (`status: "aborted"`).
- **Nguyên nhân gốc rễ:** `WebTurnEngine.runTurn()` chỉ gọi `traceRecorder.beginTurn()` sau khi `acquireWebTurnSurface()` trả về, nên abort trong lúc khởi tạo tab không tạo file Turn Trace để đối chiếu `threadId ↔ turnTraceId`.
- **Cách sửa:** Thêm `TurnTraceRecorder.recordEarlyTermination()` và gọi trong nhánh `catch` của `acquireWebTurnSurface()` với `capturedAt` bằng thời điểm bắt đầu acquire; đồng thời trong `scripts/performance-benchmark.ts` cho phép `B06` turn `aborted` có `modelId: undefined` (do `/v1/turn/start` chưa gửi `modelId`).

## Chi tiết kiểm chứng
- Unit test: `TurnTraceRecorder.recordEarlyTermination ghi trace aborted với capturedAt gốc khi abort lúc acquire` trong `tests/turn-trace-recorder.test.ts`.
- Live E2E: chạy lại `bun run scripts/performance-benchmark.ts --case B06 --count 1`.
