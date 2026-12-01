135 – Nút Copy ChatGPT ẩn do `content-visibility: hidden` khiến worker rơi sang DOM/Turndown và Response Parser log luôn ghi `source: "web"`

**Trạng thái:** ⏳ Chờ User Test & Confirm

**Providers:** `chatgpt`, `web`, `diagnostics`

## ⚡ TL;DR

**Triệu chứng:** Xuất hiện 3 record `MISSING_RESPONSE_ENVELOPE` (`rp_15de85ae-0df1-47fa-ade5-c691c75c6ff9`, `rp_c0a69473-c07e-4a95-9195-8a22a3b82c91`, `rp_70715c13-c1f8-43af-a740-d8802613f205`) do phản hồi ChatGPT bị trích xuất qua DOM/Turndown làm biến dạng `<webResponse>` thành inline backticks, đồng thời `ResponseParseDiagnostics` luôn ghi `source: "web"`.
**Nguyên nhân gốc rễ:** Nút `<button aria-label="Copy">` của ChatGPT dùng CSS `[@container_style(--actions-opacity:0)]:[content-visibility:hidden]` khi chưa hover hoặc ở tab nền khiến `assistantCopyBtn.isVisible()` trả về `false` và bỏ qua copy; ngoài ra `BaseWebBrowserWorker`/`WebTurnEngine` chưa truyền `responseSource` từ `ChatGptBrowserWorker`.
**Cách sửa:** Cho `ChatGptClipboardSalvage` kiểm tra `count() > 0`, thử hover `turnTarget` rồi tạm ép `--actions-opacity: 1` + `content-visibility: visible` trên DOM (không `bringToFront()`), bổ sung fallback `click({ force: true })` / `el.click()` và dọn sạch style ở `finally`; đồng thời truyền `responseSource?: "clipboard" | "dom"` lên `WebTurnEngine` → `ResponseParseDiagnostics`.

## Chi tiết thay đổi

1. [chatgpt-clipboard-salvage.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/chatgpt/chatgpt-clipboard-salvage.ts): Tách `resolveCopyButton()` (kiểm tra `count() > 0`, thử `hover({ force: true })`, nếu vẫn ẩn thì tạm ép `--actions-opacity: 1` và `content-visibility: visible`/`opacity: 1`/`visibility: visible`/`pointer-events: auto` với `data-codex-prev-style` để khôi phục sạch trong `finally`) và `clickCopyButton()` (3 tầng: normal click → `click({ force: true })` → `el.click()`).
2. [base-browser-worker.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/browser/base-browser-worker.ts) & [chatgpt-browser-worker.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/chatgpt/chatgpt-browser-worker.ts): Thêm `responseSource?: "clipboard" | "dom"` vào `BaseBrowserTurnResult`, truyền `page` qua `createResult()`, và dùng `WeakMap<Page, "clipboard" | "dom">` (`extractionSources`) theo từng `Page` để an toàn đồng thời.
3. [definition.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/definition.ts) & [engine.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/engine.ts): Thêm `responseSource?: "clipboard" | "dom"` vào `WebBrowserTurnExecutionOutput` và dùng `result.responseSource ?? ("web" as const)` trong `parseDiagContext`.
4. [chatgpt-adapter.test.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/tests/chatgpt-adapter.test.ts): Bổ sung unit test cho cơ chế reveal + 3-tier click fallback của `ChatGptClipboardSalvage`, truyền `responseSource` trên `ChatGptBrowserWorker`, và kiểm tra `WebTurnEngine` ghi đúng `source: "clipboard"` vào `ResponseParseDiagnostics`.
