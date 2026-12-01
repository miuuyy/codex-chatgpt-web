# Phase 5 — New Conversation First Performance Architecture

Ngày thiết kế: 2026-11-30.
Trạng thái: IN PROGRESS — Phase 5.0–5.2 đã triển khai và nghiệm thu live trên ChatGPT (commit `c6033d4`); tiếp tục mở rộng benchmark đa adapter & Phase 5.3+.

## 1. Mục tiêu

Tối ưu hành vi thường xuyên tạo conversation mới (`/new`) từ Codex CLI và
`src/assistant`, thay vì ưu tiên tuyệt đối tốc độ resume conversation cũ.

Áp dụng cho toàn bộ adapter ChatGPT, Gemini, AI Studio và M365 Copilot,
bao gồm các workload API sử dụng chung Launcher.

- Giảm latency từ request đầu tiên đến submit prompt.
- Giảm thời gian đến first text mà client thực sự nhận được.
- Phân bổ lại RAM từ retained conversation ít sử dụng sang fresh surface.
- Không làm suy giảm tính đúng đắn, bảo mật, cancellation và isolation.
- Không tăng giới hạn concurrency hoặc thay đổi chính sách quota.

New Conversation First là chính sách chuẩn bị tài nguyên, không phải chính sách
ép mỗi turn tạo một conversation mới hoặc ưu tiên request mới bằng cách làm
starvation các request resume.

## 2. Kiến trúc hiện tại

| Thành phần | Hiện trạng |
| --- | --- |
| TurnTabManager | Quản lý allocation, lease, bootstrap, retention, eviction |
| TurnTabScheduler | Reactive queue cho slot và conversation key |
| BackgroundWorkerHost | Quản lý WebContentsView chạy nền |
| LauncherCdpPool | Chia sẻ CDP connection |
| BaseBrowserProvider | Provider-specific navigation, partition và capacity |
| WebRuntimeLifecycle | Acquire/release browser surface |
| AssistantResponsesService | Conversation identity, session và prompt compilation |

Giới hạn hiện hành trong source:

| Resource | Limit |
| --- | ---: |
| Global turn tabs | 10 |
| ChatGPT surfaces | 8 |
| Gemini surfaces | 8 |
| AI Studio surfaces | 8 |
| M365 surfaces | 3 |
| Assistant retained tabs | 3 |
| Retained TTL | 30 phút |
| Warm Grace | 90 giây |
| AI Studio reopen cooldown | 3 giây |

Warm Grace hiện giữ renderer của conversation đã sử dụng hoạt động trong
một khoảng thời gian sau turn. Đây không phải fresh surface pool.

Luồng cold allocation hiện tại:

```text
Request
  -> Resolve provider/profile/conversation
  -> Wait for key/slot
  -> Create WebContentsView
  -> Load bootstrap URL
  -> Mark owned surface
  -> Connect CDP and resolve target
  -> Navigate / prepare provider
  -> Insert prompt / submit
```

Một phần chi phí tạo view, tải trang và chờ UI có thể được chuyển ra khỏi
critical path. Mức cải thiện thực tế phải được xác minh bằng benchmark.

## 3. Kiến trúc mục tiêu

```text
Codex CLI       Assistant       Raw API
    |               |              |
    +---------------+--------------+
                    |
             WebTurnEngine
                    |
          WebRuntimeLifecycle
                    |
             TurnTabManager
                    |
        +-----------+------------+
        |           |            |
     Scheduler   FreshPool   RetainedTabs
                    |
             ProviderRegistry
                    |
       BackgroundWorkerHost
```

Không thay thế TurnTabScheduler hoặc tạo scheduler riêng cho mỗi adapter.

Đề xuất bổ sung class `FreshSurfacePool` trong
`launcher/electron/browser/fresh-surface-pool.cjs`.

Pool quản lý các surface chưa từng được cấp phát cho request nghiệp vụ.
TurnTabManager vẫn là nơi quyết định capacity, quyền sở hữu lease,
allocation và cleanup.

Không tạo pool CDP mới. Sử dụng LauncherCdpPool hiện tại khi acquire lease.
Preconnect CDP chỉ được đánh giá sau khi đo chi phí thực tế và xác minh
lifecycle giữa Electron Main và Core.

## 4. Surface lifecycle

