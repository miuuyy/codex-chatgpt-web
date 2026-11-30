# 124 — ChatGPT reasoning effort không thay đổi khi xác minh model

> **Trạng thái:** ⏳ Chờ User Test & Confirm
> **Phạm vi:** ChatGPT Capability Picker, Document Cache, Performance Phase 3C
> **Ngày:** 30/11/2026

## 1. Hiện tượng

Benchmark B03 yêu cầu GPT-6.2 với reasoning low (`none`), nhưng giao diện vẫn giữ effort `high`.

Mặc dù Codex CLI trả lời đúng OK, capability picker không xác nhận được effort đích. Document cache vì vậy không được arm và các retained turns tiếp tục phải xác minh capability.

| Chỉ số trước bản sửa | Cold | Retained 1 | Retained 2 |
| --- | ---: | ---: | ---: |
| Model selection | 8.689 ms | 6.087 ms | 6.081 ms |
| Provider preparation | 10.144 ms | 6.121 ms | 6.107 ms |
| Cache armed | false | false | false |
| Cache committed | false | false | false |

Report: `output/performance/1796022024174-931638ae/B03-3964d0e8-b18e-4ab5-836b-038db8832a99.json`.

Recording INVALID do có browser turns ngoài workload và chưa hoàn thành xác minh retained reuse. Các số liệu trên chỉ phục vụ chẩn đoán, không sử dụng làm kết quả nghiệm thu hiệu năng.

## 2. Nguyên nhân gốc

Giao diện Model Picker mới có hai view cùng tồn tại trong DOM:

- Power view: điều chỉnh reasoning effort.
- Model radio view: chọn model.

Slider có `role="slider"` và `aria-hidden="true"`, chỉ đóng vai trò hiển thị. Control thực sự tiếp nhận phím điều chỉnh là menu item có `aria-label="Power"`.

Nút Select model hiển thị tên effort hiện tại, chẳng hạn `High`, thay vì tên model. Quick match cũ không nhận diện được GPT-6.2 đã được chọn.

Việc mở radio view không cần thiết khiến Power bị `aria-disabled="true"` và bị radio track che khuất. Đóng menu bằng Escape rồi mở lại có thể vẫn giữ radio view.

Các probe xác nhận:

- Slider trực tiếp không thay đổi effort.
- Click toggle bị model radio chặn pointer events.
- Kích hoạt toggle bằng bàn phím bị từ chối vì control nằm trong vùng aria-hidden.
- Power đang active, enabled và có focus tiếp nhận ArrowLeft/ArrowRight đúng.
- Radio đã checked vẫn tồn tại trong DOM khi Power view đang active.

## 3. Bản sửa

### 3.1. Xác minh model mà không chuyển view không cần thiết

Đọc radio có `aria-checked="true"` ngay tại Power view.

Chỉ sử dụng quick match mới khi:

- Có đúng một checked radio.
- Có đúng một Power menu item.
- Power đang tương tác được, không bị che hoặc vô hiệu hóa.
- Power chứa visual slider có aria-hidden.
- Tên model khớp chính xác hoặc khớp theo ranh giới tên model hiện hành.

Không dùng fuzzy matching để xác nhận cache xuyên turn.

### 3.2. Điều chỉnh reasoning qua Power menu item

Kiểm tra control, trạng thái menu, hit-test và focus trước khi gửi phím ArrowLeft hoặc ArrowRight.

Sau mỗi input, xác nhận giá trị `data-selected-reasoning-effort` thay đổi đúng một mức theo hướng yêu cầu.

Nếu postcondition không đạt, dừng điều chỉnh thay vì lặp input mù.

Không force click, không DOM click và không gửi input tới visual slider bị ẩn.

Giữ luồng tương thích với picker cũ và Free Think Toggle.

### 3.3. Document cache

Không nới lỏng cache guard.

Cache chỉ được arm khi model đã xác minh và effort thực tế khớp đích. Cache commit vẫn phụ thuộc vào turn hoàn thành thành công.

## 4. Kết quả kiểm thử

| Hạng mục | Kết quả |
| --- | --- |
| Regression tests | 57 PASS, 0 FAIL |
| Assertions | 297 |
| TypeScript typecheck | PASS |
| Git diff check | PASS |
| Live GPT-6.2: high → none | PASS, 2.696 ms |
| Live GPT-6.2: none → high | PASS, 732 ms |
| Xác minh model không bị chuyển | PASS |
| Khôi phục effort ban đầu | PASS |
| Live probe exit code | 0 |

