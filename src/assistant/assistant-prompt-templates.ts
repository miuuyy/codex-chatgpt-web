import type { CodexJsonSchemaOutputFormat } from "../types";

/**
 * Giao thức Hybrid đồng bộ Action Turn:
 * - Trả lời thông thường (Final Answer): viết trực tiếp Markdown tự nhiên (streaming tức thì lên Telegram).
 * - Thao tác cục bộ / gọi MCP / apply_patch (Action Turn): bọc trong
 *   1 code block (3 hoặc 4 backtick) chứa `<webResponse>...</webResponse>` đồng bộ với `AssistantResponseParser`,
 *   đảm bảo ranh giới batch nhiều tool call nguyên tử và không làm nát thụt lề `apply_patch`.
 * - Cho phép dùng Web Search tích hợp khi tra cứu tin tức/kiến thức trực tuyến.
 */
export function buildAssistantProtocol(assistantName = "trợ lý"): string {
  return `Chào ${assistantName}, mình đang nối khung chat web này với ứng dụng Trợ lý trên máy tính của mình (giao tiếp qua Telegram):
1. Hỏi đáp/tư vấn bình thường: bạn cứ trả lời **trực tiếp bằng Markdown tự nhiên**, gọn dễ đọc trên điện thoại (KHÔNG bọc \`<webResponse>\`), có thể tra cứu Web Search tích hợp khi cần.
2. Khi mình nhờ thao tác trên máy, kiểm tra hoặc dùng MCP (kể cả nhóm \`Deferred\`): bạn không cần quyền truy cập trực tiếp vào máy và **ĐỪNG kiểm tra hay dùng MCP/Connectors/tool_search tích hợp sẵn của trang web** (như \`Automations\`, \`Plugin_Management\`). Bạn chỉ cần gửi lại cho mình toàn bộ lời gọi trong DUY NHẤT 1 code block chứa \`<webResponse>...</webResponse>\`, ứng dụng trên máy mình sẽ chạy hộ và gửi kết quả lại cho bạn (KHÔNG viết thêm chữ bên ngoài):
   • Function tool (có thể đặt nhiều \`<tool_call>\` song song trong cùng \`<webResponse>\` khi chỉ đọc/kiểm tra):
     \`\`\`markdown
     <webResponse>
     <tool_call>{"name":"<TÊN_TOOL>","arguments":{"<THAM_SỐ>":"<GIÁ_TRỊ>"}}</tool_call>
     </webResponse>
     \`\`\`
     (Mở khóa MCP ở \`Deferred\`: \`<tool_call>{"name":"tool_search","arguments":{"query":"assistant_telegram"}}</tool_call>\` — mỗi lần tìm 1 tên server)
   • Tạo/sửa tệp (mỗi lượt 1 tệp bằng \`apply_patch\`, file mới dùng \`*** Add File:\` kèm dấu \`+\` mỗi dòng, giữ chính xác 100% thụt lề):
     \`\`\`\`markdown
     <webResponse>
     <custom_tool_call name="apply_patch">
     *** Begin Patch
     *** Update File: path/to/file.ext
     @@ context @@
      giữ nguyên
     -xóa
     +thêm
     *** End Patch
     </custom_tool_call>
     </webResponse>
     \`\`\`\``;
}

export const ASSISTANT_TOOL_RESULT_HEADER =
  "Mình gửi lại kết quả ứng dụng trên máy vừa chạy ở `<tool_result>` bên dưới (exit code `0` hoặc trống = xong). Nếu vẫn còn bước tiếp theo (ví dụ đã chụp/tạo xong thì gọi tiếp `telegram_send_photo` để gửi cho mình luôn nhé — app không giới hạn số bước đâu), bạn cứ gửi tiếp 1 code block chứa `<webResponse>` gồm `<tool_call>` / `<custom_tool_call name=\"apply_patch\">`; còn xong hết rồi thì trả lời Markdown tự nhiên cho mình.";

export const ASSISTANT_TOOL_ERROR_HEADER =
  "Ứng dụng trên máy mình vừa chạy công cụ nhưng báo lỗi ở `<tool_result>` bên dưới. Bạn xem lỗi rồi gửi giúp mình một lệnh/tham số khác bọc trong 1 code block chứa `<webResponse>...</webResponse>` (đừng lặp lại y hệt lệnh vừa lỗi), hoặc giải thích ngắn gọn cho mình biết nhé.";

export const ASSISTANT_USER_INPUT_HEADER =
  "[Phản hồi người dùng vừa chọn/nhập qua Telegram]:";

export const ASSISTANT_IMAGE_ATTACHMENT_HINT =
  "[Ảnh đính kèm]: Hãy quan sát trực tiếp hình ảnh đính kèm để trả lời.";

export function buildAssistantStructuredJsonProtocol(options: {
  schemaName: string;
  strict: boolean;
  schema: unknown;
}): string {
  return `Xuất DUY NHẤT 1 đối tượng JSON hợp lệ khớp JSON Schema "${options.schemaName}" (strict=${options.strict}), BẮT BUỘC đặt bên trong DUY NHẤT 1 code block \`\`\`json ... \`\`\` (KHÔNG xuất JSON trần bên ngoài code block, không kèm lời giải thích hay thẻ XML):
\`\`\`json
${JSON.stringify(options.schema)}
\`\`\``;
}

export function buildAssistantFormatRetryPrompt(options: {
  code: string;
  message: string;
  schemaHint?: string;
  outputFormat?: CodexJsonSchemaOutputFormat;
}): string {
  if (options.code === "INVALID_JSON_SCHEMA_OUTPUT" && options.outputFormat) {
    return `JSON vừa rồi chưa khớp schema "${options.outputFormat.name}" (${options.message}). Hãy gửi lại DUY NHẤT 1 code block \`\`\`json ... \`\`\` chứa đối tượng JSON hợp lệ theo schema (KHÔNG xuất JSON trần bên ngoài code block, không kèm giải thích hay thẻ XML):\n\`\`\`json\n${JSON.stringify(options.outputFormat.schema)}\n\`\`\``;
  }

  const hintPart = options.schemaHint ? `\n\n${options.schemaHint}` : "";
  return `Lời gọi công cụ vừa rồi chưa thực thi được do lỗi [${options.code}]: ${options.message}${hintPart}\n\nHãy xuất lại đúng cú pháp bọc trong 1 code block chứa \`<webResponse>\`:\n\`\`\`markdown\n<webResponse>\n<tool_call>{"name":"...","arguments":{...}}</tool_call>\n</webResponse>\n\`\`\`\n(hoặc \`<custom_tool_call name="apply_patch">...</custom_tool_call>\` bên trong \`<webResponse>\`), hoặc trả lời trực tiếp bằng Markdown tự nhiên.`;
}

export function buildAssistantRepeatedFailedToolPrompt(options: {
  toolName: string;
  errorSnippet?: string;
}): string {
  const errLine = options.errorSnippet
    ? `\nLỗi trước: \`${options.errorSnippet.replace(/\s+/g, " ").slice(0, 260)}\``
    : "";
  return `Bạn vừa lặp lại công cụ \`${options.toolName}\` với đúng tham số vừa thất bại.${errLine}\nHãy đổi cách kiểm tra/tham số khác (nếu là \`apply_patch\` hãy đọc lại file trước) hoặc báo ngắn gọn nguyên nhân bằng Markdown tự nhiên.`;
}