```text
PREWARMING -> AVAILABLE -> CLAIMING -> RUNNING
     |            |           |          |
     +------------+-----------+----------+--> CLOSED
                                         |
                                      RETAINED
                                         |
                                  RUNNING / CLOSED
```

Các trạng thái là mô hình thiết kế, không yêu cầu đổi toàn bộ status hiện
hành của TurnTabManager.

PREWARMING và AVAILABLE không có traceId, helperPid, conversationKey hoặc
connectorIdentity của request thật. Không publish chúng như running turn.

CLAIMING phải reserve surface một cách nguyên tử trước bất kỳ await nào.
Một surface không được cấp cho hai request cùng lúc.

Sau khi claim:

1. Xác minh provider, profile, partition, URL và generation hiện tại.
2. Gắn ownership metadata của request thật.
3. Đăng ký surface trong lifecycle hiện có.
4. Thực hiện validation và preparation tại worker.
5. Chỉ submit prompt sau khi các guard hiện có thành công.

Surface đã claim không quay lại fresh pool, kể cả khi request bị abort.
Conversation cũ không được reset bằng cách chỉ xóa composer hoặc đổi URL
rồi đưa vào fresh pool trong MVP.

## 5. Phân biệt các loại acquisition

```text
cold
fresh_pool
retained
```

Thêm metadata tùy chọn `acquisitionKind` vào lease và performance contract.

Giữ nguyên ý nghĩa của `reused` / `launcherReused`: reuse retained
conversation đã được xác minh.

Fresh pool hit phải trả `reused: false`. Không giả lập retained
conversation để bỏ qua bước navigate hoặc capability validation.

Thứ tự xử lý:

1. Kiểm tra ownership, cancellation và manual operation.
2. Xử lý exact retained match và same-key serialization.
3. Tôn trọng `requireRetainedConversation`.
4. Xác định request có đủ bằng chứng là new conversation không.
5. Nếu đủ điều kiện, thử claim fresh surface tương thích.
6. Nếu không, dùng cold allocation hiện tại.

Không suy luận new conversation chỉ từ việc không tìm thấy retained tab.
Conversation đã đóng vẫn có thể có persistent mapping.

Contract cần truyền rõ intent từ runtime hoặc request caller, ví dụ
`new`, `resume`, `unknown`. Trường không có hoặc không xác minh được
phải mặc định về hành vi hiện tại.

Chưa chốt signature cuối cùng trước khi review đầy đủ các caller của
WebTurnEngine và adapter-specific lease.

## 6. Pool key và adapter contracts

Pool identity dự kiến:

```text
providerId + profileId + partition + surfaceKind + bootstrapTarget
```

Không chia sẻ surface giữa profile, provider hoặc modality không tương thích.
Bootstrap target cần được chuẩn hóa bằng logic của provider, không chỉ
so sánh hostname.

| Adapter | Readiness và compatibility |
| --- | --- |
| ChatGPT | New-chat URL, authentication, empty composer, không có conversation cũ |
| Gemini | New-chat URL, empty composer, Temporary Chat policy |
| AI Studio | New-chat URL, model query parameter, BotGuard và tool configuration |
| M365 | Auth redirect settle, chat home URL, editor readiness |

MVP prewarm chỉ chuẩn bị trang chat mới. Việc chọn model và reasoning
effort vẫn được xác minh khi request đến.

Provider-specific readiness probe phải kiểm tra đủ bằng chứng rằng
surface chưa chứa conversation, draft, attachment hoặc generation cũ.
`did-finish-load` không đồng nghĩa composer đã sẵn sàng.

Đề xuất mở rộng BaseBrowserProvider bằng các hook nhỏ phục vụ:

- Xác định fresh bootstrap target tương thích với request.
- Kiểm tra prewarm eligibility.
- Kiểm tra fresh surface identity và readiness.

Provider chưa triển khai hook hoặc hook không xác minh được phải fallback
về cold allocation.

AI Studio Speech/TTS sử dụng `/generate-speech` theo model và có cơ chế
reuse giữa các chunk. Gemini Image cũng có lifecycle riêng.
MVP không cấp chat fresh surface cho hai workload này. Chúng vẫn sử dụng
scheduler và capacity accounting chung; phải có regression tests riêng.

## 7. Capacity và resource policy

Giữ nguyên global cap 10 và các provider cap hiện hành.

Capacity accounting phải bao gồm:

