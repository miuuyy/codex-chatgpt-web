---
name: windows-codex-cli-test
description: >-
  Kiểm thử E2E và performance benchmark bằng Codex CLI trên Windows PowerShell.
  Sử dụng khi cần chạy Codex CLI từ agent, xử lý Restricted Token Sandbox,
  kiểm chứng local bridge, retained tab reuse hoặc phân tích Turn Trace.
---

# Windows Codex CLI Testing

## 1. Phạm vi

Skill bổ sung cho `e2e-codex-cli-test`, tập trung vào Windows và PowerShell.
Quy trình được kiểm chứng thực tế ngày 2026-11-30.

Luồng kiểm thử:

Codex CLI → Local Responses API → Electron Launcher → Web AI.

Không dùng API AI bên ngoài để thay thế workload cần kiểm thử.

## 2. Kiểm tra môi trường

Chạy PowerShell tại thư mục gốc repository (nơi có `package.json`).
Không giả định repository nằm trên ổ D:, có cùng username hoặc cùng cấu hình
với máy đã kiểm thử. Ưu tiên PowerShell 7.3+ khi truyền TOML config override
cho native executable.

```powershell
Get-Command node,npm,bun,codex,git
codex --version
bun --version
Invoke-RestMethod -Uri 'http://127.0.0.1:17841/healthz'
bun run src/cli.ts performance status --json
```

Nếu thiếu dependency, thực hiện setup theo tài liệu repository trước khi test.
Các ví dụ sử dụng gateway mặc định `127.0.0.1:17841`. Nếu máy khác sử dụng
port khác, cập nhật đồng nhất health URL, Responses API base URL và
tham số `--port` của benchmark runner.

Điều kiện:

- Launcher đang chạy và health status là `ok`.
- Profile trình duyệt đã đăng nhập.
- Turn Trace đã được bật nếu cần phân tích hoặc benchmark.
- Không có recording khác đang hoạt động.
- Không tự động restart Launcher nếu chưa được người dùng đồng ý.

Nếu được phép khởi động Launcher với Turn Trace:

```powershell
$env:CODEX_WEB_TURN_TRACE = '1'
npm run launcher:start
```

## 3. Windows Restricted Token Sandbox

Agent đang chạy trong Windows sandbox có thể không khởi chạy được Codex CLI con.

Các biểu hiện đã gặp:

- Access denied khi tạo thư mục hoặc file tạm.
- SQLite database is readonly.
- App-server initialization failure.
- EPERM uv_spawn khi test gọi tiến trình con.
- Git không tạo được `.git/index.lock`.

Không kết luận ứng dụng bị lỗi chỉ dựa vào các biểu hiện này.

Nếu công cụ hỗ trợ phê duyệt quyền chính thức, sử dụng `exec_command` với:

```json
{
  "sandbox_permissions": "require_escalated",
  "justification": "Chạy Codex CLI con để kiểm thử local bridge; Codex con vẫn dùng sandbox read-only."
}
```

Phải chờ người dùng phê duyệt theo cơ chế của công cụ.
Không thay đổi ACL, không xóa lock file tùy tiện, không vô hiệu hóa sandbox,
không dùng `--dangerously-bypass-approvals-and-sandbox`.

Nếu không được phê duyệt, báo blocker hoặc hướng dẫn chạy từ PowerShell thông thường.

## 4. CODEX_HOME riêng cho kiểm thử

Sử dụng thư mục runner riêng đã được người dùng chuẩn bị, có config.toml hợp lệ.
Không ghi đè CODEX_HOME chính hoặc thay đổi route chính ngoài phạm vi yêu cầu.

Trên máy mới, sử dụng thư mục runner riêng bên dưới user home, hoặc chọn
một đường dẫn riêng có quyền ghi. Không mặc định sử dụng CODEX_HOME chính.

```powershell
$previousCodexHome = $env:CODEX_HOME
$runnerHome = Join-Path $HOME '.codex-bridge-test'
if (-not (Test-Path -LiteralPath (Join-Path $runnerHome 'config.toml') -PathType Leaf)) {
  throw 'Chưa có config.toml cho runner riêng. Chuẩn bị cấu hình test trước khi tiếp tục.'
}
$env:CODEX_HOME = $runnerHome
```

Chuẩn bị runner bằng quy trình cấu hình và xác thực được hỗ trợ bởi phiên bản
Codex CLI đang cài. Không tự sao chép auth.json hoặc toàn bộ CODEX_HOME chính.
Đảm bảo runner được cấu hình sử dụng local bridge, không gửi workload test
đến API AI bên ngoài.

