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

Offline revalidation không phải một lần chạy benchmark mới. Chưa xác nhận B04.
