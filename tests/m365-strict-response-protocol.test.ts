import { describe, expect, test } from "bun:test";
import {
  WebOutputTranslator,
  WEB_RESPONSE_CLOSE_TAG,
  WEB_RESPONSE_OPEN_TAG,
  parseStrictWebResponse,
} from "../src/adapters/web/protocol";

describe("M365 strict response protocol", () => {
  test("default output translator does not infer tools from shell fences or standalone JSON", () => {
    const translator = new WebOutputTranslator();
    expect(translator.translate("```bash\ngit status\n```").type).toBe("final_answer");
    expect(translator.translate('{"name":"exec_command","arguments":{"cmd":"git status"}}').type)
      .toBe("final_answer");
  });

  test("Markdown shell code fences remain final answer content", () => {
    const raw = `<webResponse>
## Lệnh mẫu

\`\`\`powershell
Invoke-RestMethod -Uri "https://YOUR_HOST/api"
\`\`\`
</webResponse>`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("final_answer");
    if (result.kind === "final_answer") {
      expect(result.content).toContain("Invoke-RestMethod");
      expect(result.content).toEndWith("```");
    }
  });

  test("ignores tool-call examples inside Markdown fences but parses the following real tool call", () => {
    const raw = [
      WEB_RESPONSE_OPEN_TAG,
      "Ví dụ XML chỉ để minh họa:",
      "```xml",
      '<tool_call>{"name":"read_file","arguments":{"path":"example.ts"}}</tool_call>',
      "```",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>',
      WEB_RESPONSE_CLOSE_TAG,
    ].join("\n");

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.commentary).toContain("Ví dụ XML chỉ để minh họa:");
      expect(result.commentary).toContain("example.ts");
      expect(result.calls.map(call => call.name)).toEqual(["exec_command"]);
    }
  });

  test("final answer may discuss response envelope syntax without being treated as multiple envelopes", () => {
    const raw = [
      WEB_RESPONSE_OPEN_TAG,
      "Parser chỉ nên coi thẻ ở biên ngoài là cấu trúc điều khiển.",
      "",
      `Tên thẻ mở là \`${WEB_RESPONSE_OPEN_TAG}\` và tên thẻ đóng là \`${WEB_RESPONSE_CLOSE_TAG}\`.`,
      "Các chuỗi này nằm trong nội dung Markdown nên phải được giữ nguyên như dữ liệu.",
      WEB_RESPONSE_CLOSE_TAG,
    ].join("\n");

    const result = parseStrictWebResponse(raw);

    expect(result.kind).toBe("final_answer");
    if (result.kind === "final_answer") {
      expect(result.content).toContain(`\`${WEB_RESPONSE_OPEN_TAG}\``);
      expect(result.content).toContain(`\`${WEB_RESPONSE_CLOSE_TAG}\``);
    }
  });

  test("final answer may contain an escaped response-envelope example", () => {
    const escapedOpen = WEB_RESPONSE_OPEN_TAG.replace("<", "&lt;").replace(">", "&gt;");
    const escapedClose = WEB_RESPONSE_CLOSE_TAG.replace("<", "&lt;").replace(">", "&gt;");
    const raw = [
      WEB_RESPONSE_OPEN_TAG,
      "Ví dụ cấu trúc được escape để hiển thị:",
      "",
      "```xml",
      escapedOpen,
      "nội dung minh họa",
      escapedClose,
      "```",
      WEB_RESPONSE_CLOSE_TAG,
    ].join("\n");

    const result = parseStrictWebResponse(raw);

    expect(result.kind).toBe("final_answer");
    if (result.kind === "final_answer") {
      expect(result.content).toContain(escapedOpen);
      expect(result.content).toContain(escapedClose);
    }
  });

  test("parses a complete atomic multi-tool batch", () => {
    const raw = `<webResponse>
<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>
<tool_call>{"name":"grep_code","arguments":{"query":"needle","path":"src"}}</tool_call>
</webResponse>`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.calls).toHaveLength(2);
      expect(result.calls.map(call => call.name)).toEqual(["read_file", "grep_code"]);
    }
  });

  test("rejects whole batch when final tool call is truncated", () => {
    const raw = `<webResponse>
<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>
<tool_call>{"name":"grep_code","arguments":{"query":"needle","path":"src"}}
</webResponse>`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("INCOMPLETE_TOOL_CALL");
    }
  });

  test("tách văn bản đứng trước tool call đầu tiên thành commentary thay vì hủy batch", () => {
    const raw = `<webResponse>
Ví dụ tool call:
<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>
</webResponse>`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.commentary).toBe("Ví dụ tool call:");
      expect(result.calls.map(call => call.name)).toEqual(["exec_command"]);
    }
  });

  test("gỡ thẻ <commentary> và giữ tool call", () => {
    const raw = `<webResponse>
<commentary>Mình sẽ kiểm tra **git** trước.</commentary>
<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>
<tool_call>{"name":"exec_command","arguments":{"cmd":"git log -1"}}</tool_call>
</webResponse>`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.commentary).toBe("Mình sẽ kiểm tra **git** trước.");
      expect(result.calls).toHaveLength(2);
    }
  });

  test("vẫn từ chối văn bản nằm sau tool call", () => {
    const raw = `<webResponse>
<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>
Xong rồi nhé.
</webResponse>`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("MIXED_TOOL_AND_TEXT_CONTENT");
    }
  });

  test("vẫn từ chối commentary chứa control marker ngoài code span", () => {
    const raw = `<webResponse>
Mình gọi thử <tool_call>{"name":"read_file"
<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>
</webResponse>`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("MIXED_TOOL_AND_TEXT_CONTENT");
    }
  });

  test("gộp 2 khối webResponse (khối đầu chỉ có chữ) thành commentary + tool call", () => {
    const raw = [
      "````markdown",
      "<webResponse>",
      "**Kết quả đối chiếu ban đầu:**",
      "- Nhánh hiện tại: `feature/performance-metrics`.",
      "</webResponse>",
      "````",
      "````markdown",
      "<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>',
      "</webResponse>",
      "````",
    ].join("\n");
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.commentary).toContain("Kết quả đối chiếu ban đầu");
      expect(result.commentary).toContain("`feature/performance-metrics`");
      expect(result.calls).toHaveLength(1);
      expect(result.rawResponse).toBe(raw);
    }
  });

  test("không gộp khi khối webResponse đầu chứa tool call", () => {
    const raw = [
      "<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"pwd"}}</tool_call>',
      "</webResponse>",
      "<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"ls"}}</tool_call>',
      "</webResponse>",
    ].join("\n");
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
  });

  test("rejects plain final answers without the required transport fence", () => {
    const result = parseStrictWebResponse("Đây là câu trả lời Markdown thông thường.");
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("MISSING_TRANSPORT_FENCE");
    }
  });

  test("rejects standalone JSON without the required transport fence", () => {
    const raw = '{"name":"exec_command","arguments":{"cmd":"git status"}}';
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("MISSING_TRANSPORT_FENCE");
    }
  });

  test("rejects an unfenced narrative final answer like the M365 UI regression", () => {
    const raw = `Mình chưa truy cập được repo của bạn từ môi trường hiện tại nên không thể đánh giá thực tế mã nguồn.

Để mình review nhanh, hãy gửi cây thư mục hoặc nội dung các file chính.`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("MISSING_TRANSPORT_FENCE");
    }
  });

  test("accepts fenced plain final answers without response envelope", () => {
    const raw = `\`\`\`\`markdown
# Kết quả

Không cần gọi công cụ.
\`\`\`\``;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("final_answer");
    if (result.kind === "final_answer") {
      expect(result.content).toBe("# Kết quả\n\nKhông cần gọi công cụ.");
    }
  });

  test("rejects action syntax without response envelope", () => {
    const toolOpen = `${"<"}tool_call>`;
    const toolClose = `${"<"}/tool_call>`;
    const raw = `${toolOpen}{"name":"exec_command","arguments":{"cmd":"git status"}}${toolClose}`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("MISSING_RESPONSE_ENVELOPE");
    }
  });

  test("rejects incomplete response envelope even for plain text", () => {
    const responseOpen = WEB_RESPONSE_OPEN_TAG;
    const result = parseStrictWebResponse(`${responseOpen}Câu trả lời chưa đóng envelope`);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("MISSING_RESPONSE_ENVELOPE");
    }
  });

  test("rejects patch markers without response envelope", () => {
    const raw = `*** Begin Patch
*** Add File: a.txt
+hello
*** End Patch`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("MISSING_RESPONSE_ENVELOPE");
    }
  });

  test("rejects malformed JSON without auto-healing", () => {
    const raw = `<webResponse>
<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}</tool_call>
</webResponse>`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") expect(result.code).toBe("INVALID_TOOL_JSON");
  });

  test("requires complete apply_patch envelope", () => {
    const raw = `<webResponse>
<custom_tool_call name="apply_patch">
*** Begin Patch
*** Add File: a.txt
+hello
</custom_tool_call>
</webResponse>`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") expect(result.code).toBe("INVALID_PATCH_ENVELOPE");
  });

  test("rejects truncated apply_patch carried inside function tool JSON", () => {
    const raw = `<webResponse>
<tool_call>{"name":"apply_patch","arguments":{"input":"*** Begin Patch\\n*** Add File: a.txt\\n+hello"}}</tool_call>
</webResponse>`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") expect(result.code).toBe("INVALID_PATCH_ENVELOPE");
  });

  test("rejects truncated apply_patch aliases before tool-name normalization", () => {
    for (const name of ["applypatch", "functions.apply_patch"]) {
      const raw = `<webResponse>
<tool_call>{"name":"${name}","arguments":{"input":"*** Begin Patch\\n*** Add File: a.txt\\n+hello"}}</tool_call>
</webResponse>`;
      const result = parseStrictWebResponse(raw);
      expect(result.kind).toBe("protocol_error");
      if (result.kind === "protocol_error") expect(result.code).toBe("INVALID_PATCH_ENVELOPE");
    }
  });

  test("rejects nested patch control envelopes", () => {
    const raw = `<webResponse>
<custom_tool_call name="apply_patch">
*** Begin Patch
*** Begin Patch
*** End Patch
*** End Patch
</custom_tool_call>
</webResponse>`;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") expect(result.code).toBe("INVALID_PATCH_ENVELOPE");
  });

  test("accepts valid Add File patch when every content line starts with +", () => {
    const rootName = "webResponse";
    const customName = "custom_tool_call";
    const responseOpen = `<${rootName}>`;
    const responseClose = `</${rootName}>`;
    const actionOpen = `<${customName} name="apply_patch">`;
    const actionClose = `</${customName}>`;
    const patchBegin = ["***", "Begin", "Patch"].join(" ");
    const patchEnd = ["***", "End", "Patch"].join(" ");
    const addFile = ["***", "Add", "File:", "a.txt"].join(" ");
    const raw = [
      responseOpen,
      actionOpen,
      patchBegin,
      addFile,
      "+first line",
      "+",
      "+third line",
      patchEnd,
      actionClose,
      responseClose,
    ].join("\n");

    const result = parseStrictWebResponse(raw);

    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]?.name).toBe("apply_patch");
    }
  });

  test("classifies invalid Add File line prefix as patch grammar error", () => {
    const rootName = "webResponse";
    const customName = "custom_tool_call";
    const responseOpen = `<${rootName}>`;
    const responseClose = `</${rootName}>`;
    const actionOpen = `<${customName} name="apply_patch">`;
    const actionClose = `</${customName}>`;
    const patchBegin = ["***", "Begin", "Patch"].join(" ");
    const patchEnd = ["***", "End", "Patch"].join(" ");
    const addFile = ["***", "Add", "File:", "a.txt"].join(" ");
    const raw = [
      responseOpen,
      actionOpen,
      patchBegin,
      addFile,
      "+first line",
      "missing plus prefix",
      "+third line",
      patchEnd,
      actionClose,
      responseClose,
    ].join("\n");

    const result = parseStrictWebResponse(raw);

    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("INVALID_PATCH_GRAMMAR");
      expect(result.message).toContain("Add File");
      expect(result.message).toContain("dấu +");
    }
  });

  test("classifies Delete File content as patch grammar error", () => {
    const rootName = "webResponse";
    const customName = "custom_tool_call";
    const responseOpen = `<${rootName}>`;
    const responseClose = `</${rootName}>`;
    const actionOpen = `<${customName} name="apply_patch">`;
    const actionClose = `</${customName}>`;
    const patchBegin = ["***", "Begin", "Patch"].join(" ");
    const patchEnd = ["***", "End", "Patch"].join(" ");
    const deleteFile = ["***", "Delete", "File:", "a.txt"].join(" ");
    const raw = [
      responseOpen,
      actionOpen,
      patchBegin,
      deleteFile,
      "+unexpected content",
      patchEnd,
      actionClose,
      responseClose,
    ].join("\n");

    const result = parseStrictWebResponse(raw);

    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("INVALID_PATCH_GRAMMAR");
      expect(result.message).toContain("Delete File");
    }
  });

  test("accepts exact outer 4-backtick transport wrapper", () => {
    const raw = `\`\`\`\`markdown
<webResponse>
Hoàn tất.
</webResponse>
\`\`\`\``;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("final_answer");
  });

  test("reports readable marker syntax instead of internal enum codes when envelope is missing", () => {
    const raw = `\`\`\`\`markdown
Dưới đây là bản vá:
<webResponse>
<custom_tool_call name="apply_patch">
*** Begin Patch
*** Update File: a.ts
@@ anchor @@
-old
+new
*** End Patch
</custom_tool_call>
\`\`\`\``;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("MISSING_RESPONSE_ENVELOPE");
      // Phải chứa cú pháp thực tế
      expect(result.message).toContain('<custom_tool_call name="apply_patch">');
      expect(result.message).toContain("*** Begin Patch");
      expect(result.message).toContain("<webResponse>");
      // Tuyệt đối không chứa enum nội bộ
      expect(result.message).not.toContain("CUSTOM_ACTION_OPEN");
      expect(result.message).not.toContain("PATCH_BEGIN");
      expect(result.message).not.toContain("ROOT_OPEN");
      // Chẩn đoán thiếu thẻ đóng
      expect(result.message).toContain("THIẾU thẻ đóng </webResponse>");
      // Chứa mẫu chuẩn của apply_patch
      expect(result.message).toContain("Mẫu chuẩn bắt buộc khi gọi apply_patch:");
    }
  });

  test("diagnoses narrative text outside envelope when both open and close tags exist", () => {
    const raw = `\`\`\`\`markdown
Lời dẫn trước envelope:
<webResponse>
<custom_tool_call name="apply_patch">
*** Begin Patch
*** Update File: a.ts
@@ anchor @@
-old
+new
*** End Patch
</custom_tool_call>
</webResponse>
\`\`\`\``;
    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("MISSING_RESPONSE_ENVELOPE");
      expect(result.message).toContain("BÊN NGOÀI cặp thẻ <webResponse>...</webResponse>");
    }
  });

  test("parses real-world copied apply_patch response without error", () => {
    const raw = `<webResponse>
<custom_tool_call name="apply_patch">
*** Begin Patch
*** Update File: styles.css
@@
-.json-tree-row\\.is-selected {
-  border-left-color: var(--primary);
-  background: rgb(59 130 246 / 11%);
-}
-
-/* Correct selected-row styling in both themes. */
-.json-tree-row.is-selected {
+.json-tree-row.is-selected {
   border-left-color: var(--primary);
   background: rgb(59 130 246 / 11%);
 }
 
-html[data-theme="light"] .json-tree-row\\.is-selected {
-  background: rgb(37 99 235 / 10%);
-}
-
-html[data-theme="light"] .json-tree-row\\.is-selected {
+html[data-theme="light"] .json-tree-row.is-selected {
   background: rgb(37 99 235 / 10%);
 }
*** End Patch
</custom_tool_call>
</webResponse>`;

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]?.name).toBe("apply_patch");
      expect(result.calls[0]?.arguments?.input).toContain("*** Update File: styles.css");
    }
  });

  test("handles response with trailing backticks after closing webResponse", () => {
    const raw = `<webResponse>
<tool_call>
{"name":"exec_command","arguments":{"cmd":"printf '%s\\\\n' '===== THEME TOGGLE HTML ====='; grep -n -B 5 -A 8 'theme-toggle\\\\|theme-color' index.html; printf '%s\\\\n' '===== SELECTED ROW CSS ====='; sed -n '835,865p' styles.css; printf '%s\\\\n' '===== DARK-SPECIFIC COLOR RULES THAT MAY LEAK INTO LIGHT MODE ====='; sed -n '250,360p' styles.css; sed -n '420,455p' styles.css; sed -n '520,570p' styles.css; sed -n '870,990p' styles.css; sed -n '1160,1200p' styles.css; printf '%s\\\\n' '===== HTML STRUCTURE / STYLESHEET REFERENCES ====='; grep -nE 'stylesheet|app.js|data-theme|theme-toggle|theme-color' index.html; printf '%s\\\\n' '===== DIFF CHECK ====='; git diff --check; printf '%s\\\\n' '===== TESTS ====='; node --test json-core.test.mjs json-explorer.test.mjs developer-toolkit.test.mjs | tail -n 12","workdir":"/Users/huytv/IdeaProjects/1.m365-codex/1.json-formater","yield_time_ms":10000,"max_output_tokens":6500}}
</tool_call>
</webResponse>\`\`\``;

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]?.name).toBe("exec_command");
      expect(result.calls[0]?.arguments?.workdir).toBe("/Users/huytv/IdeaProjects/1.m365-codex/1.json-formater");
      expect(result.calls[0]?.arguments?.cmd).toContain("===== THEME TOGGLE HTML =====");
    }
  });
});