```text
running + retained + prewarming + available + reservations
```

Nếu một reservation đã được chuyển thành surface thì không đếm hai lần.

Đặc biệt chú ý các await trong createTurnTab và ensureReady: kiểm tra
capacity trước await không đủ để bảo đảm nhiều allocation song song không
vượt giới hạn. Cần reserve trước khi bắt đầu công việc bất đồng bộ.

Thứ tự xử lý tài nguyên khi có request thật:

- Ưu tiên exact retained match hoặc compatible fresh surface.
- Reclaim surface lỗi hoặc không còn owner theo guard hiện hành.
- Hủy prewarm hoặc đóng fresh surface không tương thích nếu cần capacity.
- Evict retained surface đủ điều kiện theo policy.
- Nếu không có capacity, tiếp tục dùng reactive scheduler.

Prewarm không được tự evict retained conversation trong MVP.
Không tạo prewarm mới khi đang có waiter hoặc manual operation.
Không chiếm slot của request đang chờ.
Mọi release/cancel/eviction phải đánh thức waiter đúng cách.

### Cấu hình thử nghiệm

| Setting | Control | Candidate |
| --- | --- | --- |
| Fresh pool enabled | false | true |
| Fresh target per active profile/target | 0 | 1 |
| Global fresh target | 0 | Tối đa 2 |
| Concurrent prewarm | 0 | 1 |
| Fresh idle TTL | Không áp dụng | 60 giây, cần đo |
| Assistant retained limit | 3 | 1–2, cần đo |
| Retained TTL | 30 phút | 5 phút, cần đo |
| Retained Warm Grace | 90 giây | 30 giây, cần đo |

Các giá trị candidate là đề xuất thử nghiệm, không phải production default.
Không thay đổi pool và retention cùng lúc trong benchmark đầu tiên.

Pool mặc định OFF khi chưa nghiệm thu.
Không mở sẵn tất cả provider/profile khi Launcher khởi động.
Chỉ prewarm target được sử dụng gần đây, đã xác minh đăng nhập và đủ
capacity. Dùng giới hạn số lần refill/backoff và TTL để tránh vòng lặp
tạo tab liên tục khi hệ thống idle hoặc provider không sẵn sàng.

Adaptive policy dựa trên memory pressure và nhu cầu thực tế chỉ bổ sung
sau khi có đủ resource measurements. Không suy diễn giới hạn RAM trên
mọi máy từ kết quả của một máy Windows.

## 8. Persistence và /new lifecycle

Phân biệt:

- Logical conversation/session.
- Remote conversation ID.
- Browser surface.

Đóng browser surface không đồng nghĩa xóa remote conversation hoặc session.

Giữ nguyên endTurn binding hiện có trước khi áp dụng retention policy.
Không dùng `retain: false` để thay thế việc đóng retained tab sau khi bind,
vì có thể làm thay đổi persistence semantics.

Chỉ giảm retention đối với conversation có đủ dữ liệu để resume đúng ID.
Các workload phụ thuộc retained surface phải giữ chính sách hiện tại.

AssistantResponsesService hiện tạo conversationKey SHA-256 từ provider
và thread identity. Cần xác minh `/new` phía client thực sự tạo thread
identity mới và có phát lifecycle event hay không.

Codex CLI có thể không thông báo trực tiếp khi người dùng nhập `/new`.
Thiết kế chung không được phụ thuộc việc nhận sự kiện `/new`.

Nếu bổ sung API release conversation, cần scope theo provider, profile,
conversationKey và connector identity phù hợp. API release hiện tại
lọc theo conversationKey và chưa đủ bằng chứng để sử dụng trực tiếp
cho policy mới trong môi trường nhiều profile.

Không đóng running tab, xóa session store hoặc sửa conversation mapping
chỉ vì phát hiện request với conversationKey khác.

## 9. Safety và failure handling

- Không gửi prompt, tạo generation hoặc upload attachment để prewarm.
- Không tự đăng nhập, chuyển tài khoản hoặc bypass quota.
- Tôn trọng navigation allowlist, session partition và Electron security.
- Giữ nguyên AI Studio cooldown, BotGuard và provider-specific guards.
- Không cướp focus hoặc thay đổi selectedTabId trong lúc prewarm.
- Không publish fresh tab như một conversation đang được user sử dụng.
- Invalidate pool khi logout, đổi profile configuration, xóa profile,
  renderer crash, navigation bất thường hoặc Launcher shutdown.
