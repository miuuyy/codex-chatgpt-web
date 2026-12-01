# 143 — Mở rộng Fresh Pool Readiness đa adapter, FreshPrewarmPolicy (Backoff + RAM Guard) và Scoped Retained Release

**Trạng thái:** ⏳ Chờ User Test & Confirm
**Ngày:** 2026-12-01
**Phạm vi:** `scripts/performance-benchmark.ts`, `launcher/electron/browser/fresh-surface-readiness.cjs`, `launcher/electron/browser/fresh-prewarm-policy.cjs`, `launcher/electron/browser/turn-tab-manager.cjs`, `launcher/electron/browser/retained-turn-release.cjs`, `src/adapters/web/engine.ts`

## ⚡ TL;DR
- **Triệu chứng / Nhu cầu:** Cần mở rộng `performance-benchmark.ts` cho 4 adapter, gia cố readiness cho M365 dual-origin & Gemini `/u/<n>/app`, bổ sung backoff + memory guard + pool telemetry ở Phase 5.3, và scoped retained release + bảo vệ fresh pool khỏi ephemeral turn ở Phase 5.4.
- **Nguyên nhân gốc rễ:** Benchmark runner trước đây hardcode `chatgpt/gpt-6.2`; `fresh-surface-readiness.cjs` chỉ nhận đúng 1 origin M365 và 1 path Gemini, đồng thời `sleepWithSignal` gọi `timer.unref()` gây lỗi Node 22 event-loop drain trong unit test; prewarm chưa có backoff/RAM guard; `/v1/turn/release` chưa lọc theo `provider`/`profileId` và `runManagedTurn` vẫn gắn `conversationIntent: "new"` cho request `retain: false`.
- **Cách sửa:** Thêm `--provider`/`--model`/`--gap-seconds` và thống kê `freshPool` vào `performance-benchmark.ts`; loại trừ `m365` khỏi `FRESH_TEXT_TARGETS` theo đặc thù `maxSurfaces = 3`, hỗ trợ Gemini `/u/<n>/app`, non-empty `[role="alert"]`, `verifyFreshTextSurfaceDetailed` và gỡ `timer.unref()` ở `sleepWithSignal`; tạo `FreshPrewarmPolicy` (backoff + `readProcessMetrics` RAM budget), env-configurable retention và event `fresh_prewarm_*`/`fresh_expired`; hỗ trợ `scope` trong `releaseRetainedConversation` & `/v1/turn/release` và chỉ gắn `conversationIntent: "new"` khi `retain !== false`.

## Chi tiết kiểm chứng
- Unit tests mới & mở rộng: `tests/performance-benchmark.test.ts` (19/19), `launcher/tests/fresh-surface-readiness.test.cjs` (10/10), `launcher/tests/fresh-prewarm-policy.test.cjs` (3/3), `launcher/tests/fresh-surface-pool.test.cjs`, `launcher/tests/performance.test.cjs`, `launcher/tests/browser-host.test.cjs`, `launcher/tests/control-server.test.cjs`, `tests/launcher-browser-host.test.ts`, `tests/web-turn-engine.test.ts`, `tests/assistant-routes-isolation.test.ts`.
- Live E2E macOS (`CODEX_WEB_GPT_FRESH_POOL=1`):
  - **Gemini:** `fresh_prewarm_ready` `1020–1836 ms`; `fresh_pool` hit giảm `acquireMs` từ `2419.75 ms → 25.02–39.21 ms` và `timeToSubmitMs` từ `4399.82 ms → 1930.79–2516.05 ms` (model `4-hydrogen`/`auto` bị `MISSING_RESPONSE_ENVELOPE` ` ```xml `, `4-neon` dính stall 60s cả `cold` & `fresh_pool`).
  - **AI Studio:** Chưa trigger được prewarm do upstream AI Studio báo `service is unavailable` (`4-hydrogen`) hoặc stall `>80s–230s` (`4-neon`) ở thời điểm test (`⏳ Chờ test lại khi upstream ổn định`).
  - **ChatGPT (`B02B`):**
    - Nền RAM cao (`retainedTabs = 4..5`, `2.0–2.7 GB`): `2/2` `valid: true`, `FreshPrewarmPolicy` skip (`memory_pressure`).
    - Nền Launcher sạch (`CODEX_WEB_GPT_RETAINED_TTL_MS=300000`, `CODEX_WEB_GPT_WARM_GRACE_MS=30000`, `--count 3 --gap-seconds 12`): `3/3` `valid: true`, Turn 2 hit `fresh_pool` (`acquireMs` `2618.97 ms → 90.08 ms`, `timeToSubmitMs` `5623.88 ms → 2575.68 ms`, `totalMs` `11.14 s → 6.79 s`), `medianPrewarmMs = 2178.41 ms`, và tự skip ở Turn 3 khi `rendererWorkingSetKb` đạt `2048 MB` (`retainedTabs = 3`).
  - **M365:** Đã loại trừ mặc định khỏi `FRESH_TEXT_TARGETS`.
