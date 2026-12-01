# 144: Subframe redirect làm `guardNavigation` hủy nhầm prewarm trên Google AI Studio

- **Trạng thái:** ⏳ Chờ User Test & Confirm
- **Phạm vi:** `launcher/electron/browser/fresh-surface-prewarm.cjs`, `launcher/electron/browser/turn-tab-manager.cjs`

## ⚡ TL;DR
- **Triệu chứng:** Chạy live `CODEX_WEB_GPT_FRESH_POOL=1` trên Google AI Studio (`ai-studio/gemini-4-hydrogen`) bị hủy mọi tab prewarm sau `1.1–1.5s` với `browser.fresh_prewarm_aborted` (`unexpected-navigation`), khiến `freshPool.hits = 0`.
- **Nguyên nhân gốc rễ:** `guardNavigation` gắn trên `will-navigate` / `will-redirect` không kiểm tra `isMainFrame === false`, nên khi iframe nội bộ của AI Studio redirect sẽ kích hoạt `invalidate("unexpected-navigation")` như thể main frame chuyển sang URL lạ.
- **Cách sửa:** Bỏ qua các navigation/redirect có `isMainFrame === false` qua helper `resolveNavigationMainFrame()`, gắn log chẩn đoán `browser.fresh_prewarm_invalidated` (chỉ lưu `origin + pathname`), và kiểm chứng live lại AI Studio đạt `2/2` hit `fresh_pool` (`acquireMs` `2516 ms → 18–25 ms`).

## Kiểm chứng
- `node --test launcher/tests/fresh-surface-prewarm.test.cjs launcher/tests/fresh-surface-readiness.test.cjs launcher/tests/browser-host.test.cjs`: 89 pass, 0 fail.
- Live `ai-studio/gemini-4-hydrogen` (`B02B --count 3 --gap-seconds 12`): 3/3 pass, `prewarmReady = 2` (`medianPrewarmMs = 1650.45 ms`), Turn 2–3 hit `fresh_pool` (`18.05 ms` / `25.32 ms`).
- Live đổi model sang `ai-studio/gemini-4-neon` khi pool có tab `gemini-4-hydrogen`: không claim nhầm, fallback `cold` (`1772.2 ms`), pass `1/1`.