- Không sử dụng surface có authentication state không xác minh được.
- Cancellation khi prewarm/claim phải cleanup view và reservation.
- Fallback cold chỉ được thực hiện trước khi gửi prompt nếu trạng thái
  fresh surface không hợp lệ. Không retry mù sau submit.
- Pool miss hoặc lỗi background prewarm không được làm fail foreground
  request vốn có thể chạy theo cold path.

## 10. Metrics

Tận dụng PerformanceTurnContext, PerformanceStore, resource collector
và Turn Trace hiện có.

| Metric | Ý nghĩa |
| --- | --- |
| acquisitionKind | cold / fresh_pool / retained |
| browser acquisition | Thời gian acquire lease |
| tabAllocationMs | Chi phí allocation foreground |
| pageLoadMs | Page load trong foreground allocation |
| freshPrewarmMs | Chi phí chuẩn bị fresh surface ở background |
| freshPoolWaitMs | Thời gian chờ pool nếu có |
| freshPoolHitRate | Fresh hit / request đủ điều kiện sử dụng pool |
| freshPoolUnusedExpired | Số surface hết hạn mà chưa được sử dụng |
| timeToSubmitMs | Runtime acquisition đến submit hoàn tất |
| timeToFirstTextMs | Submit hoàn tất đến first text do browser observer phát hiện |
| clientFirstTextMs | Request start đến first text hữu ích tại client, nếu đo được |
| clientTotalMs | HTTP/client end-to-end latency |
| CPU/RAM | Chi phí hệ thống theo workload và trạng thái idle |

`timeToFirstTextMs` hiện có không phải TTFT phía model server.
Không dùng nó thay cho end-to-end client latency.

Background prewarm time không cộng vào foreground allocation time, nhưng
phải báo cáo riêng để không che giấu chi phí chuẩn bị tài nguyên.

Metric không đo được để trống. Không gán 0 giả.
Giữ nguyên các trường performance hiện tại và bổ sung backward-compatible.
Không ghi prompt, response, credential hoặc URL nhạy cảm vào performance
history. Chỉ thêm các metadata được allowlist.

## 11. Benchmark matrix

| Case | Workload |
| --- | --- |
| B01 | Idle CPU/RAM và resource cleanup |
| B02B | Sequential cold conversation |
| B03 | Retained consecutive turns |
| B04 | Resume sau warm grace |
| B05 | Concurrent independent requests |
| B06 | Cancellation |
| B07 | New conversations từ Codex CLI |
| B08 | New conversations từ Assistant |
| B09 | Fresh pool hit/miss, refill, idle expiry |
| B10 | Mixed Assistant + Codex CLI |
| B11 | Mixed providers/profiles và surface kinds |
| B12 | Profile invalidation, renderer crash, shutdown |

B07–B12 là kịch bản đề xuất, chưa phải các case mà benchmark runner hiện
hỗ trợ.

Baseline và candidate phải sử dụng cùng provider/profile, model,
reasoning, prompt, network và client configuration.

Đo tất cả bốn text adapter. AI Studio Speech và Gemini Image kiểm tra
regression riêng, không so trực tiếp latency với text workload.

Tách cold miss, fresh hit, retained resume, retry và failed turns.
Ghi nhận chi phí pool idle, số surface không sử dụng, peak RAM và CPU.
Không trộn số liệu trên các máy khác nhau thành một baseline.

Chạy workload trong tiến trình độc lập để tránh controller chat làm
nhiễu recording. Không tạo traffic vượt giới hạn provider hoặc dùng
profile khác nhằm né quota.

### Acceptance targets đề xuất

- Giảm median time-to-submit của fresh hit ít nhất 30% so với cold
  baseline tương đương.
- P95 new conversation của workload hỗn hợp có cải thiện.
- Không tăng lỗi correctness, retry hoặc cancellation regression.
- Không có cross-conversation/profile contamination.
- Không vượt global/provider capacity.
- Không có leaked surface, reservation hoặc waiter.
- Đo idle CPU/RAM để xác định memory budget phù hợp trước khi bật mặc định.
- Resume vẫn đúng conversation ID; ghi nhận riêng latency trade-off.

