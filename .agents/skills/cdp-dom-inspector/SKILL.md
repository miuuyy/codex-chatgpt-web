---
name: cdp-dom-inspector
description: >-
  Chẩn đoán và xác minh DOM thật của các Web Provider (ChatGPT, Gemini, AI Studio,
  M365) thông qua Chrome DevTools Protocol (CDP) trên Electron Launcher.
  Sử dụng khi Turn Trace báo lỗi selector/Model Picker timeout hoặc cần kiểm tra
  cấu trúc DOM, thuộc tính ARIA và hit-test thực tế trên Windows/macOS.
---

# CDP DOM Inspector (Read-Only Diagnostic)

## 1. Phạm vi & Nguyên tắc an toàn

Skill này bổ trợ cho `windows-codex-cli-test` / `e2e-codex-cli-test` **khi cần chẩn đoán lỗi DOM/selector** (ví dụ `Model Picker click timeout`, `selector not found`, `elementFromPoint` bị overlay che).

Quy tắc bắt buộc:
- **Không chạy trong lúc benchmark đang ghi:** Kiểm tra `bun run src/cli.ts performance status --json` phải có `"recordingId": null`.
- **Chỉ đọc mặc định (Read-Only):** Không `bringToFront()`, không thay đổi focus tab, không gửi prompt, không sửa state cuộc trò chuyện.
- **Bảo vệ dữ liệu:** Tuyệt đối không in `control.token`, cookie, `auth.json` hoặc nội dung hội thoại dài của người dùng. Chỉ trích xuất metadata cấu trúc (`tagName`, `role`, `data-test-id`, `data-testid`, `aria-*`, `boundingBox`, `elementFromPoint`, nhãn UI ngắn `<= 80` ký tự).
- **Dùng Bun/Node.js:** Chạy script một lần bằng `bun -e` hoặc `node -e` với `playwright-core` (không dùng Python).
- **Ngắt kết nối sạch:** Dùng `try { ... } finally { await browser.close(); }` sau khi kết nối `connectOverCDP` (ngắt WebSocket CDP mà không đóng tab của Launcher).

## 2. Xác định CDP Endpoint từ `launcher-browser.json`

Đọc đường dẫn descriptor từ `~/.codex-m365-copilot/config.json` (trường `browserHostDescriptorPath`), mặc định thường là:
- Production: `~/.codex-m365-copilot/runtime/launcher-browser.json`
- Development: `~/.codex-m365-copilot/runtime/dev-launcher-browser.json` (hoặc tên tương ứng trong `config.json`)

```powershell
# Windows PowerShell
$cfg = Get-Content "$env:USERPROFILE\.codex-m365-copilot\config.json" -Raw | ConvertFrom-Json
$desc = Get-Content $cfg.browserHostDescriptorPath -Raw | ConvertFrom-Json
$desc | Select-Object profile, provider, endpoint
```

## 3. Soi DOM & Hit-Test của Control (mẫu chuẩn Bun/Node)

Chạy tại thư mục gốc repository `codex-chatgpt-web`. Ví dụ soi `modePickerTrigger` của Gemini (`gemini.google.com`) hoặc `modelPickerTrigger` của ChatGPT (`chatgpt.com`):

```powershell
bun -e '
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { chromium } from "playwright-core";

const cfg = JSON.parse(readFileSync(join(homedir(), ".codex-m365-copilot", "config.json"), "utf8"));
const desc = JSON.parse(readFileSync(cfg.browserHostDescriptorPath, "utf8"));

const browser = await chromium.connectOverCDP(desc.endpoint);
try {
  const pages = browser.contexts().flatMap(c => c.pages());
  const target = pages.find(p => p.url().includes("gemini.google.com"));
  if (!target) {
    console.log("OPEN_PAGES:", pages.map(p => p.url()));
    process.exit(1);
  }
  const info = await target.evaluate(() => {
    const sel = "button[data-test-id=\"bard-mode-menu-button\"]";
    const els = Array.from(document.querySelectorAll(sel));
    return els.map((el, i) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = (r.width > 0 && r.height > 0) ? document.elementFromPoint(cx, cy) : null;
      return {
        index: i,
        connected: el.isConnected,
        visible: r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility === "visible",
        disabled: el.matches(":disabled, [aria-disabled=\"true\"]") || Boolean(el.closest("[inert]")),
        ariaExpanded: el.getAttribute("aria-expanded"),
        ariaControls: el.getAttribute("aria-controls"),
        ariaHaspopup: el.getAttribute("aria-haspopup"),
        text: (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 80),
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        hitMatch: Boolean(hit && (hit === el || el.contains(hit))),
        hitTag: hit ? `${hit.tagName.toLowerCase()}.${String(hit.className || "").split(" ").slice(0, 2).join(".")}` : null,
      };
    });
  });
  console.log(JSON.stringify(info, null, 2));
} finally {
  await browser.close();
}
'
```

## 4. Soi Popover / Menu khi cần kiểm tra danh sách item

Chỉ thực hiện trên tab test/rỗng khi cần xác nhận DOM của menu dropdown sau khi mở (và nhấn `Escape` đóng lại sau khi kiểm tra):

1. Thử `locator.click()` hoặc kiểm tra bằng `clickWithVerifiedCdpFallback` (`src/adapters/web/browser/verified-cdp-click.ts`).
2. Chờ menu container xuất hiện rồi dump cấu trúc các item (`tagName`, `role`, `data-mode-id`, `value`, `aria-checked`, `aria-disabled`, `aria-controls`, `innerText` cắt ngắn `<= 80` ký tự).
3. Nếu cần xác minh thị giác trên Windows DPI cao, chụp riêng vùng bounding box menu bằng `await menuLocator.screenshot({ path: ... })` vào thư mục tạm và xóa sau khi xem xong.
4. Nếu phát hiện selector hoặc hành vi click khác biệt so với code hiện tại:
   - Sửa code ở máy Mac (`src/adapters/<provider>/...`), bổ sung unit test, và ghi `docs/troubleshooting/XXX-<tên-lỗi>.md`.
   - Pull sang VM Windows và chạy verify lại thực tế.