Ưu tiên mở một PowerShell riêng dành cho kiểm thử. Nếu máy đã có runner
riêng, thay `$runnerHome` bằng đường dẫn runner đó.
Giữ nguyên `$runnerHome` trong suốt một đợt multi-turn hoặc benchmark.
Sau khi hoàn tất, khôi phục `$env:CODEX_HOME = $previousCodexHome` trong
PowerShell hiện tại. Không đặt biến môi trường vĩnh viễn ở cấp User/Machine.

Không xuất auth.json, token, API key hoặc nội dung config chứa credential.

## 5. Smoke test

Xác định native `codex.exe` theo mục 7 trước khi chạy ví dụ này.
Ưu tiên provider riêng cho
invocation kiểm thử. Không khai báo lại built-in provider `openai` trong
`model_providers`, vì Codex CLI có thể từ chối override provider này.

```powershell
if (-not $codexBin -or -not (Test-Path -LiteralPath $codexBin -PathType Leaf)) {
  throw 'Không tìm thấy native codex.exe; kiểm tra package đang cài.'
}
$providerArgs = @(
  '-c', 'model_provider="local-bridge-test"'
  '-c', 'model_providers.local-bridge-test.name="Local Bridge Test"'
  '-c', 'model_providers.local-bridge-test.base_url="http://127.0.0.1:17841/v1"'
  '-c', 'model_providers.local-bridge-test.wire_api="responses"'
  '-c', 'model_providers.local-bridge-test.stream_max_retries=0'
  '-c', 'model_providers.local-bridge-test.request_max_retries=0'
  '-c', 'model_reasoning_effort=low'
)
& $codexBin exec --ephemeral --skip-git-repo-check --sandbox read-only `
  --json `
  -m chatgpt/gpt-6.2 `
  @providerArgs `
  'Follow the required transport protocol and webResponse envelope. Set the final answer content to OK. Preserve the required four-backtick Markdown wrapper.'
```

Tiêu chí PASS: exit code 0, event `turn.completed`, final agent message
chính xác là OK và transport parser không báo lỗi.

Các override chỉ áp dụng cho invocation hiện tại, không sửa config.toml.
CLI retry bằng 0 không đồng nghĩa với việc bridge không có internal retry.
Prompt yêu cầu trả lời đúng một từ có thể xung đột với transport wrapper.
Nếu gặp `MISSING_TRANSPORT_FENCE`, kiểm tra raw response và trace; không
nới lỏng parser chỉ để smoke test PASS. Không âm thầm đổi prompt của
benchmark đang dùng làm baseline.

Cảnh báo Responses WebSocket có thể xuất hiện vì bridge fallback sang HTTP SSE.
Plugin sync warning hoặc 429 không nhất thiết làm smoke test thất bại.
Luôn đánh giá kết quả cuối và Turn Trace thay vì bỏ qua mọi lỗi.

## 6. Kiểm thử multi-turn

Thêm `--json` để thu JSONL và lấy thread ID từ event `thread.started`.

Không dùng `--ephemeral` cho session cần resume.
Không dùng `--last` vì có thể chọn nhầm session của người dùng.

```powershell
& $codexBin exec --json --skip-git-repo-check --sandbox read-only `
  -m chatgpt/gpt-6.2 `
  @providerArgs `
  'Follow the required transport protocol. Set the final answer content to OK.'

& $codexBin exec resume --json --skip-git-repo-check `
  -m chatgpt/gpt-6.2 `
  @providerArgs `
  -c 'sandbox_mode="read-only"' `
  THREAD_ID 'Follow the required transport protocol. Set the final answer content to OK.'
```

Thay THREAD_ID bằng ID thực tế từ invocation đầu.

Với Codex CLI v0.172.0, `exec resume` không hỗ trợ `--sandbox` tại vị trí
sau resume; dùng config override `sandbox_mode` như ví dụ.
Kiểm tra `codex exec resume --help` nếu phiên bản thay đổi.

Các event cần đối chiếu:

- `thread.started`
- `item.completed` với item type `agent_message`
- `turn.completed` hoặc `turn.failed`

## 7. Performance Benchmark Runner

Script: `scripts/performance-benchmark.ts`.
Tài liệu: `docs/performance-metrics.md`.

Dùng native codex.exe thay cho npm CMD/PowerShell shim để runner quản lý
tiến trình con chính xác, đặc biệt trong cancellation test.

Xác định native executable từ PATH trước, sau đó tìm trong đúng thư mục
package Codex của npm global. Không giả định cấu trúc package, ổ đĩa,
npm prefix hoặc kiến trúc CPU cố định.

```powershell
$native = Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue |
  Select-Object -First 1
