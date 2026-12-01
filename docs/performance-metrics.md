# Performance Metrics – P8

> **Status:** Phase 3 đã nghiệm thu phạm vi ChatGPT GPT-6.2 retained/throttled reuse; B03 offline revalidation PASS, B04 live PASS. Chưa nghiệm thu toàn bộ benchmark suite và UI E2E.
> **Last verified:** 2026-11-30
> **Verified against:** Branch `feature/performance-metrics`, commit `fed1693` cho kết quả Phase 3; các kết quả P8 ban đầu được giữ lại làm lịch sử.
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

Kết luận tại thời điểm recording ban đầu: Runner đã kiểm chứng lifecycle và phát hiện recording không hợp lệ. Các kết quả nghiệm thu tiếp theo được cập nhật bên dưới.

### Nghiệm thu Phase 3 — 30/11/2026

Phạm vi: GPT-6.2, reasoning low, cùng conversation, document capability cache, verified CDP fallback và telemetry.

| Hạng mục | Kết quả |
| --- | --- |
| Phase 1: Document capability cache | PASS |
| Phase 2: Verified CDP fallback | PASS |
| Phase 3A/B: Picker recovery và telemetry | PASS |
| Phase 3C: Power menu effort control | Live probe PASS |
| Regression tests sau sửa evaluator | 60 PASS, 0 FAIL, 307 assertions |
| TypeScript typecheck | PASS |
| B03 | PASS qua offline revalidation |
| B04 | Live PASS |
| B05 | Live PASS, có một failed attempt được CLI retry thành công |
| B01, B02B, B06 | Chưa nghiệm thu live bằng runner |

#### B03 — Retained reuse

- 11/11 CLI invocation trả lời chính xác; 11 completed browser turns, không có foreign turn.
- 10/10 retained turns dùng cùng tab; 9/10 cache hit; 10/10 commit thành công.
- Median retained acquire: 9.66 ms; model selection: 29.37 ms; provider preparation: 102.47 ms; total: 9267.40 ms.
- Recording gốc invalid do evaluator dùng các cửa sổ correlation chồng lấn. Offline revalidation trên dữ liệu gốc đạt valid=true.
- Chưa chạy lại B03 bằng evaluator mới.
- Chi tiết: [Troubleshooting 125](troubleshooting/125-performance-benchmark-overlapping-trace-windows.md).

#### B04 — Resume sau throttling

Recording `557681e3-7b13-4909-bfa3-a8a33ab56183`: valid=true, 3/3 CLI invocation exact reply, 3/3 completed browser turns, 0 foreign turn, không có execution/cleanup failure.

Cả ba lượt dùng tab `YaRQIpoUGVChWI4p`. Throttled event xuất hiện khoảng 90 giây sau lần retain của warm control. Resume sau khoảng 105.5 giây kể từ khi warm-control invocation kết thúc, tái sử dụng đúng tab nhưng tạo lại kết nối CDP.

| Metric (ms) | Cold | Warm control | After throttling |
| --- | ---: | ---: | ---: |
| Acquire | 2608.82 | 8.04 | 9.98 |
| CDP connection | 790.96 | 2.08 | 422.28 |
| Model selection | 3892.59 | 417.59 | 55.08 |
| Provider preparation | 5026.18 | 488.60 | 210.74 |
| Prompt insertion | 910.82 | 279.06 | 344.77 |
| Prompt submission | 1150.91 | 786.67 | 888.41 |
| Time to submit | 10530.22 | 1707.44 | 1931.43 |
| Response wait | 16857.69 | 11475.12 | 13083.28 |
| Total browser turn | 27613.64 | 13402.03 | 15245.78 |
| Capability cache | MISS | MISS | HIT |
| Cache committed | false | true | true |

Kết quả xác nhận document cache vẫn hoạt động sau throttling và CDP reconnect. Không coi chênh lệch cold/retained là phép đo before/after commit.

Resource metrics: 98 samples hợp lệ.

| Metric | Mean | P95 | Max |
| --- | ---: | ---: | ---: |
| CPU (%) | 3.36 | 13.44 | 20.85 |
| Working set (KiB) | 3369847 | 3641584 | 3767240 |
| Renderer working set (KiB) | 2523157 | 2730744 | 2762392 |
| Running tabs | 0.30 | 1 | 1 |
| Retained tabs | 3.69 | 4 | 4 |
| Warm tabs | 0.56 | 1 | 1 |
| Pending slot waiters | 0 | 0 | 0 |
| Pending key waiters | 0 | 0 | 0 |

Working set là tổng theo Electron process, có thể tính trùng shared memory và bao gồm các tab tồn tại trước recording. Không dùng các số liệu này để suy ra RAM của riêng một tab.

Report PASS: `output/performance/1796026582218-7d6bbba3/B04-557681e3-7b13-4909-bfa3-a8a33ab56183.json`.

#### Các vấn đề mở, không chặn nghiệm thu phạm vi hiện tại

