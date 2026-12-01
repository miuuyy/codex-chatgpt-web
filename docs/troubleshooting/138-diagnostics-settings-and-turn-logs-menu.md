138 – Cho phép cấu hình giới hạn lưu trữ Diagnostics Log (`diagnostics-settings.json`) & gom nhóm `Monitoring` (`Usage`, `Performance`, `Diagnostics`)

**Trạng thái:** ⏳ Chờ User Test & Confirm

**Providers:** `web`, `diagnostics`, `launcher`, `electron`

## ⚡ TL;DR

**Triệu chứng:** Ngưỡng lưu trữ log (`10 MB` mỗi file × 2 file xoay vòng, `7 ngày`, `256 KB`/trường) đang hardcode và tên menu `Response Parser` không còn bao quát các lỗi `browser`/`quota`/`loop_guard`/`bridge`.
**Nguyên nhân gốc rễ:** Chưa có file settings hot-reload và UI chỉnh cấu hình lưu trữ cho Diagnostics, còn nhãn menu cũ đặt tên theo parser.
**Cách sửa:** Bổ sung `DiagnosticsSettingsStore` (`<configDir>/diagnostics-settings.json`) nối vào `ResponseParseLogStore` (hot-reload không cần restart), thêm nút `Storage settings` trên UI kèm dung lượng đang dùng trên đĩa, gom `Usage` / `Performance` / `Diagnostics` vào nhóm `Monitoring` (giữ nguyên route & file JSONL cũ).

## Chi tiết thay đổi

1. [diagnostics-settings-store.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/diagnostics/diagnostics-settings-store.ts), [types.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/diagnostics/types.ts) & [response-parse-log-store.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/src/adapters/web/diagnostics/response-parse-log-store.ts): Thêm `DiagnosticsLogSettings` (`enabled`, `maxFileMb` 1–100, `retentionDays` 1–90, `maxRecordKb` 32–2048) có hot-reload theo `mtimeMs`/`size`.
2. [response-parse-store.cjs](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/electron/infra/response-parse-store.cjs), [ipc-router.cjs](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/electron/app/ipc-router.cjs) & [preload.cjs](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/electron/preload.cjs): Thêm `getSettings()`, `saveSettings()`, `getCurrentDiskBytes()` và kênh IPC `launcher:response-parse-save-settings`.
3. [App.tsx](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/src/App.tsx), [i18n.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/src/i18n.ts), [types.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/src/types.ts), [ResponseParseSurface.tsx](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/src/components/ResponseParseSurface.tsx) & [styles.css](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/src/styles.css): Gom `Usage`, `Performance`, `Diagnostics` vào nhóm `Monitoring`, đổi nhãn header sang `Monitoring / Diagnostics`, và thêm panel `Storage settings` gọn nhẹ ngay trên đầu trang.
4. [response-parse-diagnostics.test.ts](file:///d:/HUYTVDEV/codex-chatgpt-web/tests/response-parse-diagnostics.test.ts) & [response-parse-diagnostics.test.cjs](file:///d:/HUYTVDEV/codex-chatgpt-web/launcher/tests/response-parse-diagnostics.test.cjs): Bổ sung test clamp, hot-reload `enabled`/`maxRecordKb`/`retentionDays` và `saveSettings()`.
