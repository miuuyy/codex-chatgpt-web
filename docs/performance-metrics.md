# Performance Metrics – P8

> **Status:** Review required – implementation và automated tests đã kiểm tra, chờ UI E2E và baseline thực tế.
> **Last verified:** 2026-11-30
> **Verified against:** Working tree `feature/performance-metrics`, base commit `eaa39cd`.
> **Source of truth:** `PerformanceStore`, `PerformanceResourceCollector`, `BrowserControlServer`, `TurnTabManager`, `PerformanceTurnContext`, `PerformanceSurface` và các automated tests tương ứng.

## 1. Mục tiêu

Đo hiệu năng hiện tại trước khi thay đổi thuật toán cấp phát browser tab, warm pool hoặc preload.

P8 triển khai observability theo nguyên tắc metrics-first:

- Recording mặc định tắt.
- Người dùng chủ động bắt đầu và kết thúc recording.
- Không thay đổi scheduler, eviction policy, giới hạn concurrency hay warm grace period.
- Không mở thêm browser tab, CDP connection hoặc truy vấn DOM chỉ để thu thập metrics.
- Không sử dụng dữ liệu giả để hiển thị dashboard.

## 2. Kiến trúc

```mermaid
flowchart TD
    UI[Performance Surface] <-->|IPC qua preload| IPC[IpcRouter]
    IPC --> Store[PerformanceStore]
    Collector[PerformanceResourceCollector] --> Store
    Electron[Electron app.getAppMetrics] --> Collector
    Host[BrowserHost và Scheduler] --> Collector
    Tabs[TurnTabManager] --> Store
    Worker[Browser Worker] --> Context[PerformanceTurnContext]
    Context --> Lifecycle[Launcher Runtime Lifecycle]
    Lifecycle -->|Authenticated turn control| Control[BrowserControlServer]
    Control --> Store
    Store -->|Async batch write| History[performance-history.json]
```

Electron Main sở hữu recording session và persistence. Core runtime chỉ thu thập timing chi tiết khi launcher trả về `performanceRecordingId`.

### Thành phần

| Thành phần | Trách nhiệm |
| --- | --- |
| `launcher/electron/infra/performance-store.cjs` | Recording lifecycle, giới hạn lịch sử, allowlist dữ liệu, persistence |
| `launcher/electron/infra/performance-resource-collector.cjs` | CPU, working set, process count, tab state, scheduler waiters |
| `launcher/electron/browser/control-server.cjs` | Đo acquisition và lease duration, hợp nhất timing từ runtime |
| `launcher/electron/browser/turn-tab-manager.cjs` | Ghi lifecycle tab, thời gian chờ và cấp phát |
| `src/adapters/web/execution/performance-turn-context.ts` | Timing theo Page và browser lease |
| `launcher/src/components/PerformanceSurface.tsx` | Dashboard và recording controls |

## 3. Dashboard

Menu **Performance** độc lập với Usage.

| View | Nội dung |
| --- | --- |
| Overview | Electron CPU, working set, running/retained tabs, số turn, median lease duration, resource history |
| Browser & Tabs | Warm retained tabs, primary views, renderer processes, queue waiters, tab lifecycle |
| Turn Metrics | Danh sách lease, provider, allocation, status, acquire, first text, total và timing breakdown |
| Benchmarks | So sánh cold/retained của completed turns theo median và P95 trong session được chọn |

Hỗ trợ đặt tên recording, chọn lịch sử session, xem recording bị gián đoạn và cảnh báo vượt giới hạn lưu trữ.

Các label chi tiết hiện sử dụng tiếng Anh; tên menu tích hợp hệ thống i18n hiện có.

## 4. Định nghĩa metric

### Resource metrics

- `cpuPercent`: tổng percentCPUUsage của các Electron process, không phải CPU toàn máy.
- `workingSetKb`: tổng working set của Electron process. Shared memory có thể bị tính trùng.
- `rendererWorkingSetKb`: working set của các process được Electron phân loại Tab/Renderer.
- `runningTabs`, `retainedTabs`, `warmTabs`: số lượng turn tab theo trạng thái hiện tại.
- `pendingKeyWaiters`, `pendingSlotWaiters`: số waiter trong scheduler tại thời điểm lấy mẫu.

Các Bun runtime process bên ngoài Electron không nằm trong resource metrics hiện tại.

### Turn metrics

| Metric | Ý nghĩa |
| --- | --- |
| `acquireMs` | Từ lúc control server bắt đầu xử lý acquisition đến khi nhận được lease |
| `sameKeyWaitMs` | Thời gian chờ conversation key |
| `slotWaitMs` | Thời gian chờ slot |
| `tabAllocationMs` | Thời gian tạo/cấp phát tab |
| `pageLoadMs` | Thời gian khởi tạo browser document và ownership |
| `cdpConnectionMs` | Thời gian kết nối CDP và chọn Page |
| `workerInitializationMs` | Khởi tạo worker và focus emulation |
| `navigationMs` | Navigation của provider worker |
| `providerPreparationMs` | Chuẩn bị provider, có thể bao gồm model selection và composer readiness |
| `baselineCaptureMs` | Chụp response baseline |
| `promptInsertionMs` | Đưa prompt vào composer |
| `promptSubmissionMs` | Thực thi submit |
| `timeToSubmitMs` | Từ runtime acquisition đến lần submit đầu tiên hoàn tất |
| `timeToFirstTextMs` | Từ submit đầu tiên hoàn tất đến khi observer ghi nhận text không rỗng |
| `responseWaitMs` | Thời gian chờ response |
| `responseExtractionMs` | Trích xuất response hoàn chỉnh |
| `conversationResolutionMs` | Xác định conversation |
| `cleanupMs` | Cleanup worker |
| `totalMs` | Từ acquisition tại control server đến release |