Các target trên chưa được chứng minh. Không tuyên bố PASS nếu thiếu
baseline, thiếu trace hoặc chỉ có sample nhỏ.

## 12. Implementation roadmap

### Phase 5.0 — Baseline và contract review

- Hoàn thành B01/B02B/B06 còn thiếu.
- Đo new conversation trên cả bốn adapter và hai client chính.
- Review call sites của WebTurnEngine, runtime lifecycle, Assistant,
  provider-specific lease, release API và profile mutation.
- Xác định nơi truyền conversation intent và surface kind.
- Kiểm tra race capacity reservation hiện tại bằng test.
- Chốt thiết kế trước khi thay đổi production allocation.

### Phase 5.1 — Shared pool foundation

- FreshSurfacePool, lifecycle, capacity reservation và cleanup.
- Feature flag mặc định OFF.
- Synthetic/unit tests cho toàn bộ lifecycle, không cần provider thật.
- Không thay retention constants ở phase này.

**Tiến độ ngày 2026-11-30:**

- Phase 5.0: sửa race condition cấp phát tab, commit `3972283`, regression 107/107 PASS.
- Phase 5.1: triển khai FreshSurfacePool và tích hợp shared capacity accounting.
- Feature flag: `CODEX_WEB_GPT_FRESH_POOL=1`, mặc định OFF.
- Global cap 10, fresh pool tối đa 2, một surface mỗi provider/profile và một prewarm đồng thời.
- Bổ sung cleanup khi hết TTL, hủy prewarm, đổi profile, mất xác thực, manual operation và shutdown.
- Regression suite: 125/125 PASS, bao gồm 18 test mới cho pool và shared capacity.
- Giữ nguyên retention policy hiện tại.
- Chưa có provider-specific prewarming thực tế hoặc claim vào production turn. Bật flag ở giai đoạn này chưa tạo ra cải thiện latency.
- Live Electron E2E và benchmark vẫn chưa thực hiện.

### Phase 5.2 — Provider readiness integration

- Hook tương thích/readiness cho cả bốn adapter.
- Lease metadata và performance instrumentation.
- Rollout thử nghiệm từng provider/profile để cô lập lỗi.
- Giữ cold fallback và worker validation.
- Regression cho speech/image và mixed modality.

**Tiến độ ngày 2026-12-01:**

- Đã nối `acquisitionKind` (`cold` / `fresh_pool` / `retained`), `conversationIntent` (`new` / `resume` / `unknown`), `preloadedTabs` và `freshPool.hitRate` xuyên suốt `TurnTabManager` → `BrowserControlServer` → `PerformanceStore` → `TurnTraceRecorder` → `scripts/performance-benchmark.ts` & `PerformanceSurface.tsx` (commit `c6033d4`).
- Đã vá `#141` (`TurnTraceRecorder.recordEarlyTermination` ghi trace khi abort ở pha acquire cho `B06`) và `#142` (vòng chờ SPA hydration `pollTimeoutMs: 10_000` / `250ms` trong `fresh-surface-readiness.cjs` + tách `guardInPageNavigation` trong `fresh-surface-prewarm.cjs` + log `browser.fresh_prewarm_ready` / `browser.fresh_prewarm_failed`).
- Kết quả nghiệm thu live trên ChatGPT (`chatgpt/gpt-6.2`) qua `/windows-codex-cli-test`:
  - **Chế độ mặc định (Flag OFF):** 4/4 case `B02B`, `B03`, `B05` (waves 2 & 4), `B06` (cancellation) đều `valid: true`; không có race/dropped tab.
  - **Chế độ thử nghiệm (`CODEX_WEB_GPT_FRESH_POOL=1`):**
    - Kịch bản 2 lượt cách nhau 12s: `preloadedTabs = 1` ổn định xuyên suốt 12s; Turn 2 hit `fresh_pool`, `acquireMs` giảm từ `2041.42 ms` xuống `22.77 ms` (`totalMs` `22.56s → 17.02s`), Turn Trace ghi đúng `meta.acquisitionKind: "fresh_pool"`.
    - `B02B --count 3`: `valid: true` (`1` `fresh_pool` hit `acquireMs = 14.05 ms`, `2` `cold` fallbacks do khoảng nghỉ mặc định ngắn).
    - `B05 --count 1` (concurrent waves 2 & 4): `valid: true` (`2` `fresh_pool` với `medianAcquireMs = 64.82 ms`, `medianComposerReadyMs = 49.65 ms`, `medianTotalMs = 19.10s`; `4` `cold` với `medianAcquireMs = 1914.06 ms`, `medianComposerReadyMs = 3077.29 ms`, `medianTotalMs = 23.92s`).
