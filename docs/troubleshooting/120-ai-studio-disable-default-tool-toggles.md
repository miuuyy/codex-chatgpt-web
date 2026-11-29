# 120: Tự động tắt 5 chip Tools mặc định trên Google AI Studio khi vào trang lần đầu (Codex & Assistant)

> **Trạng thái:** ⏳ Chờ User Test & Confirm  
> **Providers:** `ai-studio`, `codex`, `assistant`, `playwright`  
> **Keywords:** `Structured outputs`, `Code execution`, `Function calling`, `Grounding with Google Search`, `URL context`, `AiStudioCapabilityPicker`, `ensureToolsDisabled`

## ⚡ TL;DR
1. **Triệu chứng:** Khi mở trang Google AI Studio lần đầu (hoặc chuyển model), một số toggle trong nhóm **Tools** (`Structured outputs`, `Code execution`, `Function calling`, `Grounding with Google Search`, `URL context`) có thể đang bật sẵn gây nhiễu luồng trả lời/tool-calling cho cả Codex và Assistant.
2. **Nguyên nhân gốc rễ:** `AiStudioCapabilityPicker` trước đây chỉ chọn Model (`ms-model-selector`) và Thinking Level, chưa chuẩn hóa trạng thái các công tắc trong panel **Tools**.
3. **Cách sửa:** Bổ sung `AI_STUDIO_DEFAULT_DISABLED_TOOLS` và `ensureToolsDisabled(page)` trong `AiStudioCapabilityPicker` (tự bung nhóm `Tools` nếu đang thu gọn, chỉ click tắt switch đang `aria-checked="true"` & không disabled, dùng `WeakSet<Page>` cache để chạy 1 lần khi vào trang mới hoặc sau khi `clearCache`/đổi model), áp dụng chung cho cả Codex (`runTurn`) và Assistant (`runManagedTurn`).

## Thay đổi
- [src/adapters/ai-studio/capability-picker.ts](../../src/adapters/ai-studio/capability-picker.ts): Thêm `AI_STUDIO_DEFAULT_DISABLED_TOOLS`, `AiStudioToolToggleSpec`, `AiStudioToolsDisableResult`, `ensureToolsDisabled(page)` và tích hợp vào `ensureCapabilityDetailed(page, target)` kèm cache `toolsDisabledPages`.
- [src/adapters/ai-studio/ai-studio-browser-worker.ts](../../src/adapters/ai-studio/ai-studio-browser-worker.ts): Reset `capabilityPicker` cache khi `waitForVisibleComposer` phải `reload()` trang và ghi log các tool mặc định vừa tắt trong `prepareProvider()`.
- [src/adapters/ai-studio/index.ts](../../src/adapters/ai-studio/index.ts): Export bổ sung `AI_STUDIO_DEFAULT_DISABLED_TOOLS`, `AiStudioToolToggleSpec`, `AiStudioToolsDisableResult`.
- [tests/ai-studio-adapter.test.ts](../../tests/ai-studio-adapter.test.ts): Bổ sung unit test kiểm tra tự bung nhóm `Tools`, tắt đúng toggle đang bật, cache theo SPA tab, và bao phủ cả `AiStudioAdapter.runTurn` (Codex) lẫn `AiStudioAdapter.runManagedTurn` (Assistant).
