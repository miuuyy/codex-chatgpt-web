# 129 — Gemini Mode/Model Picker CDP Fallback, Readiness & Submit Hardening

> **Trạng thái:** ⏳ Chờ User Test & Confirm
> **Phạm vi:** `gemini`, `web`, `playwright`, `cdp`, `performance`
> **Keywords:** `GeminiCapabilityPicker`, `clickWithVerifiedCdpFallback`, `submitPrompt`, `cdp-dom-inspector`

## ⚡ TL;DR

1. **Triệu chứng:** `GeminiCapabilityPicker` dùng `click()`/`isVisible()` thô không có readiness polling, không có `clickWithVerifiedCdpFallback` và cache cả khi chưa xác minh đầy đủ; đồng thời `submitPrompt` trên Windows nền có thể chạm timeout `1.500 ms` khi click Send (thực đo `trial: true` mất `1.234 ms`) và lặp click nếu timeout.
2. **Nguyên nhân gốc rễ:** Khi chạy nền (`BackgroundWorkerHost`) hoặc trên Windows, Playwright `click()` và thao tác mở menu có độ trễ > 1,5–2s; ngoài ra giao diện Gemini mới trên một số tài khoản (`lm-input-redesign` với toggle `Chat | Task`) ẩn `button[data-test-id="bard-mode-menu-button"]`.
3. **Cách sửa:** Áp dụng `waitForTriggerReady` (10s polling), `clickWithVerifiedCdpFallback` + xác minh postcondition cho mở menu / chọn model / mở submenu `thinking_level`, chỉ cache khi xác minh đủ `verifiedModel` & `thinkingSelected`, và đồng bộ `submitPrompt` (`trial: true` + `click timeout 4.000 ms` + không lặp click sau khi đã dispatch) trong [capability-picker.ts](../../src/adapters/gemini/capability-picker.ts) và [gemini-browser-worker.ts](../../src/adapters/gemini/gemini-browser-worker.ts); bổ sung skill [cdp-dom-inspector](../../.agents/skills/cdp-dom-inspector/SKILL.md).

## Chi tiết thay đổi

- [src/adapters/gemini/capability-document-cache.ts](../../src/adapters/gemini/capability-document-cache.ts):
  - Bổ sung `GeminiCapabilityDocumentCache` gắn guard lên `window.__codexGeminiCapabilityGuardV1` (sống xuyên suốt HTTP requests và CDP reconnect).
  - Turn 1 arm guard trên `/app` (hỗ trợ SPA transition sang `/app/{id}`), commit khi `resolveConversationId` hoàn tất; Turn 2+ (`launcherReused: true` + `existingConversationId`) kiểm tra `epoch`, `scope`, `pathname`, trạng thái trigger + nhãn hiển thị và `MutationObserver` trước khi bỏ qua mở Mode Picker (tiêu thụ 1 lần mỗi turn).
- [src/adapters/gemini/capability-picker.ts](../../src/adapters/gemini/capability-picker.ts):
  - Thêm `waitForTriggerReady` chờ nút Mode Picker visible & enabled tới 10s (hỗ trợ `AbortSignal` và instant mock guard).
  - Tích hợp `GeminiCapabilityDocumentCache` + telemetry `PerformanceTurnContext` (`hit` / `miss` / `capabilityCacheArmed` / `capabilityCacheCommitted`).
  - Bổ sung `openPicker` dùng `clickWithVerifiedCdpFallback` kiểm tra `verifyPlaywright` (`modeMenu` visible) và `readState` (`satisfied` / `ready` / `unsafe`) cho cả lần mở đầu và `reopenMenuIfClosed`.
  - Bổ sung `clickMenuItemWithFallback` xác minh postcondition sau click (`aria-checked="true"` hoặc menu đóng) và fallback CDP khi timeout cho cả model radio item lẫn `thinking_level` submenu/item.
  - Chỉ lưu `appliedByPage` khi cả `modelOutcome.selected`, `thinkingSelected` và `modelOutcome.verifiedModel` đều xác nhận.
- [src/adapters/gemini/gemini-browser-worker.ts](../../src/adapters/gemini/gemini-browser-worker.ts):
  - Truyền `{ readyTimeoutMs: 10_000, signal: options.signal }` vào `ensureCapabilityDetailed`.
  - Cập nhật `submitPrompt` theo chuẩn ChatGPT (`trial: true` 2s trước khi click, click timeout 4s, không click lại sau khi `clickAttempted = true`, log chi tiết trạng thái khi fail).
- [.agents/skills/cdp-dom-inspector/SKILL.md](../../.agents/skills/cdp-dom-inspector/SKILL.md): Skill read-only soi DOM/ARIA/hit-test qua CDP `launcher-browser.json`.
- [tests/gemini-browser-worker.test.ts](../../tests/gemini-browser-worker.test.ts) & [tests/gemini-capability-document-cache.test.ts](../../tests/gemini-capability-document-cache.test.ts): Bổ sung unit test cho CDP fallback (`ready` vs `unsafe`), không cache khi `thinkingSelected` thất bại, và cross-turn document cache hit/invalidation.
