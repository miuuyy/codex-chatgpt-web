# 123 — Playwright click thành công nhưng ChatGPT Model Picker không mở

> **Trạng thái:** ⏳ Chờ User Test & Confirm
> **Phạm vi:** ChatGPT, Shared Web Browser, Performance Phase 3

## 1. Hiện tượng

Phase 3A chạy Codex CLI thực tế ngày 30/11/2026 với GPT-6.2, reasoning low, một seed turn và 10 retained turns.

Tại trace `YRos0jZy_Lmxv0LU`, Playwright click không báo lỗi nhưng thao tác chờ Model Picker hiển thị timeout sau 2.000 ms.

Phase 2 chỉ kích hoạt CDP fallback khi locator.click ném TimeoutError. Timeout ở bước xác nhận menu nằm bên ngoài helper nên không được recovery.

## 2. Bản sửa

Bổ sung callback tùy chọn `verifyPlaywright` vào shared helper `clickWithVerifiedCdpFallback`.

- Playwright click thành công và postcondition được xác nhận: tiếp tục bình thường.
- Click hoặc postcondition timeout: đi vào cùng luồng verified CDP recovery.
- Menu đã mở: không dispatch thêm input.
- Menu vẫn đóng và target vượt qua kiểm tra an toàn: cho phép tối đa một CDP fallback press.
- Trạng thái mơ hồ, target bị che hoặc lỗi không phải timeout: từ chối fallback.
- Không mở rộng fallback sang nút gửi prompt hoặc thao tác có side effect khác.

ChatGPT tích hợp callback tại `openPicker`, áp dụng cho cả ba vị trí mở hoặc mở lại picker.

## 3. Kết quả Phase 3A trước bản sửa bổ sung

| Chỉ số | Kết quả |
| --- | ---: |
| Codex CLI trả lời chính xác OK | 11/11 |
| Browser turns hoàn thành | 11 |
| Browser turns thất bại | 1 |
| Retained turns hoàn thành | 9 |
| Cold allocations hoàn thành | 2 |
| Browser turns ngoài workload | 16 |
| Median retained acquire | 11 ms |
| Median retained total | 14.224,19 ms |
| Recording cleanup | PASS |
| Benchmark validity | INVALID |

Report: `output/performance/1796020053405-bf29b95f/B03-260b1748-33f2-4c07-a3fb-5a497f0d336e.json`.

Baseline trước Phase 1 và Phase 2 cũng INVALID, có hai completed cold turns và ba failed browser turns. Kết quả mới ghi nhận retained reuse hoạt động trên nhiều lượt, nhưng chưa đủ điều kiện kết luận mức cải thiện hiệu năng.

Không sử dụng CPU/RAM hoặc latency từ recording bị contamination làm số liệu nghiệm thu chính thức.

Provider preparation của phần lớn retained turns vẫn khoảng 3,1–3,5 giây; có một outlier 33,2 giây. Chưa có bằng chứng xác nhận tỷ lệ document cache hit thực tế hoặc nguyên nhân cache miss. Cần đo riêng capability selection thay vì suy luận từ tổng provider preparation.

## 4. Kiểm thử bản sửa bổ sung

| Hạng mục | Kết quả |
| --- | --- |
| Shared helper unit tests | 18 PASS |
| Regression tests | 80 PASS |
| TypeScript typecheck | PASS |
| Git diff check | PASS |
| Chromium: normal | PASS, 117 ms |
| Chromium: click acknowledged nhưng menu chưa mở | PASS, CDP recovery 481 ms |
| Chromium: ambiguous state | PASS, từ chối fallback |
| Chromium: blocked target | PASS, từ chối fallback |

Fixture Chromium ban đầu thất bại khi tái sử dụng Page với setContent và khai báo biến JavaScript toàn cục. Sau khi cô lập mỗi scenario trong Page mới, dùng IIFE, kiểm tra initial state và pageerror, cả bốn scenario đều PASS mà không cần thay đổi production code thêm.

Đây là fixture có chủ đích tái tạo lỗi, không phải bằng chứng rằng lỗi production đã được loại bỏ hoàn toàn.

## 5. Nghiệm thu còn lại

- Nạp bản sửa mới vào Gateway trong lần restart được người dùng đồng ý.
- Chạy lại B03 từ PowerShell độc lập, không sử dụng local bridge để điều khiển hoặc polling trong thời gian recording.
- Kiểm tra B04 sau warm grace, CDP reconnect, thay đổi model và reasoning effort.
- Bổ sung telemetry phân biệt capability cache hit/miss và thời gian model selection nếu vẫn chưa xác định được bottleneck.
- Chỉ xác nhận Phase 3 hoàn tất khi kiểm tra live và benchmark đạt tiêu chí validity.

