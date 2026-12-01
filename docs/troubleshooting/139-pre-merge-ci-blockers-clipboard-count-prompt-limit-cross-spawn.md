139 – Vá 4 lỗi CI blocker trước khi merge vào `main` (`buttonLocator.count`, ngưỡng Turn 2+, `cross-spawn`)

**Trạng thái:** ⏳ Chờ User Test & Confirm

**Providers:** `chatgpt`, `web`, `launcher`, `ci/cd`

## ⚡ TL;DR

**Triệu chứng:** Chạy kiểm tra CI trước khi merge gặp 4 lỗi: `tests/chatgpt-browser-worker.test.ts` lỗi `TypeError: buttonLocator.count is not a function`, 2 test Turn 2+ vượt ngưỡng `< 650` ký tự sau khi mở rộng `<commentary>` ở `SHORT_OUTPUT_FORMAT_ANCHOR`, và `bun run launcher:audit` fail vì lỗ hổng critical `cross-spawn@7.0.6`.
**Nguyên nhân gốc rễ:** `ChatGptClipboardSalvage.resolveCopyButton()` gọi thẳng `.count()`/`.hover()` mà mock locator tối giản không định nghĩa; 2 test độ dài Turn 2+ giữ ngưỡng cũ trước khi thêm hướng dẫn `<commentary>`; `electron-builder` kéo gián tiếp `cross-spawn@7.0.6`.
**Cách sửa:** Bảo vệ kiểm tra `typeof === "function"` cho `.count()`/`.hover()` trong `chatgpt-clipboard-salvage.ts`, cập nhật ngưỡng lean Turn 2+ trong 2 file test lên `< 950` ký tự (giữ nguyên các assertion cấu trúc), và override `"cross-spawn": "7.1.0"` trong `launcher/package.json` + cập nhật `launcher/bun.lock`.

## Chi tiết thay đổi

1. [chatgpt-clipboard-salvage.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/chatgpt/chatgpt-clipboard-salvage.ts): Kiểm tra `typeof buttonLocator.count === "function"` (fallback `1`) và `typeof containerLocator.hover === "function"` trước khi gọi.
2. [mcp-tool-catalog-renderer.test.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/tests/mcp-tool-catalog-renderer.test.ts) & [web-turn-engine-mcp-lookup.test.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/tests/web-turn-engine-mcp-lookup.test.ts): Điều chỉnh ngưỡng lean Turn 2+ từ `650` lên `950` ký tự cho khớp `SHORT_OUTPUT_FORMAT_ANCHOR` hiện hành (~860 ký tự vs Turn 1 ~8.800 ký tự).
3. [launcher/package.json](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/package.json) & [launcher/bun.lock](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/bun.lock): Thêm override `"cross-spawn": "7.1.0"` để vá `GHSA-ghv9-86vm-4v8m`.
