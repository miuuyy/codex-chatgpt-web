# 146: Luồng Assistant/Telegram trên Gemini đứng ~31s sau khi chọn model do `thinkingTrigger.hover()` thiếu timeout

- **Trạng thái:** ⏳ Chờ User Test & Confirm
- **Phạm vi:** `src/adapters/gemini/capability-picker.ts`, `src/adapters/gemini/gemini-browser-worker.ts`, `tests/gemini-browser-worker.test.ts`

## ⚡ TL;DR
- **Triệu chứng:** Khi gửi tin qua luồng Assistant/Telegram (`POST /clients/assistant/v1/responses`) vào `gemini/4-hydrogen`, UI đã chọn xong `Hydrogen Trung bình` rồi đứng im ~31 giây mới chịu gõ/gửi hoặc bị client hủy timeout (`modelSelectionMs = 30,912.01 ms`).
- **Nguyên nhân gốc rễ:** `GeminiCapabilityPicker.ensureThinkingLevel()` gọi `thinkingTrigger.hover().catch(() => {})` không truyền `{ timeout }`, nên khi popover Gemini mất hover/đóng hoặc che pointer, Playwright chờ mặc định **30,000 ms** trước khi fallback sang `clickWithVerifiedCdpFallback`; các lệnh đọc `getAttribute`/`innerText`/`isDisabled` trong picker và `composerLocator.focus()` cũng thiếu `{ timeout }`.
- **Cách sửa:** Đặt `THINKING_HOVER_TIMEOUT_MS = 1_000` (chỉ hover khi `menu.isVisible()`), `PICKER_READ_TIMEOUT_MS = 1_500` cho mọi `getAttribute`/`innerText`/`isDisabled` trong `capability-picker.ts`, và `{ timeout: 1_500 }` cho `composerLocator.focus()` ở retry submit.

## Kiểm chứng
- `bun test tests/gemini-browser-worker.test.ts tests/gemini-capability-document-cache.test.ts`: 16 pass, 0 fail.
- `bun run typecheck` & `bun run build`: exit 0.
- Live `POST /clients/assistant/v1/responses` (`gemini/4-hydrogen`, `reasoning: medium`):
  - Trước khi vá (`vStJHsE9xnP23WHk`): `modelSelectionMs = 30,912.01 ms`, `providerPreparationMs = 31,103.49 ms`, `timeToSubmitMs = 34,880.07 ms`, `totalMs = 40,643.34 ms`.
  - Sau khi vá (`CG71MKi9G8f5RICH`): `modelSelectionMs = 2,795.84 ms` (**-91.0%**), `providerPreparationMs = 2,919.38 ms`, `timeToSubmitMs = 5,477.57 ms`, `totalMs = 13,020.47 ms` (**-68.0%**).
