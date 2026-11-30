# 125 - B03 báo invalid do cửa sổ correlation trace chồng lấn

## Trạng thái

Đã sửa, regression test và offline revalidation PASS. Chờ người dùng xác nhận.

## Hiện tượng

Benchmark B03 ngày 30/11/2026 trả về:

- `valid: false`
- `same_tab_retained_reuse_not_verified`
- 11/11 CLI invocation thành công.
- 11/11 browser turn hoàn thành.
- Không có foreign turn.
- Tất cả browser turn sử dụng cùng tab.

## Nguyên nhân

Trong `evaluateRecording`, cửa sổ correlation được mở rộng 1000ms ở cả hai đầu, trong khi khoảng cách giữa hai CLI invocation liên tiếp chỉ khoảng 500ms.

Kết quả kiểm tra 11 trace metadata thực tế xác nhận 10 invocation đầu tiên bị gán thêm trace của invocation kế tiếp. Điều kiện mỗi invocation có đúng một completed browser turn vì vậy bị thất bại.

Đây là lỗi benchmark evaluator, không phải lỗi tái sử dụng browser tab.

## Giải pháp

- Correlation theo thread ID và khoảng thời gian thực tế của invocation.
- Mỗi trace ID chỉ được phép thuộc đúng một invocation.
- Trace không có owner hoặc có nhiều owner bị coi là unattributed.
- Không bỏ qua điều kiện kiểm tra cùng tab, cùng thread hoặc allocation.
- Không thay đổi cơ chế capability cache hay browser scheduler.

## Kiểm chứng

Thêm ba regression test:

1. Hai invocation liền nhau cách 500ms.
2. Trace nằm ngoài invocation window.
3. Trace có nhiều invocation owner.

Kết quả: 60 test PASS, 0 FAIL, 307 assertions; TypeScript typecheck và git diff --check PASS.

Đánh giá lại offline bằng evaluator đã sửa, sử dụng session, invocation và trace metadata của recording gốc:

- `valid: true`
- `reasons: []`
- Matched/completed turns: 11/11.
- Unattributed turns: 0.
- Resource metrics usable: true (105 samples).

Recording gốc được giữ nguyên.

## Kết quả hiệu năng B03

| Metric | Cold | Retained median |
| --- | ---: | ---: |
| Acquire | 2838.16 ms | 9.66 ms |
| Model selection | 3130.24 ms | 29.37 ms |
| Provider preparation | 4720.89 ms | 102.47 ms |
| Total browser turn | 22308.95 ms | 9267.40 ms |
| Capability cache hit | 0/1 | 9/10 |

Retained đầu tiên miss do document guard rejected; chín lượt tiếp theo hit.
Cold turn arm thành công nhưng commit thất bại; toàn bộ 10 retained turn commit thành công.
Nguyên nhân cụ thể của cold commit failure chưa được xác minh.

Không nới lỏng document guard để đạt hit rate 100%.

## Báo cáo

- Recording gốc: `output/performance/1796024272938-3a2d58b7/B03-3bc50b7c-4320-4205-afae-303eb90c551f.json`
- Offline revalidation: `output/performance/1796024272938-3a2d58b7/B03-3bc50b7c-4320-4205-afae-303eb90c551f-revalidated.json`

Offline revalidation không phải một lần chạy benchmark B03 mới.

## Nghiệm thu bổ sung B04 ngày 30/11/2026

Evaluator đã sửa được kiểm chứng live trên commit `fed1693`.

### Lần chạy thứ nhất — INVALID đúng kỳ vọng

- 3/3 CLI invocation trả lời chính xác nhưng có 4 browser turns, gồm 1 failed seed và 3 completed turns.
- Seed đầu tiên thất bại với lỗi `Composer trống trước khi bấm nút Send`, sau đó CLI retry trên tab mới.
- Evaluator từ chối nghiệm thu vì seed không tương ứng duy nhất với một completed browser turn.
- Không có foreign turn; đây không phải lỗi correlation chồng lấn.
- Giữ nguyên tiêu chí validation, không bỏ qua failed browser turn.

### Lần chạy thứ hai — LIVE PASS

- `valid: true`, `reasons: []`.
- 3/3 CLI invocation exact reply.
- 3 matched turns, 3 completed turns, 0 unattributed turn.
- Cùng thread và cùng tab trong toàn bộ benchmark.
- Throttled event được xác nhận giữa warm control và resume.
- Resource metrics usable: true, 98 samples.
- Cache hit sau throttling: model selection 55.08 ms.

Report: `output/performance/1796026582218-7d6bbba3/B04-557681e3-7b13-4909-bfa3-a8a33ab56183.json`.

Kết luận: evaluator mới đã xử lý đúng cả recording hợp lệ lẫn recording có seed thất bại. B04 được nghiệm thu live; B03 vẫn là kết quả offline revalidation. Tiếp tục B05 để kiểm chứng correlation giữa các invocation đồng thời thuộc nhiều thread độc lập.
