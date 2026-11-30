# 121 — ChatGPT mở Model Picker dư thừa giữa các turn

- **Trạng thái:** ⏳ Chờ User Test & Confirm
- **Phạm vi:** `chatgpt`, `web`, `playwright`, `cdp`, `performance`
- **Keywords:** `ChatGptCapabilityDocumentCache`, `launcherReused`, `Model Picker`, `MutationObserver`

## ⚡ TL;DR

1. **Triệu chứng:** Cùng model và thinking effort, các retained turn vẫn mất khoảng 3–5 giây để mở Model Picker.
2. **Nguyên nhân:** Adapter, worker và picker được tạo mới theo HTTP request, làm mất `WeakMap<Page, CachedCapabilityState>`; CDP Pool cũng có thể đóng kết nối sau 15 giây idle.
3. **Cách sửa:** Cache kết quả xác minh trong browser document, chỉ commit khi worker hoàn thành turn; kiểm tra conversation, gateway epoch, model/effort yêu cầu và trạng thái DOM trước khi bỏ qua picker.

## Thiết kế Phase 1

- [capability-document-cache.ts](../../src/adapters/chatgpt/capability-document-cache.ts): cache theo vòng đời document, không phụ thuộc instance của Playwright `Page`.
- [capability-picker.ts](../../src/adapters/chatgpt/capability-picker.ts): cache hit bỏ qua mở menu; cache miss thực hiện luồng xác minh cũ.
- [chatgpt-browser-worker.ts](../../src/adapters/chatgpt/chatgpt-browser-worker.ts): truyền conversation scope, commit sau khi hoàn thành browser turn và invalidate khi lỗi.
- Chỉ cache model đã xác minh bằng label chính xác và effort có thuộc tính DOM khớp. Không cache ngay sau thao tác chuyển model chưa được xác minh độc lập.
- Invalidate khi phát hiện mở menu, tương tác picker, thay đổi effort, chuyển conversation, pagehide hoặc reload. Tab mới, scope mới và gateway epoch mới không được dùng cache cũ.
- Không tăng CDP idle timeout, không thay đổi Adapter Registry, không thêm dependency.

## Kết quả kiểm thử

| Kiểm thử | Kết quả |
| --- | --- |
| Unit/regression trên 7 test files với config cô lập | 67 PASS, 0 FAIL |
| TypeScript typecheck | PASS |
| Chromium thật với HTML fixture cô lập | PASS |
| Cold fixture | 692 ms, mở picker 1 lần |
| Retained fixture, turn 2–10 | 5–11 ms, không mở picker |
| Mở menu thủ công, reload, explicit invalidation | Cache miss đúng kỳ vọng |

Regression ban đầu gặp EPERM vì test quota ghi vào config đang sử dụng của người dùng. Chạy lại với `CODEX_CHATGPT_WEB_HOME` riêng cho test đã PASS.

## Giới hạn và nghiệm thu

- Fixture kiểm thử Chromium thật nhưng không phải cuộc hội thoại ChatGPT thật.
- Test thay Page wrapper mô phỏng CDP reconnect; chưa xác nhận reconnect thực tế trong production.
- DOM khi đóng menu không công bố model hiện tại. Cache dựa vào kết quả xác minh trước đó và sự liên tục quan sát được của document; không bảo đảm phát hiện mọi thay đổi model âm thầm từ bên ngoài.
- Chưa restart Launcher/gateway để nạp code mới. Cần E2E Codex CLI retained turns, reconnect và kiểm tra log `document cache hit; picker skipped`.
- CDP click fallback thuộc Phase 2, chưa triển khai.