$codexBin = $null
if ($native) {
  $codexBin = $native.Source
} else {
  $npmRoot = (npm root -g | Select-Object -Last 1).Trim()
  $packageRoot = Join-Path $npmRoot '@openai\codex'
  if (Test-Path -LiteralPath $packageRoot -PathType Container) {
    $candidates = @(Get-ChildItem -LiteralPath $packageRoot -Recurse -File `
      -Filter 'codex.exe' -ErrorAction SilentlyContinue)
    if ($candidates.Count -eq 1) {
      $codexBin = $candidates[0].FullName
    } elseif ($candidates.Count -gt 1) {
      $candidates | Select-Object FullName
      throw 'Có nhiều native executable; chọn đúng phiên bản và kiến trúc máy.'
    }
  }
}
if (-not $codexBin -or -not (Test-Path -LiteralPath $codexBin -PathType Leaf)) {
  throw 'Hãy xác định đường dẫn native codex.exe của bản cài hiện tại.'
}
& $codexBin --version
if ($LASTEXITCODE -ne 0) { throw 'Native Codex CLI không chạy được.' }
```

Nếu cài qua phương thức khác, gán `$codexBin` bằng đường dẫn tuyệt đối đến
native executable đã xác minh. Không tự cài lại, không chọn nhầm binary
của kiến trúc khác hoặc shim `.cmd`/`.ps1`.

Máy có VS Code extension và Codex CLI npm đồng thời có thể trả về các
executable khác phiên bản. So sánh `codex --version` với
`& $codexBin --version`; nếu khác nhau, xác định rõ bản muốn kiểm thử và
ghi lại phiên bản trong báo cáo. Không coi việc tìm thấy executable là
bằng chứng nó đã tương thích với local bridge.

Chạy smoke benchmark:

```powershell
bun run scripts/performance-benchmark.ts --case B03 --count 1 `
  --codex-bin $codexBin `
  --codex-home $env:CODEX_HOME
```

Chạy suite sau khi smoke benchmark hợp lệ:

```powershell
bun run scripts/performance-benchmark.ts --case all --count 5 `
  --codex-bin $codexBin `
  --codex-home $env:CODEX_HOME
```

| Case | Workload |
| --- | --- |
| B01 | Idle baseline |
| B02B | Sequential cold turns |
| B03 | Same-thread retained reuse |
| B04 | Resume sau warm grace |
| B05 | Concurrent waves 2 và 4 |
| B06 | Cancellation |

Runner tự start/stop recording, sao lưu baseline hiện có, đối chiếu trace,
kiểm tra validity và ghi JSON vào `output/performance/`.

Runner yêu cầu `config.toml` trong CODEX_HOME riêng và thư mục Turn Trace
đã tồn tại. Runner hiện tự truyền built-in provider `openai` cùng
`openai_base_url` tới local gateway, không sử dụng `$providerArgs` của
smoke test. Nếu cấu hình riêng xung đột, xử lý cấu hình trước khi benchmark,
không sửa route chính.

Nếu Launcher sử dụng thư mục dữ liệu tùy chỉnh, truyền `--core-home`
trỏ đến thư mục dữ liệu thực tế của Launcher. Dùng
`bun run scripts/performance-benchmark.ts --help` để kiểm tra options
của phiên bản repository hiện tại.

## 8. Cô lập workload benchmark

Đặc biệt quan trọng: nếu agent đang được điều khiển qua chính local bridge,
các lượt chat hoặc tool polling của agent cũng sinh browser workload.

- Ưu tiên chạy benchmark từ PowerShell độc lập.
- Không chat qua bridge, không chạy request khác, không polling qua AI
  trong khi recording cần dùng làm baseline.
- Không thao tác Start/Stop recording từ UI khác.
- Không xóa baseline cũ để làm sạch benchmark.
- Không sử dụng resource metrics nếu runner báo INVALID.

Nếu phải polling tiến trình bằng `write_stdin`, coi kết quả là lifecycle smoke
test và kiểm tra contamination trước khi sử dụng số liệu.

## 9. Phân tích Turn Trace

Đường dẫn mặc định (nếu Launcher dùng thư mục dữ liệu khác, thay bằng
đường dẫn thực tế của máy đang kiểm thử):

```powershell
$traceRoot = Join-Path $HOME '.codex-m365-copilot\diagnostics\turn-traces'
Get-ChildItem -LiteralPath $traceRoot -Recurse -File -Filter '*.json' |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 5 FullName,LastWriteTime
```

Đọc metadata một trace:

```powershell
$trace = Get-Content -LiteralPath $traceFile -Raw -Encoding UTF8 | ConvertFrom-Json
$trace.meta | Select-Object threadId,turnTraceId,finalStatus,durationMs,capturedAt
```

Gán `$traceFile` bằng đường dẫn thực tế đã xác định.

Đối chiếu thread ID, trace ID, tab ID, allocation và trạng thái completed.
Không in toàn bộ trace vì chứa prompt, source code và raw response.
Chỉ đọc trường lỗi cần thiết và loại bỏ dữ liệu nhạy cảm trước khi chia sẻ.

## 10. Bài học từ live test ngày 2026-11-30

Các kết quả dưới đây là evidence lịch sử của máy kiểm thử ban đầu,
không phải chứng nhận tương thích hoặc benchmark của mọi máy Windows.

Smoke Codex CLI với quyền được phê duyệt: PASS.
Performance API Start/Stop/Status/List/Get: PASS.
Benchmark Runner lifecycle: PASS.
Benchmark Runner unit tests: 13/13 PASS.
Live B03 benchmark validity: INVALID.

Hai invocation cùng thread trả lời OK nhưng có ba browser turns lỗi
Model Picker click timeout 2000ms.
Retained tab bị remove sau lỗi, retry tạo cold tab mới.
Ngoài ra có bốn browser turns từ conversation điều khiển làm nhiễu recording.

Không đánh đồng CLI exit code 0 với browser performance benchmark PASS.
Không dùng recording này để kết luận retained reuse cải thiện latency.
Cần phân biệt kết quả benchmark ban đầu với các lần chạy lại sau bản sửa.

Kết quả cập nhật:

- B03: báo cáo đã được tái kiểm định offline, valid; 10/10 retained reuse,
  9/10 capability cache hit.
- B04: chạy lại live PASS, xác nhận cùng tab sau warm grace và CDP reconnect.
- B05: live PASS với 6/6 invocation, nhưng có một browser attempt lỗi
  Model Picker trước khi retry thành công.
- Phase 4.1: smoke CLI PASS với prompt bảo toàn transport wrapper.
- Free/Plus capability: live PASS 9/9; raw API profile isolation PASS 4/4.
- Phase 4.2: attachment raw API PASS 6/6 requests, chính xác 12/12 ảnh
  qua hai lần restart Launcher.
- B01, B02B và B06 chưa nghiệm thu; B03–B05 cần chạy lại trên code mới nhất.

Không coi kết quả trước khi sửa code là benchmark của bản hiện tại.
Chi tiết và đường dẫn evidence tại `docs/performance-metrics.md`.

### Kiểm thử attachment

- Tạo PNG tổng hợp chứa marker ngẫu nhiên bằng `System.Drawing` trên Windows.
  Không đưa marker vào prompt; không dùng ảnh cá nhân hoặc screenshot nhạy cảm.
- Raw API `/v2/responses`: gửi một ảnh ở cold turn, sau đó hai và ba ảnh mới
  trên cùng `conversation_key`, kiểm tra `conversation_id` không đổi.
- Chỉ định profile đang kiểm thử; không đổi profile để né quota hoặc lỗi.
- PASS khi HTTP 200, output khớp chính xác marker theo thứ tự ảnh,
  đúng conversation ID. Ghi duration, status, expected và actual vào JSONL.
- Dùng `System.Net.Http.HttpClient` để giữ response body cả khi HTTP 4xx/5xx.
- Không tự retry khi chưa phân loại lỗi; không suy diễn exact-once upload
  từ kết quả HTTP hoặc nội dung trả lời.
- Lỗi `Non-multiple file input can only accept single file`: xem
  `docs/troubleshooting/128-chatgpt-multiple-image-camera-input-selection.md`.
- Raw API PASS không thay thế E2E Codex CLI với `--image`, kiểm thử Free
  hoặc kiểm chứng browser trace khi cần xác minh upload/submit.

## 11. Kiểm tra sau khi hoàn tất

```powershell
bun test tests/performance-benchmark.test.ts
bun run typecheck
bun run src/cli.ts performance status --json
git diff --check
git status --short --branch
```

Xác nhận recordingId là null và storageError là false.
Không tự động xóa Turn Trace, benchmark reports, CODEX_HOME hoặc dữ liệu người dùng.
Không tự động commit, push hoặc restart Launcher nếu chưa được yêu cầu.