- Cold cache arm=true nhưng commit=false; nguyên nhân cụ thể chưa được xác minh.
- Retained đầu tiên miss do document guard rejected. Giữ nguyên guard.
- B03 có cache hit 70.51 ms và B04 after-throttling hit 55.08 ms. Chưa đạt mục tiêu dưới 50 ms cho mọi cache hit.
- Chưa nghiệm thu live toàn bộ tổ hợp chuyển model.
- B04 lần đầu invalid do seed có một failed browser turn, sau đó CLI retry thành công. Lỗi trace: `[chatgpt-worker] Composer trống trước khi bấm nút Send.` Prompt dài 13897 ký tự; chưa xác định được nguyên nhân gốc. Lần B04 thứ hai không tái diễn. Theo dõi riêng composer insertion reliability; không nới lỏng evaluator để bỏ qua failed turn.
- Report B04 lần đầu: `output/performance/1796025722972-9043b3da/B04-ea603493-bbd6-406a-b401-8827ee2d310e.json`.

#### B05 — Concurrent conversations

Report: `output/performance/1796027454950-35c53d7a/B05-92465f72-b882-4063-b167-67b3ef44b6d9.json`.

- valid=true; 6/6 CLI invocation exact reply; 7 matched browser turns, 6 completed, 1 failed attempt, 0 foreign turns.
- Sáu thread và conversation độc lập; tất cả sử dụng profile default.
- Không có execution/cleanup failure, slot wait hoặc key wait.
- Failed trace `SPCo6dgCwNoF_GVU`: Model Switcher chưa sẵn sàng; model selection mất 5157.48 ms. Retry thành công trên tab mới.

| Metric | Concurrency 2 | Concurrency 4 |
| --- | ---: | ---: |
| Wave duration (ms) | 49505 | 53077 |
| Samples | 24 | 27 |
| Samples đạt đủ concurrency | 16 | 17 |
| CPU mean (%) | 10.20 | 14.23 |
| CPU max (%) | 26.84 | 39.16 |
| Peak working set (KiB) | 5319196 | 6472072 |
| Peak renderer working set (KiB) | 4185140 | 5352076 |
| Completed turns/minute | 2.42 | 4.52 |

Throughput quan sát tăng khoảng 86.5%; wave concurrency 2 có retry nên không dùng kết quả này để suy ra scaling efficiency.

Median/P95 acquire: 2871.18/5117.83 ms; median/P95 total: 34034.66/42557.06 ms. Median model selection: 4048.41 ms; median extraction: 3191.51 ms.

Sáu completed turns đều cold cache miss; năm arm thành công nhưng không có commit thành công. Peak retained/warm tabs là 8/6; recording bắt đầu với bốn retained tabs tồn tại sẵn. Không suy ra memory riêng của từng tab.

#### Multi-profile — Plus và Free

Recording `fb39b89f-c7b7-4678-839b-7f90df684eda`, tên `MP-isolation-54d0155e`.

Kiểm thử raw `/v2/responses` với header `x-gateway-profile-id`, pin profile `default` (Plus) và `p2` (Free).

| Metric (ms) | Plus cold | Plus retained | Free cold | Free retained |
| --- | ---: | ---: | ---: | ---: |
| Acquire | 1473.64 | 3.73 | 1570.54 | 3.83 |
| Model selection | 4362.88 | 2174.94 | 577.94 | 17.66 |
| Provider preparation | 6323.03 | 2198.87 | 2043.00 | 31.79 |
| Prompt insertion | 353.04 | 169.51 | 592.24 | 161.67 |
| Prompt submission | 1911.89 | 9372.27 | 1184.01 | 5459.07 |
| Response extraction | 3418.68 | 3266.88 | 3420.46 | 3254.96 |
| Total | 26902.52 | 18152.59 | 14347.91 | 13132.19 |

- 4/4 workload turns hoàn thành, marker alphanumeric chính xác, đúng profile và conversation.
- Hai retained resume chạy chồng thời gian 13154 ms; không slot/key wait.
- Active profile vẫn là p2, không tự chuyển active profile.
- Plus cold cache arm=true, commit=false; retained miss nhưng commit=true. Free dùng Think Toggle, không arm document capability cache.
- Live probe bật/tắt Think thành công và từ chối model không được hỗ trợ.
- Lần thử trước có marker chứa underscore được Markdown escape. Không sửa raw response để ép exact match.
- Recording có controller traffic; loại khỏi workload theo trace attribution.
- Chưa kiểm chứng same conversation key giữa hai profile, header trên Codex CLI `/v1/responses`, hoặc resource benchmark multi-profile có baseline tương đương.

#### Phase 4 — Reliability hardening

| Hạng mục | Trạng thái |
| --- | --- |
| Free/Plus capability readiness và postcondition | Live PASS 9/9, raw API isolation PASS 4/4 |
| Composer insertion verification | Phase 4.1 smoke PASS, chờ regression live mở rộng |
| Single-attempt Send và generation confirmation | Phase 4.1 smoke PASS, chờ concurrency |
| Cold cache commit root cause | Chưa xác định |
| Cold allocation/extraction optimization | Hoãn đến khi có bằng chứng bottleneck |