Lưu ý:

- `totalMs` không phải end-to-end HTTP request latency.
- First text là thời điểm browser observer phát hiện text, không phải TTFT phía model server.
- Một số phase lồng nhau, ví dụ page load thuộc tab allocation. Không cộng tất cả timing thành tổng.
- Khi một lease có nhiều execution attempt, phase duration có thể được cộng dồn.
- Metric không thu thập được để trống, không thay bằng số 0.
- Cold/retained phản ánh thông tin lease reuse hiện tại; chưa có preload pool để benchmark.

## 5. Recording và persistence

| Tham số | Giá trị |
| --- | --- |
| Sampling interval | 2 giây |
| Persistence flush interval | 5 giây |
| Số session tối đa | 6 |
| Resource samples/session | 1.800 |
| Turn records/session | 1.000 |
| Tab events/session | 2.000 |
| UI refresh interval | 5 giây khi mở Performance |
| Storage | `CORE_HOME/performance-history.json` |

Khi vượt giới hạn, bản ghi cũ nhất bị loại bỏ. Dashboard hiển thị số bản ghi bị loại.

Turn record chỉ được ghi nếu lease bắt đầu và kết thúc trong cùng recording session. Turn còn đang chạy khi nhấn Stop không được bổ sung vào session đã đóng. Tab events có thể được thu thập từ tab đã tồn tại trước lúc Start.

Recording tiếp tục khi người dùng chuyển menu. Sau khi launcher restart, session đang ghi được khôi phục dưới trạng thái interrupted, không tự động bật lại.

File được ghi theo batch, qua temporary file và rename. I/O bất đồng bộ nhưng JSON serialization và snapshot cloning vẫn diễn ra trong Electron Main; cần đo overhead ở baseline thực tế.

## 6. Bảo mật

- Chỉ cho phép các trường định danh và timing được khai báo trong allowlist.
- Không lưu prompt, response, cookie, token, URL hoặc nội dung lỗi provider.
- Người dùng không nên nhập thông tin nhạy cảm vào tên recording.
- Dữ liệu được lưu cục bộ, không thêm endpoint public hoặc dịch vụ upload.
- Turn timing đi qua authenticated launcher control channel hiện có.
- Không thêm package runtime mới.

## 7. Kịch bản baseline thực tế

Thực hiện sau khi chạy launcher có tính năng Performance.

| Session | Kịch bản | Mục tiêu |
| --- | --- | --- |
| B01-idle | Không chạy request trong 60 giây | CPU/RAM nền |
| B02-cold | 10–20 conversation mới, cùng provider/model | Cold acquisition |
| B03-retained | 10–20 lượt tiếp nối conversation đang retained | Retained acquisition |
| B04-concurrent | Nhiều conversation độc lập, tăng dần concurrency trong giới hạn hiện tại | Scheduler wait và resource usage |
| B05-recovery | Hủy một turn thử nghiệm hoặc mô phỏng lỗi có kiểm soát | Cleanup, failed/aborted metrics |

Giữ provider, model, reasoning effort, prompt và môi trường mạng tương đương khi so sánh.

Đợi các turn kết thúc trước khi Stop recording để tránh thiếu record. Median/P95 sử dụng nearest-rank; sample size nhỏ chỉ có giá trị khảo sát, không đủ kết luận thống kê.

Không sử dụng bảng Benchmark để kết luận rằng tab reuse gây ra khác biệt latency nếu workload giữa hai nhóm không tương đương.

## 8. Validation

Kết quả ngày 2026-11-30 trên Windows:

| Kiểm tra | Kết quả |
| --- | --- |
| Core typecheck | PASS |
| Launcher typecheck và production renderer build | PASS |
| Electron syntax check | PASS |
| Architecture integrity | 4 PASS |
| Performance, control server và scheduler tests | 19 PASS |
| Core performance context, worker, launcher host và turn engine tests | 74 PASS |
| Full launcher suite trước khi thêm performance tests | 297 PASS, 1 FAIL, 3 SKIP |
| Full core suite trước khi thêm context tests | 692 PASS, 3 FAIL |
| Live UI E2E | Chưa chạy |
| Baseline workload thực tế | Chưa chạy |

Các lỗi full suite liên quan các test tạo symbolic link trong môi trường Windows hiện tại. Hai test core integration và một launcher test báo trực tiếp `EPERM`; test Skills Bridge thất bại tại nhóm kiểm tra symlink loop. Không sửa hoặc bỏ qua các regression tests để tạo kết quả PASS giả.

Renderer build thành công nhưng Vite cảnh báo JavaScript chunk vượt 500 kB sau minification. Chưa đánh giá overhead UI thực tế.

## 9. Ngoài phạm vi MVP

- Preload pool và adaptive scheduler.
- Thay đổi concurrency, eviction và warm grace policy.
- CPU/RAM toàn bộ hệ thống hoặc phân bổ chính xác theo từng browser tab.
- Model selection timing tách riêng cho mọi provider.
- Đo HTTP request end-to-end.
- Export CSV/JSON từ UI, time-series chart, tự động chạy benchmark và so sánh nhiều session.
- Cảnh báo tự động và performance regression gate.

Chỉ lựa chọn tối ưu allocation sau khi có baseline thực tế và xác định bottleneck bằng dữ liệu.
