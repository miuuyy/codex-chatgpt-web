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

### Performance CLI

Có thể điều khiển recording từ terminal để tự động hóa benchmark mà không cần thao tác trên dashboard.

```powershell
bun run src/cli.ts performance status --json
bun run src/cli.ts performance start --name B04-throttled --json
bun run src/cli.ts performance stop --json
bun run src/cli.ts performance list --json
bun run src/cli.ts performance get --session B04-throttled --json
```

Nếu đã cài CLI phiên bản tương ứng, có thể thay `bun run src/cli.ts` bằng `codex-chatgpt-web`.

CLI sử dụng browser host descriptor trong `CORE_HOME/runtime/launcher-browser.json`.
Mặc định dùng production home; với development hoặc custom home, truyền `--home PATH` để chọn đúng instance.

| Method | Endpoint | Chức năng |
| --- | --- | --- |
| POST | `/v1/performance/start` | Bắt đầu recording |
| POST | `/v1/performance/stop` | Kết thúc recording và flush history |
| GET | `/v1/performance/status` | Trạng thái recording hiện tại |
| GET | `/v1/performance/sessions` | Danh sách session dạng summary |
| GET | `/v1/performance/sessions/:id` | Chi tiết session theo ID |

- Tất cả endpoint sử dụng authenticated loopback Browser Control Server hiện có.
- CLI và UI dùng chung PerformanceStore trong Electron Main; CLI không ghi trực tiếp history file.
- Dashboard cập nhật trạng thái từ CLI theo refresh interval hiện có.
- Start cùng tên khi đang recording trả về session hiện tại; start khác tên trả HTTP 409.
- `performance get` ưu tiên ID chính xác; nếu trùng tên nhiều session, phải truyền ID.
- Lỗi CLI được ghi vào stderr với exit code khác 0.
- Launcher cần chạy phiên bản đã bổ sung Performance Control API. Không tự khởi động hoặc restart Launcher.

### Benchmark tự động qua Codex CLI

```powershell
codex exec --sandbox read-only --json -m chatgpt/gpt-6.2 -c model_reasoning_effort=low "Chỉ trả lời đúng một từ: OK"
codex exec resume --json -m chatgpt/gpt-6.2 -c model_reasoning_effort=low SESSION_ID "Chỉ trả lời đúng một từ: OK"
```

Lấy session ID từ JSONL của lệnh đầu tiên, sử dụng ID chính xác khi resume thay vì `--last`.
Kiểm tra Codex route trỏ đúng local bridge trước khi test.
Chờ turn và các request liên quan kết thúc trước khi stop recording.
Với B04, kiểm chứng trạng thái warm/throttled trong resource samples và việc reuse cùng tab ID; không chỉ dựa vào thời gian sleep.
Không sử dụng `--ephemeral` cho các session cần resume.

### Automated Performance Benchmark Runner

Script: [performance-benchmark.ts](../scripts/performance-benchmark.ts).

Runner tự điều khiển recording, khởi chạy Codex CLI, đọc JSONL, quản lý thread ID, đối chiếu Turn Trace với browser metrics và xuất báo cáo JSON.

| Case | Workload |
| --- | --- |
| B01 | Idle baseline |
| B02B | Cold start tuần tự |
| B03 | Một cold turn và các retained turn cùng thread |
| B04 | Warm control, chờ hết warm grace rồi resume |
| B05 | Hai đợt concurrent request, concurrency 2 và 4 |
| B06 | Hủy CLI khi có browser workload đang chạy |

Ví dụ trên Windows:

```powershell
bun run scripts/performance-benchmark.ts --case B03 --count 1 --codex-bin "PATH_TO_CODEX_EXE" --codex-home "PATH_TO_CODEX_RUNNER_HOME"
```