Chi tiết: [Troubleshooting 126](troubleshooting/126-chatgpt-composer-insertion-and-submit-verification.md), [Troubleshooting 127](troubleshooting/127-chatgpt-free-plus-capability-verification.md).

Không thay đổi scheduler, quota policy, profile routing, raw Markdown response hoặc document cache guard. Không coi offline regression PASS là nghiệm thu live.

**Kết quả Phase 4.1 ngày 2026-11-30:**

- Offline Phase 4: 99 regression tests PASS, 4 architecture tests PASS, typecheck và runtime bundle build PASS.
- Offline bản sửa Phase 4.1: 16 browser worker tests PASS, 122 assertions, typecheck PASS.
- Live sau restart: bốn browser attempts nhận được phản hồi, không tái diễn submit timeout.
- Invocation đầu tiên FAIL do model không tuân thủ transport wrapper trong cả ba attempt.
- Invocation thứ hai PASS, prompt 13.915 ký tự, trace `4sWtTQSmJQp-DcjF`, duration 109.523 ms, không retry.
- Gateway health OK, active HTTP/browser turns 0/0, không có recording đang chạy.
- Chưa xác nhận cải thiện latency hoặc độ ổn định dưới tải đồng thời.
- Benchmark runner hiện dùng prompt yêu cầu trả lời đúng một từ. Cần theo dõi khả năng xung đột với transport protocol; không nới lỏng strict parser hoặc thay đổi workload baseline một cách âm thầm.

**Live capability regression — 2026-11-30:**

- Plus: GPT-6.2 Instant/Medium/High, chuyển GPT-6 và chuyển lại GPT-6.2: 5/5 PASS.
- Free: Think OFF/ON/OFF và từ chối GPT-6 không khả dụng: 4/4 PASS.
- Cold readiness: Plus 3387 ms, Free 2020 ms, bao gồm capability selection.
- Raw API: 4/4 HTTP 200, exact marker, cùng logical conversation key nhưng conversation ID riêng biệt theo profile.
- Resume giữ đúng conversation ID; HTTP client overlap 4923 ms.
- Active profile default không thay đổi; gateway health OK, active turns 0/0.
- Không có trace header trong raw API report; chưa xác minh browser-level overlap, retained tab reuse và cache hit.
- Evidence: `output/phase41-capability-1796033771576.jsonl`, `output/phase41-capability-e2e-1796033862765.jsonl`.
- Chi tiết tại [Troubleshooting 127](troubleshooting/127-chatgpt-free-plus-capability-verification.md).

**Attachment regression — Phase 4.2:**

- Cold turn với một ảnh: HTTP 200, nhận diện chính xác marker, duration 22740 ms.
- Resume với hai ảnh: HTTP 502.
- Diagnostic xác nhận selector chọn nhầm camera input không hỗ trợ multiple.
- Đã sửa selector và kiểm tra capability của file chooser trước khi upload batch.
- Offline regression: 32 PASS, 0 FAIL, 273 assertions.
- TypeScript typecheck và Git diff check: PASS.
- Live regression sau bản sửa: PASS 6/6 requests qua hai lần restart Launcher/Gateway.
- Lần 1 (PID 6888): một ảnh 25782 ms, hai ảnh 17552 ms, ba ảnh 17994 ms.
- Lần 2 (PID 32664): một ảnh 26069 ms, hai ảnh 18802 ms, ba ảnh 16997 ms.
- HTTP 200 toàn bộ, exact match 12/12 marker, đúng thứ tự ảnh và đúng conversation ID trong từng đợt.
- Không tái diễn lỗi camera input không hỗ trợ multiple, không có retry từ client.
- Evidence: `output/phase42-attachment-1796034968226.jsonl`, `output/phase42-attachment-retest-1796035343417.jsonl`.
- Phạm vi nghiệm thu: raw API `/v2/responses`, profile Plus `default`. Chưa xác minh attachment qua Codex CLI, Free profile hoặc browser-level duplicate upload/submit trace.
- Chi tiết tại [Troubleshooting 128](troubleshooting/128-chatgpt-multiple-image-camera-input-selection.md).

Tiếp theo: hoàn tất nghiệm thu attachment qua Codex CLI nếu cần; chạy lại B03, B04, B05 và bổ sung B01, B02B, B06 còn thiếu. Chạy benchmark từ PowerShell độc lập, tránh controller traffic trong recording.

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
Benchmark Runner ban đầu chạy live B03 INVALID; kết quả Phase 3 mới nhất là B03 offline revalidation PASS và B04 live PASS như mô tả ở trên.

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
| Baseline workload thực tế | B03 offline revalidation PASS, B04 live PASS, B05 live PASS có retry; B01/B02B/B06 chưa nghiệm thu |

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