Live probe chạy implementation mới trên lease độc lập. Không gửi prompt và không tạo workload benchmark.

Kết quả cuối: `LIVE_PHASE3C_PASS true`.

Regression fixture mô phỏng radio view được giữ lại qua thao tác đóng/mở menu, Power bị vô hiệu hóa trong radio view và visual slider luôn aria-hidden trên giao diện mới.

Các trường hợp Power không phản hồi hoặc bị disable không được báo điều chỉnh thành công.

## 5. Giới hạn và nghiệm thu còn lại

Bản sửa đã được xác minh trực tiếp với GPT-6.2 đang được chọn sẵn. Chưa nghiệm thu live toàn bộ tổ hợp chuyển giữa các model khác nhau.

### 5.1. Cập nhật nghiệm thu B03 ngày 30/11/2026

Người dùng đã restart Gateway/Launcher và chạy B03 từ PowerShell độc lập.

Kết quả thực tế:

- 11/11 CLI invocation trả lời chính xác.
- 11/11 browser turn hoàn thành.
- 10/10 retained turn tái sử dụng cùng tab.
- 0 unattributed turn.
- 9/10 retained turn cache hit.
- 10/10 retained turn commit cache thành công.
- Median model selection của nhóm retained: 29.37 ms.
- Median provider preparation của nhóm retained: 102.47 ms.

Recording ban đầu báo invalid do lỗi cửa sổ correlation của benchmark evaluator, không phải do browser scheduler. Sau khi sửa evaluator và đánh giá lại offline từ dữ liệu gốc, B03 đạt `valid: true`.

Chi tiết tại [Troubleshooting 125](./125-performance-benchmark-overlapping-trace-windows.md).

### 5.2. Nghiệm thu B04 ngày 30/11/2026

Lần chạy thứ hai trên commit `fed1693` đạt LIVE PASS:

- 3/3 CLI invocation exact reply.
- 3/3 browser turn hoàn thành, không retry và không có foreign turn.
- Cùng tab `YaRQIpoUGVChWI4p` trong toàn bộ benchmark.
- Throttled event xuất hiện khoảng 90 giây sau warm retain.
- Resume sau throttling sử dụng cùng tab, nhưng không tái sử dụng kết nối CDP.
- Document capability cache HIT và commit thành công sau CDP reconnect.

| Metric | Cold | Warm control | After throttling |
| --- | ---: | ---: | ---: |
| Acquire (ms) | 2608.82 | 8.04 | 9.98 |
| Model selection (ms) | 3892.59 | 417.59 | 55.08 |
| Provider preparation (ms) | 5026.18 | 488.60 | 210.74 |
| Total (ms) | 27613.64 | 13402.03 | 15245.78 |
| Cache | MISS | MISS | HIT |
| Cache committed | false | true | true |

Report: `output/performance/1796026582218-7d6bbba3/B04-557681e3-7b13-4909-bfa3-a8a33ab56183.json`.

B04 lần đầu invalid do composer trống ở seed, CLI retry thành công trên tab mới. Tuy nhiên, cache sau throttling vẫn hit với model selection 37.87 ms. Lỗi composer không tái diễn trong lần chạy thứ hai và chưa được xác định nguyên nhân gốc.

### 5.3. Các giới hạn còn lại

- Cold turn arm thành công nhưng chưa commit được cache.
- Retained đầu tiên miss do document guard rejected; nguyên nhân cụ thể chưa được xác minh.
- Một trong chín cache hit có model-selection latency vượt mục tiêu 50 ms (70.51 ms).
- B04 đã nghiệm thu live; chưa có lần chạy B03 mới bằng evaluator đã sửa.
- B04 cache hit sau throttling đạt 55.08 ms, vẫn vượt mục tiêu 50 ms.
- Composer insertion reliability cần được theo dõi riêng.

Giữ nguyên document guard và các điều kiện an toàn. Chốt nghiệm thu Phase 3 trong phạm vi GPT-6.2 retained/throttled reuse, tiếp tục B05 concurrency. Không tuyên bố cache hit 100% hoặc tất cả cache hit dưới 50 ms.
