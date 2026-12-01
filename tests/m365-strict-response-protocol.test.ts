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