- Chưa test live `CODEX_WEB_GPT_FRESH_POOL=1` cho Gemini, AI Studio và M365; feature flag vẫn giữ mặc định OFF.

### Phase 5.3 — Resource policy

- Benchmark pool ON/OFF trong điều kiện retention không đổi.
- Sau đó thử giảm retained TTL, limit và warm grace riêng biệt.
- Thêm resource budget và demand-driven refill nếu dữ liệu hỗ trợ.

### Phase 5.4 — Client lifecycle

- Xác minh `/new` của Assistant và Codex CLI.
- Nếu có lifecycle signal đáng tin cậy, sử dụng như optimization hint.
- Không phụ thuộc hint để đảm bảo correctness.
- Chỉ release retained surface đã xác minh ownership và persistence.

### Phase 5.5 — Acceptance và release

- B07–B12 và regression B01–B06.
- Attachment E2E qua Codex CLI và Assistant.
- Full core/launcher tests, typecheck, architecture integrity.
- Build runtime và live smoke trên bản build.
- Kiểm thử Windows thứ hai và macOS khi có môi trường.
- Chốt default policy dựa trên dữ liệu, không dựa trên giả định.

## 13. Test matrix cho shared pool

| Group | Cases bắt buộc |
| --- | --- |
| Allocation | Pool hit/miss, incompatible target, atomic double claim |
| Isolation | Cùng key khác profile/provider, khác modality, stale document |
| Persistence | Resume sau eviction, require-retained miss, binding unchanged |
| Capacity | Global cap, provider cap, concurrent reservations, waiters |
| Cancellation | Abort prewarm, abort claim, abort running turn |
| Lifecycle | TTL, crash, logout, profile removal, shutdown |
| Foreground priority | Prewarm không chặn request thật, không starvation |
| Adapter | ChatGPT, Gemini, AI Studio, M365, speech/image regression |
| UI | Không cướp focus, không tự chọn tab, không hiển thị ghost turn |
| Metrics | Hit/miss chính xác, backward compatibility, privacy allowlist |
| Rollback | Flag OFF giữ hành vi hiện tại và cleanup pool |

## 14. Tài liệu liên quan

- [Performance Metrics](performance-metrics.md)
- [Reactive Scheduler và CDP Pool](troubleshooting/112-reactive-launcher-scheduler-cdp-pool-and-focus-clipboard-isolation.md)
- [Headless-first và Warm Grace](troubleshooting/115-headless-first-background-worker-host.md)
- [TurnTabManager](../launcher/electron/browser/turn-tab-manager.cjs)
- [TurnTabScheduler](../launcher/electron/browser/turn-tab-scheduler.cjs)
- [BaseBrowserProvider](../launcher/electron/browser/providers/base-browser-provider.cjs)
- [WebRuntimeLifecycle](../src/adapters/web/runtime-lifecycle.ts)
- [AssistantResponsesService](../src/assistant/assistant-responses-service.ts)

## 15. Quyết định và giới hạn review

Đề xuất chọn kiến trúc shared fresh surface pool, không xây dựng lại
scheduler và không tạo cơ chế riêng cho ChatGPT.

Ưu tiên prewarm trang mới trước, sau đó đo xem capability preparation
có cần tối ưu thêm không.

Static review đã xác nhận các thành phần dùng chung, capacity constants,
retention hiện tại và đặc thù navigation của bốn text adapter.
Chưa xác minh đầy đủ client-side `/new`, tất cả lease caller, độ an toàn
của resume sau eviction hoặc baseline live trên cả bốn adapter.

Thiết kế chưa thay đổi source code, configuration hoặc runtime.
Các thông số candidate, lease contract và rollout policy cần được
xác minh trong Phase 5.0 trước khi triển khai.

## 16. Checklist tiếp tục (Handoff sang máy khác)