## 6. File liên quan

- [Shared verified CDP click](../../src/adapters/web/browser/verified-cdp-click.ts)
- [ChatGPT capability picker](../../src/adapters/chatgpt/capability-picker.ts)
- [Shared fallback tests](../../tests/verified-cdp-click.test.ts)
- [Troubleshooting 121](./121-chatgpt-cross-turn-capability-cache.md)
- [Troubleshooting 122](./122-chatgpt-model-picker-verified-cdp-fallback.md)

## 7. Phase 3B — Capability Cache Telemetry

Đã bổ sung telemetry xuyên suốt Gateway → Browser Control Server → Performance Store → Benchmark Report.

### Cache metadata

| Trường | Ý nghĩa |
| --- | --- |
| capabilityCache | hit, miss hoặc not-applicable |
| capabilityCacheMissReason | Nhóm nguyên nhân không sử dụng document cache |
| capabilityCacheArmed | Kết quả tạo guard sau khi xác minh capability |
| capabilityCacheCommitted | Kết quả commit guard sau khi hoàn thành turn |

Nguyên nhân miss được phân loại thành cold-allocation, missing-conversation, effort-mismatch, document-guard-rejected, picker-unavailable và picker-disabled.

Lượt không thuộc managed cache được đánh dấu not-applicable. Recording cũ chưa có telemetry được thống kê riêng dưới unreported, không bị coi là cache miss.

### Provider preparation breakdown

- composerReadyMs: chờ composer xuất hiện.
- composerIdleMs: chờ composer sẵn sàng.
- clipboardSetupMs: khởi tạo clipboard hook.
- modelSelectionMs: toàn bộ quá trình xác minh và lựa chọn capability, bao gồm cache lookup và fallback nếu cần.

Các metric trên là thành phần của providerPreparationMs, không cộng thêm lần nữa vào tổng latency.

Benchmark report thống kê riêng cold và retained allocations, cache hit rate, nguyên nhân miss, arm/commit outcome và latency từng thành phần.

### Kiểm thử

| Hạng mục | Kết quả |
| --- | --- |
| Core regression | 103 PASS |
| Launcher control và performance store | 13 PASS |
| Picker telemetry integration và các suite liên quan | 39 PASS |
| TypeScript typecheck | PASS |
| Git diff check | PASS |

39 integration tests là lượt chạy lại một phần core regression, không cộng trùng vào tổng 116 test cases.

Launcher tests ban đầu bị Windows sandbox chặn tạo child process (spawn EPERM). Chạy lại với quyền được phê duyệt cho kết quả 13/13 PASS.

Telemetry chỉ lưu enum, boolean và số đo thời gian theo allowlist. Không bổ sung prompt, response, URL hay authentication data.

Phase 3B không thay đổi điều kiện chấp nhận cache hoặc chính sách retry.

### Phase 3C — Live benchmark

Cần nạp lại cả Gateway và Electron Launcher để sử dụng telemetry mới. Sau đó chạy benchmark từ PowerShell độc lập:

```powershell
Set-Location 'D:\HUYTVDEV\codex-chatgpt-web'

$codexBin = 'D:/setup/nodejs/npm-global/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe'
$codexHome = 'D:/HUYTVDEV/.codex-runner'

bun run scripts/performance-benchmark.ts --case B03 --count 10 --codex-bin $codexBin --codex-home $codexHome --timeout-seconds 180
```

Sau B03, chạy B04 để kiểm tra retained tab sau warm grace:

```powershell
bun run scripts/performance-benchmark.ts --case B04 --warm-gap-seconds 105 --codex-bin $codexBin --codex-home $codexHome --timeout-seconds 180
```

Không gửi request khác qua Gateway trong khoảng thời gian recording. Kiểm tra report sau khi runner kết thúc.

Tiêu chí đánh giá B03:

- Recording valid.
- 11 completed invocations, không có failed browser attempt.
- Một cold allocation và 10 retained allocations trên cùng tab.
- Không có unattributed browser turns.
- Toàn bộ completed turns có cache telemetry.
- Đánh giá cache hit rate, model selection latency và nguyên nhân miss dựa trên dữ liệu thực tế.

Trạng thái hiện tại: implementation và automated tests PASS; live validation của telemetry mới chưa thực hiện.
