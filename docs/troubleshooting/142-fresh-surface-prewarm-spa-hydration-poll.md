# 142 — Background prewarm tự hủy ngay sau loadURL vì thiếu vòng chờ SPA hydration

**Trạng thái:** ⏳ Chờ User Test & Confirm
**Ngày:** 2026-12-01
**Phạm vi:** `launcher/electron/browser/fresh-surface-readiness.cjs`, `launcher/electron/browser/fresh-surface-prewarm.cjs`, `launcher/electron/browser/turn-tab-manager.cjs`

## ⚡ TL;DR
- **Triệu chứng:** Khi bật `CODEX_WEB_GPT_FRESH_POOL=1` trên ChatGPT Web, `preloadedTabs` nháy lên `1` lúc reserve rồi tự hủy về `0` chỉ sau ~1–2s nên lượt tiếp theo vẫn luôn hit `cold` (`0%` fresh pool hit).
- **Nguyên nhân gốc rễ:** `loadCommittedBrowserSurface()` resolve ngay khi document commit (`did-finish-load` / `loadURL()`), trước khi React SPA của ChatGPT hydrate `#prompt-textarea` và `profileMenu`, trong khi `verifyFreshTextSurface()` chỉ probe đúng 1 lần tại `t=0ms` rồi reject luôn; ngoài ra `did-navigate-in-page` lúc client router init cũng làm invalidate nhầm ngay cả khi URL vẫn là trang chủ `/`.
- **Cách sửa:** Bổ sung tham số `pollTimeoutMs` (mặc định `0` giữ foreground instant, đặt `10_000ms` nhịp `250ms` ở `createFreshTextSurface`), tách `guardInPageNavigation` chỉ invalidate khi URL lệch `matchesFreshTextTarget`, và log `browser.fresh_prewarm_ready` / `browser.fresh_prewarm_failed` trong `TurnTabManager.prewarmFreshSurface()`.

## Chi tiết kiểm chứng
- Unit test: `launcher/tests/fresh-surface-readiness.test.cjs` (hydrating poll, URL drift early exit, abort early exit).
- Live E2E: chạy kiểm chứng `CODEX_WEB_GPT_FRESH_POOL=1` trên Electron Launcher + Codex CLI (`preloadedTabs=1`, `acquisitionKind="fresh_pool"`).