- **Nhánh làm việc:** `feature/performance-metrics` (mốc code đã nghiệm thu từ commit `c6033d4`, `CODEX_WEB_GPT_FRESH_POOL` giữ mặc định OFF).
- **Lưu ý môi trường Windows:** Khi chạy `bun test ./tests` và `bun run launcher:test` ở máy chưa bật Developer Mode sẽ có 4 lỗi symlink `EPERM` đặc thù hệ điều hành (`tests/codex-route.test.ts` ×2, `tests/skills-bridge.test.ts`, `launcher/tests/runtime-host.test.cjs`); ngoài ra 0 lỗi logic.

### Việc cần làm tiếp theo

- [ ] **Merge nhánh `feature/performance-metrics` vào `main`:** Đã pass typecheck, architecture integrity (`0` cycles), builds, unit tests và 4/4 live benchmark Flag OFF trên ChatGPT. Nếu muốn merge ngay ở máy công ty hoặc máy nhà, kiểm tra `git pull --rebase` trước khi merge.
- [ ] **Mở rộng `scripts/performance-benchmark.ts` hỗ trợ đa adapter:** Thêm CLI flags `--provider chatgpt|gemini|ai-studio|m365`, `--model <model-id>`, và `--gap-seconds <n>` (khoảng nghỉ giữa các lượt `B02B` để prewarm kịp hoàn tất), thay hardcode `MODEL` và `"chatgpt"` trong `buildCodexArgs()` / `evaluateRecording()`, kèm unit test trong `tests/performance-benchmark.test.ts`.
- [ ] **Kiểm thử live `CODEX_WEB_GPT_FRESH_POOL=1` trên 3 adapter còn lại (Gemini, AI Studio, M365):**
  - Chú ý đặc thù từng provider: AI Studio có reopen cooldown `3s` và BotGuard; M365 có `maxSurfaces = 3` rất chật nên cần theo dõi capacity eviction.
  - Theo dõi log `browser.fresh_prewarm_ready` / `browser.fresh_prewarm_failed` và cập nhật selector `FRESH_TEXT_TARGETS` / `inspectFreshTextSurface` trong `launcher/electron/browser/fresh-surface-readiness.cjs` nếu DOM thực tế khác giả định.
  - Kiểm tra thêm AI Studio Speech/TTS & Gemini Image không bị ảnh hưởng regression.
- [ ] **Triển khai Phase 5.3 (Resource policy & tự động hóa thay vì thêm UI toggle):**
  - Thử nghiệm giảm `Retained TTL` / `Assistant retained limit` / `Warm grace` tách riêng khỏi pool để cân bằng RAM.
  - Thêm cơ chế backoff tự động khi một provider/profile liên tục fail readiness và guard RAM trước khi cân nhắc bật mặc định.
  - Chưa đưa `CODEX_WEB_GPT_FRESH_POOL` lên Settings UI trước khi xong Phase 5.3–5.5 (nếu cần expose sau này thì nối vào `FreshSurfacePool.setEnabled(boolean)` trong `launcher/electron/browser/fresh-surface-pool.cjs`).
- [ ] **Hoàn tất Phase 5.4–5.5 & chốt tài liệu:** Xác minh `/new` lifecycle cho Assistant/CLI, cập nhật trạng thái `✅ Đã Confirm` trong `docs/troubleshooting/README.md` cho các mục `129`–`142` sau khi nghiệm thu ổn định.

### Lệnh nhanh để test ở máy nhà (PowerShell)

Bật `CODEX_WEB_GPT_FRESH_POOL=1` trên Electron Launcher để kiểm chứng đa adapter:

```powershell
$env:CODEX_WEB_TURN_TRACE = "1"
$env:CODEX_WEB_GPT_FRESH_POOL = "1"
bun run launcher
```

Sau khi Launcher sẵn sàng (`/healthz` ok), có thể test tay bằng Codex CLI (`--ephemeral` cách nhau ~10–12 giây cho `-m gemini/...`, `-m ai-studio/...`, `-m m365-copilot/...`) hoặc mở tab **Monitoring → Performance → Start recording** để xem `Fresh pool tabs`, cột `Allocation` (`fresh_pool`) và `meta.acquisitionKind` trong `C:\Users\<user>\.codex-m365-copilot\diagnostics\turn-traces\`.

Câu nhắc nhanh để tiếp tục với AI ở máy nhà:

> *"Đọc mục 16 trong `docs/phase-5-new-conversation-first.md` và tiếp tục triển khai các mục TODO còn lại trên nhánh `feature/performance-metrics`."*