- Dùng executable codex.exe trực tiếp thay vì PowerShell/CMD shim.
- CODEX_HOME riêng phải có config hợp lệ; runner chỉ định local gateway và sandbox read-only.
- Launcher cần bật Turn Trace và Performance Control API.
- Dùng --case all để chạy tuần tự; runner dừng khi gặp benchmark không hợp lệ.
- Báo cáo nằm trong output/performance/; các baseline hiện có được sao lưu trước khi tạo recording mới.
- Runner đối chiếu thread ID và trace ID, không lưu raw prompt/response vào báo cáo.
- Không chạy chat, tool polling hoặc workload khác qua cùng Launcher trong lúc benchmark vì có thể làm nhiễu resource metrics.
- Nếu Windows Restricted Token Sandbox chặn tiến trình con, sử dụng cơ chế phê duyệt chính thức hoặc PowerShell được cấp quyền phù hợp. Không thay đổi ACL hay tắt sandbox của Codex con.
- Không thao tác Start/Stop recording từ UI hoặc CLI khác khi runner đang chạy.

### Kết quả kiểm chứng Runner ngày 2026-11-30

| Hạng mục | Kết quả |
| --- | --- |
| Runner unit tests | 13 PASS |
| Performance CLI và context tests | 8 PASS |
| Launcher performance tests | 7 PASS |
| Architecture integrity | 4 PASS |
| Typecheck | PASS |
| Live Performance API Start/Stop/Status/List/Get | PASS |
| Live B03 runner lifecycle | Hoàn tất, đã dừng recording |
| Live B03 benchmark validity | INVALID |

Recording dbb33146-eef1-4279-a062-42245ae59474:

- Hai Codex invocation cùng thread, đều exit code 0 và trả lời chính xác OK.
- Năm browser turns được đối chiếu: hai completed cold turns và ba failed turns.
- Ba failed turns đều gặp Model Picker click timeout 2000 ms, bao gồm một lần thất bại ngay trên retained tab.
- Retained tab bị remove sau lỗi; retry tạo cold tab mới. Không có completed retained turn để xác nhận B03.
- Bốn browser turns ngoài workload benchmark làm nhiễu recording.
- Resource metrics không được dùng làm baseline; không tính lợi ích retained reuse từ recording này.

Report: output/performance/1796013701746-55096b09/B03-dbb33146-eef1-4279-a062-42245ae59474.json.

Kết luận: Runner đã kiểm chứng lifecycle và phát hiện recording không hợp lệ. Cần xử lý Model Picker Timeout và cô lập workload trước khi chạy toàn bộ benchmark suite. B01, B02B, B04, B05 và B06 chưa được kiểm chứng live bằng runner.

### Kiểm thử Performance CLI

```powershell
node --test launcher/tests/performance.test.cjs
bun test tests/cli.test.ts tests/performance-turn-context.test.ts
bun run typecheck
bun run check:architecture
```

Kết quả ngày 2026-11-30: Launcher tests 7/7 PASS, Core tests 8/8 PASS,
Architecture tests 4/4 PASS, TypeScript typecheck PASS.
Các bài test sử dụng store tạm hoặc mock loopback server.
Performance Control API đã được kiểm chứng trên Launcher thực tế.
Benchmark Runner đã chạy live B03 nhưng kết quả INVALID như mô tả ở trên.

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
| B04 | Resume sau warm grace | Throttled tab reuse và latency |
| B05 | Nhiều conversation độc lập, concurrency 2 và 4 | Scheduler wait và resource usage |
| B06 | Hủy một turn thử nghiệm | Cleanup, failed/aborted metrics |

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
- Export CSV/JSON từ UI, time-series chart và so sánh nhiều session.
- Hoàn thiện kiểm chứng live toàn bộ Automated Performance Benchmark Runner trong môi trường workload cô lập.
- Cảnh báo tự động và performance regression gate.

Chỉ lựa chọn tối ưu allocation sau khi có baseline thực tế và xác định bottleneck bằng dữ liệu.