describe("real-world commentary and split-envelope cases", () => {
  test("case 1: gộp 2 khối webResponse khi khối đầu có inline code <tool_call> và khối sau gọi exec_command", () => {
    const raw = [
      "<webResponse>",
      "**Kết quả kiểm thử mục tiêu: PASS.**",
      "",
      "- 56 tests passed.",
      "- 0 tests failed.",
      "- 210 assertions passed.",
      "- Lỗi nhận nhầm `<tool_call>` trong Markdown code fence đã được khắc phục.",
      "",
      "Tiếp theo cần chạy toàn bộ test suite để kiểm tra hồi quy trên các module khác.",
      "</webResponse>",
      "",
      "<webResponse>",
      "<tool_call>",
      JSON.stringify({
        name: "exec_command",
        arguments: {
          cmd: "bun test ./tests",
          workdir: "D:\\HUYTVDEV\\codex-chatgpt-web",
          yield_time_ms: 1000,
          max_output_tokens: 12000,
        },
      }),
      "</tool_call>",
      "</webResponse>",
    ].join("\n");

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.commentary).toContain("Kết quả kiểm thử mục tiêu: PASS.");
      expect(result.commentary).toContain("`<tool_call>`");
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]?.name).toBe("exec_command");
      expect(result.calls[0]?.arguments?.cmd).toBe("bun test ./tests");
    }
  });

  test("case 2: gộp 2 khối webResponse với danh sách phân tích lỗi dài và script PowerShell", () => {
    const cmd = [
      "$patterns = @('Bundled$gemini-image skill & CLI helper','performance CLI điều khiển recording','production setup rejects','setup validates the port','terminal uninstall refuses','authorized launcher uninstall','preserve a symlinked shared Codex config','config compensation preserves the link','FIRST_HANDSHAKE không nhân đôi AGENTS.md','SkillDirectoryScanner quét SKILL.md','Session Store bỏ lặp userInstruction','daily chat limit');",
      "foreach ($p in$patterns) { Write-Output \"`n===== $p =====\"; rg -n -F -- $p tests };",
      "Write-Output \"`n===== GIT STATUS =====\"; git status --short;",
      "Write-Output \"`n===== COOLDOWN FILE =====\";",
      "$p = Join-Path $env:USERPROFILE '.codex-m365-copilot\\profile-cooldowns.json';",
      "if (Test-Path -LiteralPath $p) { Get-Item -Force -LiteralPath $p | Format-List FullName,Length,Attributes,LastWriteTime; Get-Acl -LiteralPath $p | Format-List Owner,AccessToString } else { Write-Output 'Cooldown file does not exist' }",
    ].join(" ");

    const raw = [
      "<webResponse>",
      "**Kết quả kiểm thử lần này: 749 PASS / 13 FAIL.**",
      "",
      "Đây không còn là lỗi parser đơn lẻ. Có ba nhóm vấn đề cần tách riêng:",
      "",
      "1. **Môi trường Windows:** lỗi `EPERM` khi ghi `profile-cooldowns.json`, cùng các test liên quan symlink và quyền truy cập.",
      "2. **Prompt regression:** có test nhận prompt dài 941 ký tự trong khi giới hạn dưới 650; một số test phát hiện AGENTS.md hoặc user instruction bị lặp.",
      "3. **CLI / Launcher:** các test setup, uninstall và Gemini image CLI cần kiểm tra nguyên nhân cụ thể.",
      "",
      "Mình sẽ đối chiếu source test và trạng thái Git trước, chưa sửa hàng loạt để tránh làm sai các phần đang PASS.",
      "</webResponse>",
      "",
      "<webResponse>",
      "<tool_call>",
      JSON.stringify({
        name: "exec_command",
        arguments: {
          cmd,
          yield_time_ms: 1000,
          max_output_tokens: 12000,
        },
      }),
      "</tool_call>",
      "</webResponse>",
    ].join("\n");

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.commentary).toContain("749 PASS / 13 FAIL");
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]?.name).toBe("exec_command");
      expect(result.calls[0]?.arguments?.cmd).toContain("profile-cooldowns.json");
    }
  });

  test("case 3: tách thẻ <commentary> và parse lệnh bun test nhiều file", () => {
    const raw = [
      "<webResponse>",
      "<commentary>Đã khoanh vùng được 13 test lỗi. Có hai nhóm cần ưu tiên: lỗi logic thực sự trong CLI/session prompt và lỗi tương thích Windows (symlink, quyền ghi file). Mình sẽ chạy lại từng nhóm để lấy assertion cụ thể trước khi sửa, tránh sửa test để che lỗi implementation.</commentary>",
      "<tool_call>",
      JSON.stringify({
        name: "exec_command",
        arguments: {
          cmd: "bun test tests/bundled-gemini-image-skill.test.ts tests/cli.test.ts tests/codex-integration.test.ts tests/mcp-tool-catalog-renderer.test.ts tests/skills-bridge.test.ts tests/web-turn-engine-mcp-lookup.test.ts tests/web-turn-engine.test.ts",
          yield_time_ms: 1000,
          max_output_tokens: 18000,
        },
      }),
      "</tool_call>",
      "</webResponse>",
    ].join("\n");

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.commentary).toContain("Đã khoanh vùng được 13 test lỗi");
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]?.name).toBe("exec_command");
    }
  });

  test("case 4: tách thẻ <commentary> và parse lệnh PowerShell có workdir Windows", () => {
    const cmd = [
      "Write-Host '===== GIT DIFF ====='; git diff -- src/adapters/web/protocol/strict-response-parser.ts;",
      "Write-Host \"`n===== PROMPT LENGTH ASSERTIONS =====\"; Get-Content tests/mcp-tool-catalog-renderer.test.ts | Select-Object -Skip 190 -First 75; Get-Content tests/web-turn-engine-mcp-lookup.test.ts | Select-Object -Skip 230 -First 115;",
      "Write-Host \"`n===== PROMPT COMPILER REFERENCES =====\"; rg -n \"PLAN_CONTINUATION|includeUserInstruction|finalPromptLength|userInstruction|TOOL_RESULT_CONTINUATION|class WebPrompt|compile\\(\" src/adapters/web src | Select-Object -First 240;",
      "Write-Host \"`n===== COOLDOWN STORE REFERENCES =====\"; rg -n \"ProfileCooldownStore|profile-cooldowns|handleQuotaFailure|cooldownStore\" src tests | Select-Object -First 160;",
      "Write-Host \"`n===== GIT STATUS =====\"; git status --short",
    ].join(" ");

    const raw = [
      "<webResponse>",
      "<commentary>Đã xác định được nguyên nhân chính: 13 lỗi không phải cùng một vấn đề. Có 9 lỗi liên quan đến Windows chặn tạo tiến trình/symlink hoặc ghi vào thư mục người dùng; 2 lỗi prompt Turn 2+ vượt giới hạn 650 ký tự là dấu hiệu cần kiểm tra logic thực sự; 2 lỗi còn lại cần xác minh thêm. Mình chưa sửa code vội để tránh biến lỗi môi trường thành thay đổi production.</commentary>",
      "<tool_call>",
      JSON.stringify({
        name: "exec_command",
        arguments: {
          cmd,
          workdir: "D:\\HUYTVDEV\\codex-chatgpt-web",
          yield_time_ms: 1000,
          max_output_tokens: 16000,
        },
      }),
      "</tool_call>",
      "</webResponse>",
    ].join("\n");

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.commentary).toContain("Đã xác định được nguyên nhân chính");
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]?.arguments?.workdir).toBe("D:\\HUYTVDEV\\codex-chatgpt-web");
    }
  });

  test("case 5: tách thẻ <commentary> và parse lệnh kiểm tra môi trường + icacls", () => {
    const cmd = [
      "Write-Host '===== WEB PROMPT COMPILER 400-630 ====='; Get-Content src/adapters/web/prompt/compiler.ts | Select-Object -Skip 395 -First 240;",
      "Write-Host \"`n===== SCENARIO BUILDER 220-345 =====\"; Get-Content src/adapters/web/prompt/conversation-scenario-builder.ts | Select-Object -Skip 220 -First 135;",
      "Write-Host \"`n===== SESSION STORE 150-235 =====\"; Get-Content src/adapters/web/execution/web-prompt-session-store.ts | Select-Object -Skip 145 -First 100;",
      "Write-Host \"`n===== WEB TURN ENGINE QUOTA TEST + IMPORTS =====\"; Get-Content tests/web-turn-engine.test.ts | Select-Object -First 45; Get-Content tests/web-turn-engine.test.ts | Select-Object -Skip 1320 -First 100;",
      "Write-Host \"`n===== WEB TURN ENGINE CONSTRUCTOR =====\"; rg -n \"constructor\\(\" src/adapters/web/engine.ts; Get-Content src/adapters/web/engine.ts | Select-Object -Skip 120 -First 150;",
      "Write-Host \"`n===== MCP RENDERER TEST SETUP =====\"; Get-Content tests/mcp-tool-catalog-renderer.test.ts | Select-Object -First 270;",
      "Write-Host \"`n===== WINDOWS ENVIRONMENT CHECK =====\"; Write-Host ('node=' + (Get-Command node -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)); Write-Host ('bun=' + (Get-Command bun -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)); Write-Host ('nodePathExists=' + (Test-Path (Get-Command node -ErrorAction SilentlyContinue).Source)); Write-Host ('bunPathExists=' + (Test-Path (Get-Command bun -ErrorAction SilentlyContinue).Source)); Write-Host ('cooldownDir=' + (Get-Item \"$env:USERPROFILE\\.codex-m365-copilot\" -Force | Format-List FullName,Attributes));",
      "Write-Host '===== COOLDOWN ACL ====='; icacls \"$env:USERPROFILE\\.codex-m365-copilot\";",
      "Write-Host '===== STATUS ====='; git status --short",
    ].join(" ");

    const raw = [
      "<webResponse>",
      "<commentary>Đã khoanh vùng được một lỗi cần sửa thực sự: test quota đang ghi vào file cooldown mặc định trong profile Windows thay vì dùng thư mục tạm, khiến test phụ thuộc dữ liệu và quyền truy cập máy thật. Hai assertion 650 ký tự cũng đang thất bại do prompt continuation dài hơn dự kiến. Các lỗi spawn và symlink trước mắt cần phân loại là giới hạn môi trường Windows, không nên sửa logic production chỉ để che lỗi.</commentary>",
      "<tool_call>",
      JSON.stringify({
        name: "exec_command",
        arguments: {
          cmd,
          workdir: "D:\\HUYTVDEV\\codex-chatgpt-web",
          yield_time_ms: 1000,
          max_output_tokens: 18000,
        },
      }),
      "</tool_call>",
      "</webResponse>",
    ].join("\n");

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.commentary).toContain("Đã khoanh vùng được một lỗi cần sửa thực sự");
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]?.arguments?.cmd).toContain("icacls");
    }
  });

  test("case 6: tách thẻ <commentary> và parse custom_tool_call apply_patch tạo file HTML", () => {
    const raw = [
      "<webResponse>",
      "<commentary>Mình sẽ tạo lần lượt 3 file trong thư mục todo-v1, bắt đầu với giao diện HTML.</commentary>",
      '<custom_tool_call name="apply_patch">',
      "*** Begin Patch",
      "*** Add File: todo-v1/index.html",
      "+<!DOCTYPE html>",
      '+<html lang="vi">',
      "+<head>",
      '+  <meta charset="UTF-8">',
      '+  <meta name="viewport" content="width=device-width, initial-scale=1.0">',
      '+  <meta name="description" content="Ứng dụng quản lý công việc cá nhân đơn giản">',
      "+  <title>Todo V1</title>",
      '+  <link rel="stylesheet" href="style.css">',
      "+</head>",
      "+<body>",
      '+  <main class="todo-app">',
      '+    <header class="app-header">',
      '+      <p class="eyebrow">Kế hoạch hôm nay</p>',
      "+      <h1>Việc cần làm</h1>",
      '+      <p id="current-date" class="current-date"></p>',
      "+    </header>",
      "+",
      '+    <form id="todo-form" class="todo-form">',
      '+      <label class="sr-only" for="todo-input">Nhập công việc mới</label>',
      "+      <input",
      '+        id="todo-input"',
      '+        name="todo"',
      '+        type="text"',
      '+        maxlength="120"',
      '+        placeholder="Bạn cần hoàn thành việc gì?"',
      '+        autocomplete="off"',
      "+        required",
      "+      >",
      '+      <button type="submit">Thêm việc</button>',
      "+    </form>",
      "+",
      '+    <p id="form-message" class="form-message" role="status" aria-live="polite"></p>',
      "+",
      '+    <section class="todo-panel" aria-labelledby="todo-heading">',
      '+      <div class="panel-toolbar">',
      '+        <h2 id="todo-heading">Danh sách công việc</h2>',
      '+        <div class="filters" aria-label="Lọc công việc">',
      '+          <button type="button" class="filter-button active" data-filter="all">Tất cả</button>',
      '+          <button type="button" class="filter-button" data-filter="active">Đang làm</button>',
      '+          <button type="button" class="filter-button" data-filter="completed">Đã xong</button>',
      "+        </div>",
      "+      </div>",
      "+",
      '+      <ul id="todo-list" class="todo-list" aria-live="polite"></ul>',
      "+",
      '+      <div id="empty-state" class="empty-state">',
      '+        <span aria-hidden="true">✓</span>',
      "+        <h3>Danh sách đang trống</h3>",
      "+        <p>Thêm một công việc để bắt đầu ngày mới.</p>",
      "+      </div>",
      "+",
      '+      <footer class="todo-footer">',
      '+        <p><strong id="remaining-count">0</strong> việc chưa hoàn thành</p>',
      '+        <button id="clear-completed" type="button">Xóa việc đã xong</button>',
      "+      </footer>",
      "+    </section>",
      "+  </main>",
      "+",
      '+  <template id="todo-template">',
      '+    <li class="todo-item">',
      '+      <label class="todo-content">',
      '+        <input class="todo-toggle" type="checkbox">',
      '+        <span class="custom-checkbox" aria-hidden="true"></span>',
      '+        <span class="todo-text"></span>',
      "+      </label>",
      '+      <button class="delete-button" type="button" aria-label="Xóa công việc">Xóa</button>',
      "+    </li>",
      "+  </template>",
      "+",
      '+  <script src="script.js"></script>',
      "+</body>",
      "+</html>",
      "*** End Patch",
      "</custom_tool_call>",
      "</webResponse>",
    ].join("\n");

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("tool_calls");
    if (result.kind === "tool_calls") {
      expect(result.commentary).toBe(
          "Mình sẽ tạo lần lượt 3 file trong thư mục todo-v1, bắt đầu với giao diện HTML."
      );
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]?.name).toBe("apply_patch");
      expect(result.calls[0]?.arguments?.input).toContain("*** Add File: todo-v1/index.html");
      expect(result.calls[0]?.arguments?.input).toContain('<script src="script.js"></script>');
    }
  });

  test("từ chối fail-closed MULTIPLE_RESPONSE_ENVELOPES khi 3 khối webResponse bị ngăn bởi fence dính (rp_f2e85c6a)", () => {
    const raw = [
      "````markdown",
      "<webResponse>",
      "Đã kiểm tra `docs/troubleshooting/`: dự án có lịch sử xử lý lỗi khá phong phú.",
      "</webResponse>",
      "``````xml",
      "<webResponse>",
      "<tool_call>",
      '{"name":"exec_command","arguments":{"cmd":"git status --short"}}',
      "</tool_call>",
      "</webResponse>",
      "``````xml",
      "<webResponse>",
      "Mình đang chờ kết quả Git status. Bạn gửi lại thẻ `<tool_result>` nhé.",
      "</webResponse>",
      "````",
    ].join("\n");

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("MULTIPLE_RESPONSE_ENVELOPES");
    }
  });

  test("từ chối MULTIPLE_RESPONSE_ENVELOPES khi có chữ chen giữa hai khối webResponse", () => {
    const raw = [
      "````markdown",
      "<webResponse>",
      "Bước 1 hoàn tất.",
      "</webResponse>",
      "Và bước tiếp theo là:",
      "<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>',
      "</webResponse>",
      "````",
    ].join("\n");

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("MULTIPLE_RESPONSE_ENVELOPES");
    }
  });

  test("ẩn khối <commentary> (đơn dòng và đa dòng) trong final_answer nhưng giữ nguyên ví dụ trong code", () => {
    const raw = [
      "````markdown",
      "<webResponse>",
      "<commentary>Đang tổng hợp kết quả cuối cùng.</commentary>",
      "",
      "<commentary>",
      "Ghi chú nhiều dòng",
      "không được phép rò ra final answer.",
      "</commentary>",
      "",
      "# Kết quả kiểm tra",
      "",
      "Không phát hiện lỗi nào.",
      "",
      "Lưu ý thẻ `<commentary>inline</commentary>` vẫn giữ trong inline code.",
      "",
      "```xml",
      "<commentary>Giữ nguyên trong code block</commentary>",
      "```",
      "</webResponse>",
      "````",
    ].join("\n");

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("final_answer");
    if (result.kind === "final_answer") {
      expect(result.content).not.toContain("Đang tổng hợp kết quả cuối cùng");
      expect(result.content).not.toContain("không được phép rò ra final answer");
      expect(result.content).toContain("# Kết quả kiểm tra");
      expect(result.content).toContain("`<commentary>inline</commentary>`");
      expect(result.content).toContain("<commentary>Giữ nguyên trong code block</commentary>");
    }
  });

  test("final_answer vẫn không rỗng nếu model lỡ bọc toàn bộ câu trả lời trong <commentary>", () => {
    const raw = [
      "````markdown",
      "<webResponse>",
      "<commentary>Đây là câu trả lời duy nhất.</commentary>",
      "</webResponse>",
      "````",
    ].join("\n");

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("final_answer");
    if (result.kind === "final_answer") {
      expect(result.content).toBe("Đây là câu trả lời duy nhất.");
    }
  });

  test("từ chối MULTIPLE_RESPONSE_ENVELOPES khi khối đầu chứa heading/bảng báo cáo từng phần tách đôi với tool call (turn-009)", () => {
    const raw = [
      "```",
      "<webResponse>",
      "## 2. Quy mô và chất lượng cấu trúc",
      "",
      "| Hạng mục | Số lượng |",
      "|---|---:|",
      "| Backend `src/` | 210 files |",
      "</webResponse>",
      "```",
      "",
      "```",
      "<webResponse>",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>',
      "</webResponse>",
      "```",
    ].join("\n");

    const result = parseStrictWebResponse(raw);
    expect(result.kind).toBe("protocol_error");
    if (result.kind === "protocol_error") {
      expect(result.code).toBe("MULTIPLE_RESPONSE_ENVELOPES");
    }
  });

  test("từ chối MIXED_TOOL_AND_TEXT_CONTENT khi commentary trước tool call là báo cáo heading/bảng hoặc vượt 800 ký tự", () => {
    const withHeading = [
      "````markdown",
      "<webResponse>",
      "## 1. Kết quả kiểm tra",
      "Đã đọc xong cấu trúc.",
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>',
      "</webResponse>",
      "````",
    ].join("\n");
    const headingRes = parseStrictWebResponse(withHeading);
    expect(headingRes.kind).toBe("protocol_error");
    if (headingRes.kind === "protocol_error") {
      expect(headingRes.code).toBe("MIXED_TOOL_AND_TEXT_CONTENT");
    }

    const tooLong = [
      "````markdown",
      "<webResponse>",
      "A".repeat(850),
      '<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>',
      "</webResponse>",
      "````",
    ].join("\n");
    const longRes = parseStrictWebResponse(tooLong);
    expect(longRes.kind).toBe("protocol_error");
    if (longRes.kind === "protocol_error") {
      expect(longRes.code).toBe("MIXED_TOOL_AND_TEXT_CONTENT");
    }
  });

  test("chấp nhận <webResponse> bọc trong fence với nhãn ngôn ngữ bất kỳ như ```xml hoặc ````plaintext (rp_af11c181)", () => {
    const xmlWrapped = [
      "```xml",
      "<webResponse>",
      "OK",
      "</webResponse>",
      "```",
    ].join("\n");
    const xmlResult = parseStrictWebResponse(xmlWrapped);
    expect(xmlResult.kind).toBe("final_answer");
    if (xmlResult.kind === "final_answer") {
      expect(xmlResult.content).toBe("OK");
    }

    for (const tag of ["XML", "plaintext", "c++", "md"]) {
      const toolWrapped = [
        `\`\`\`\`${tag}`,
        "<webResponse>",
        '<tool_call>{"name":"exec_command","arguments":{"cmd":"git status"}}</tool_call>',
        "</webResponse>",
        "````",
      ].join("\n");
      const toolResult = parseStrictWebResponse(toolWrapped);
      expect(toolResult.kind).toBe("tool_calls");
      if (toolResult.kind === "tool_calls") {
        expect(toolResult.calls.length).toBe(1);
        expect(toolResult.calls[0].name).toBe("exec_command");
      }
    }

    const extraProseOnFenceLine = [
      "```xml lời dẫn không hợp lệ",
      "<webResponse>",
      "OK",
      "</webResponse>",
      "```",
    ].join("\n");
    const rejected = parseStrictWebResponse(extraProseOnFenceLine);
    expect(rejected.kind).toBe("protocol_error");
    if (rejected.kind === "protocol_error") {
      expect(rejected.code).toBe("MISSING_RESPONSE_ENVELOPE");
    }
  });
});
