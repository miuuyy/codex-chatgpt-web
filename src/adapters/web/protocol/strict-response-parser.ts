import { SafeCommandGuard } from "../tools/safe-command-guard";

export type WebProtocolErrorCode =
  | "MISSING_TRANSPORT_FENCE"
  | "MISSING_RESPONSE_ENVELOPE"
  | "MULTIPLE_RESPONSE_ENVELOPES"
  | "EMPTY_RESPONSE"
  | "FORBIDDEN_THOUGHT_BLOCK"
  | "MIXED_TOOL_AND_TEXT_CONTENT"
  | "INCOMPLETE_TOOL_CALL"
  | "INVALID_TOOL_JSON"
  | "INVALID_TOOL_SHAPE"
  | "INVALID_TOOL_CALL"
  | "INCOMPLETE_PATCH_CALL"
  | "INVALID_PATCH_ENVELOPE"
  | "INVALID_PATCH_GRAMMAR"
  | "INVALID_JSON_SCHEMA_OUTPUT"
  | "DISALLOWED_COMMAND"
  | "UNKNOWN_TOOL"
  | "UNEXPECTED_PROPOSED_PLAN";

export interface StrictWebToolCall {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type StrictWebResponseResult =
  | {
    kind: "final_answer";
    content: string;
    rawResponse: string;
  }
  | {
    kind: "tool_calls";
    calls: StrictWebToolCall[];
    /** Ghi chú tiến độ (preamble) model viết trước tool frame đầu tiên; chỉ hiển thị, không thực thi. */
    commentary?: string;
    rawResponse: string;
  }
  | {
    kind: "protocol_error";
    code: WebProtocolErrorCode;
    message: string;
    rawResponse: string;
  };

const ROOT_OPEN = "<webResponse>";
const ROOT_CLOSE = "</webResponse>";
const TOOL_OPEN = "<tool_call>";
const TOOL_CLOSE = "</tool_call>";
const PATCH_OPEN = '<custom_tool_call name="apply_patch">';
const PATCH_CLOSE = "</custom_tool_call>";

function isApplyPatchToolName(name: string): boolean {
  const shortName = name.startsWith("functions.") ? name.slice("functions.".length) : name;
  return shortName === "apply_patch" || shortName === "applypatch";
}

function hasCompletePatchEnvelope(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const lines = value.trim().split(/\r?\n/);
  if (lines[0] !== "*** Begin Patch" || lines[lines.length - 1] !== "*** End Patch") {
    return false;
  }
  return !lines.slice(1, -1).some(line => line === "*** Begin Patch" || line === "*** End Patch");
}

interface PatchGrammarError {
  line: number;
  message: string;
}

/**
 * Kiểm tra grammar tối thiểu của patch trước khi forward sang IDE.
 *
 * Đặc biệt với `*** Add File`, mọi dòng nội dung bắt buộc phải bắt đầu
 * bằng `+`. Nếu không kiểm tra tại đây, một response có protocol envelope
 * hoàn toàn hợp lệ vẫn bị apply_patch từ chối bằng lỗi `invalid hunk`,
 * dễ bị hiểu nhầm thành lỗi response format.
 */
function validatePatchGrammar(patch: string): PatchGrammarError | null {
  const lines = patch.trim().split(/\r?\n/);
  let mode: "add" | "update" | "delete" | null = null;

  for (let index = 1; index < lines.length - 1; index += 1) {
    const line = lines[index];

    if (line.startsWith("*** Add File: ")) {
      mode = "add";
      continue;
    }
    if (line.startsWith("*** Update File: ")) {
      mode = "update";
      continue;
    }
    if (line.startsWith("*** Delete File: ")) {
      mode = "delete";
      continue;
    }

    if (line.startsWith("*** ")) {
      return {
        line: index + 1,
        message: `Patch chứa directive không hợp lệ tại dòng ${index + 1}: ${line}`,
      };
    }

    if (mode === "add" && !line.startsWith("+")) {
      return {
        line: index + 1,
        message:
          `Dòng ${index + 1} trong phần Add File phải bắt đầu bằng dấu +. ` +
          `Nội dung nhận được: ${JSON.stringify(line)}`,
      };
    }

    if (mode === "delete" && line.trim()) {
      return {
        line: index + 1,
        message:
          `Delete File không được chứa nội dung patch tại dòng ${index + 1}.`,
      };
    }
  }

  return null;
}

function protocolError(
  rawResponse: string,
  code: WebProtocolErrorCode,
  message: string
): StrictWebResponseResult {
  return { kind: "protocol_error", code, message, rawResponse };
}

/**
 * Bóc duy nhất transport wrapper 4-backtick khi DOM scraper chưa bóc wrapper này.
 * Đồng thời tự động dọn sạch các dấu backtick đóng/mở (ví dụ: ``` hoặc ````) còn sót lại
 * ở hai đầu do quá trình copy từ code block trên giao diện web.
 */
function unwrapTransportFence(rawResponse: string): string {
  let trimmed = rawResponse.trim();

  // 1. Trường hợp chuẩn: bọc trọn vẹn trong cặp 4-backtick markdown
  const match = trimmed.match(/^````markdown[ \t]*\r?\n([\s\S]*)\r?\n````$/);
  if (match) {
    return match[1].trim();
  }

  // 2. Tự động làm sạch trailing backticks còn sót lại ở cuối sau </webResponse>
  // Thường xảy ra khi copy từ giao diện web / code block bị dính các dấu backtick đóng (ví dụ: </webResponse>```)
  const trailingFenceMatch = trimmed.match(/^([\s\S]*<\/webResponse>)[ \t\r\n]*`{1,4}[ \t\r\n]*$/);
  if (trailingFenceMatch) {
    trimmed = trailingFenceMatch[1].trim();
  }

  // 3. Tự động làm sạch leading backticks (kèm nhãn ngôn ngữ bất kỳ như xml, markdown, plaintext...)
  // còn sót lại ở đầu trước <webResponse>; yêu cầu xuống dòng sau nhãn ngôn ngữ để không ăn nhầm lời dẫn.
  const leadingFenceMatch = trimmed.match(/^`{1,4}(?:[\w+-]*[ \t]*\r?\n|[ \t]+)(<webResponse>[\s\S]*)$/);
  if (leadingFenceMatch) {
    trimmed = leadingFenceMatch[1].trim();
  }

  return trimmed;
}

/**
 * Kiểm tra transport wrapper bắt buộc trước khi bóc nội dung.
 *
 * Strict Actions, Tolerant Answers chỉ cho phép final answer bỏ
 * webResponse envelope. Quy tắc này không cho phép bỏ khối
 * 4-backtick markdown bao quanh toàn bộ phản hồi.
 */
function hasCompleteTransportFence(rawResponse: string): boolean {
  return /^````markdown[ \t]*\r?\n[\s\S]*\r?\n````$/.test(rawResponse.trim());
}

/**
 * Loại bỏ các khối code block (cả fenced code ```...``` / ````...```` và inline code `...`)
 * khỏi Markdown text để phân tách giữa cú pháp thực thi (executable action) và dữ liệu tài liệu
 * được trích dẫn (quoted documentation/tutorial).
 */
export function stripMarkdownCode(text: string): string {
  // 1. Loại bỏ fenced code blocks
  let clean = text.replace(/`{3,}[\s\S]*?`{3,}/g, "");
  // 2. Loại bỏ inline code
  clean = clean.replace(/`[^`\r\n]*`/g, "");
  return clean;
}

const STANDALONE_PROPOSED_PLAN_TAG_REGEX = /<\/?\s*proposed[\\_]*plan\s*>/gi;

function mapNonCodeInLine(
  line: string,
  options: { dropCode: boolean; mapPlain: (plain: string) => string },
): string {
  let out = "";
  let cursor = 0;

  while (cursor < line.length) {
    const tickStart = line.indexOf("`", cursor);
    if (tickStart < 0) {
      out += options.mapPlain(line.slice(cursor));
      break;
    }

    out += options.mapPlain(line.slice(cursor, tickStart));

    let fenceLen = 1;
    while (tickStart + fenceLen < line.length && line[tickStart + fenceLen] === "`") {
      fenceLen += 1;
    }
    const closingFence = "`".repeat(fenceLen);
    let searchFrom = tickStart + fenceLen;
    let closeStart = -1;
    while (searchFrom < line.length) {
      const candidate = line.indexOf(closingFence, searchFrom);
      if (candidate < 0) break;
      const before = candidate > 0 ? line[candidate - 1] : "";
      const after = candidate + fenceLen < line.length ? line[candidate + fenceLen] : "";
      if (before !== "`" && after !== "`") {
        closeStart = candidate;
        break;
      }
      searchFrom = candidate + 1;
    }

    if (closeStart < 0) {
      out += options.mapPlain(line.slice(tickStart));
      break;
    }

    if (!options.dropCode) {
      out += line.slice(tickStart, closeStart + fenceLen);
    }
    cursor = closeStart + fenceLen;
  }

  return out;
}

function transformOutsideMarkdownCode(
  content: string,
  options: { dropCode: boolean; dropEmptyTransformedLines: boolean; mapPlain: (plain: string) => string },
): string {
  const lines = content.split(/\r?\n/);
  const resultLines: string[] = [];
  let activeFence: { char: "`" | "~"; length: number } | null = null;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!activeFence) {
      if (fenceMatch) {
        const marker = fenceMatch[1];
        const char = marker[0] as "`" | "~";
        const info = fenceMatch[2] || "";
        if (char !== "`" || !info.includes("`")) {
          activeFence = { char, length: marker.length };
          if (!options.dropCode) resultLines.push(line);
          continue;
        }
      }
    } else {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === activeFence.char && closeMatch[1].length >= activeFence.length) {
        activeFence = null;
      }
      if (!options.dropCode) resultLines.push(line);
      continue;
    }

    const transformed = mapNonCodeInLine(line, options);
    if (options.dropEmptyTransformedLines && transformed !== line && transformed.trim().length === 0) {
      continue;
    }
    resultLines.push(transformed);
  }

  return resultLines.join("\n");
}

/**
 * Kiểm tra xem phản hồi có chứa thẻ `<proposed_plan>` / `</proposed_plan>`
 * nằm ngoài Markdown code block hoặc inline code hay không.
 */
export function hasStandaloneProposedPlanTag(content: string): boolean {
  if (!content) return false;
  const plainOnly = transformOutsideMarkdownCode(content, {
    dropCode: true,
    dropEmptyTransformedLines: false,
    mapPlain: plain => plain,
  });
  return /<\/?\s*proposed[\\_]*plan\s*>/i.test(plainOnly);
}

/**
 * Gỡ bỏ các thẻ `<proposed_plan>` / `</proposed_plan>` nằm ngoài code fence và inline code
 * khi hệ thống đang ở Default Mode để không làm lộ control tag thô ra UI Codex.
 */
export function stripStandaloneProposedPlanTags(content: string): string {
  if (!content) return "";
  const stripped = transformOutsideMarkdownCode(content, {
    dropCode: false,
    dropEmptyTransformedLines: true,
    mapPlain: plain => plain.replace(STANDALONE_PROPOSED_PLAN_TAG_REGEX, ""),
  });
  return stripped.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Kiểm tra xem một chuỗi text có chứa hành động công cụ có thể thực thi (executable tool action)
 * hay không. Các thẻ XML hoặc marker chỉ là đề cập thuật ngữ trong văn bản tự nhiên
 * (ví dụ: <tool_call> hoặc <custom_tool_call>, không có JSON payload hoặc patch directives đi kèm)
 * hoặc nằm trong Markdown code block thì không được coi là executable tool action.
 */
function hasExecutableToolAction(content: string): boolean {
  const clean = stripMarkdownCode(content);

  // 1. Function tool call:
  // - Bắt đầu bằng <tool_call> theo sau bởi JSON object '{'
  // - Hoặc có cặp thẻ <tool_call>...{...}...</tool_call>
  const hasFunctionCall =
    /<tool_call\b\s*\{/i.test(clean) ||
    /<tool_call\b[\s\S]*?\{[\s\S]*?\}[\s\S]*?<\/\s*tool_call\s*>/i.test(clean);

  // 2. Custom tool call apply_patch:
  // - Có <custom_tool_call name="apply_patch"> theo sau bởi *** Begin Patch
  // - Hoặc chứa cặp thẻ <custom_tool_call>...</custom_tool_call>
  // - Hoặc chứa directive apply_patch *** Begin Patch ... *** End Patch
  const hasPatchCall =
    /<custom_tool_call\b[\s\S]*?\*{3}\s*Begin Patch/i.test(clean) ||
    /<custom_tool_call\b[\s\S]*?<\/\s*custom_tool_call\s*>/i.test(clean) ||
    /\*{3}\s*Begin Patch[\s\S]*?\*{3}\s*End Patch/i.test(clean);

  return hasFunctionCall || hasPatchCall;
}

type ReservedControlMarker =
  | "FUNCTION_ACTION_OPEN"
  | "FUNCTION_ACTION_CLOSE"
  | "CUSTOM_ACTION_OPEN"
  | "CUSTOM_ACTION_CLOSE"
  | "INTERNAL_REASONING_OPEN"
  | "INTERNAL_REASONING_CLOSE"
  | "PATCH_BEGIN"
  | "PATCH_END"
  | "ROOT_OPEN"
  | "ROOT_CLOSE";

function detectReservedControlMarkers(content: string): ReservedControlMarker[] {
  const markerPatterns: ReadonlyArray<readonly [ReservedControlMarker, RegExp]> = [
    ["FUNCTION_ACTION_OPEN", new RegExp("<" + "tool_call\\b", "i")],
    ["FUNCTION_ACTION_CLOSE", new RegExp("<" + "\\/tool_call\\s*>", "i")],
    ["CUSTOM_ACTION_OPEN", new RegExp("<" + "custom_tool_call\\b", "i")],
    ["CUSTOM_ACTION_CLOSE", new RegExp("<" + "\\/custom_tool_call\\s*>", "i")],
    ["INTERNAL_REASONING_OPEN", new RegExp("<" + "(?:thought|thinking)\\b", "i")],
    ["INTERNAL_REASONING_CLOSE", new RegExp("<" + "\\/(?:thought|thinking)\\s*>", "i")],
    ["PATCH_BEGIN", /\*{3}\s*Begin Patch/i],
    ["PATCH_END", /\*{3}\s*End Patch/i],
    ["ROOT_OPEN", new RegExp("<" + "webResponse\\s*>", "i")],
    ["ROOT_CLOSE", new RegExp("<" + "\\/webResponse\\s*>", "i")],
  ];

  return markerPatterns
    .filter(([, pattern]) => pattern.test(content))
    .map(([type]) => type);
}

const MARKER_SYNTAX_LABELS: Record<ReservedControlMarker, string> = {
  FUNCTION_ACTION_OPEN: "<tool_call>",
  FUNCTION_ACTION_CLOSE: "</tool_call>",
  CUSTOM_ACTION_OPEN: '<custom_tool_call name="apply_patch">',
  CUSTOM_ACTION_CLOSE: "</custom_tool_call>",
  INTERNAL_REASONING_OPEN: "<thought>",
  INTERNAL_REASONING_CLOSE: "</thought>",
  PATCH_BEGIN: "*** Begin Patch",
  PATCH_END: "*** End Patch",
  ROOT_OPEN: "<webResponse>",
  ROOT_CLOSE: "</webResponse>",
};

interface MissingEnvelopeDiagnosticContext {
  framed: string;
  hasOpeningEnvelope: boolean;
  hasClosingEnvelope: boolean;
}

function buildMissingEnvelopeMessage(
  markers: readonly ReservedControlMarker[],
  context?: MissingEnvelopeDiagnosticContext
): string {
  const readableMarkers = markers.map(m => MARKER_SYNTAX_LABELS[m] ?? m);
  const markerListStr = readableMarkers.join(", ");

  const lines: string[] = [
    "Phản hồi không có root response envelope hợp lệ nhưng chứa reserved control marker.",
    `Các cú pháp điều khiển được phát hiện trong phản hồi: ${markerListStr}.`,
  ];

  // Chẩn đoán định vị chính xác vị trí sai nếu có ngữ cảnh
  if (context) {
    const hasRootOpen = context.framed.includes(ROOT_OPEN);
    const hasRootClose = context.framed.includes(ROOT_CLOSE);

    if (hasRootOpen && !hasRootClose) {
      lines.push(
        "Chẩn đoán lỗi: Bạn đã mở thẻ <webResponse> nhưng THIẾU thẻ đóng </webResponse> ở cuối phản hồi. Thẻ </webResponse> là bắt buộc để khép lại envelope."
      );
    } else if (!hasRootOpen && hasRootClose) {
      lines.push(
        "Chẩn đoán lỗi: Bạn có thẻ đóng </webResponse> nhưng THIẾU thẻ mở <webResponse> ở đầu phản hồi."
      );
    } else if (hasRootOpen && hasRootClose && (!context.hasOpeningEnvelope || !context.hasClosingEnvelope)) {
      lines.push(
        "Chẩn đoán lỗi: Phát hiện văn bản/lời dẫn nằm BÊN NGOÀI cặp thẻ <webResponse>...</webResponse>. Thẻ <webResponse> phải là nội dung đầu tiên ngay sau 4 dấu backtick và </webResponse> phải là nội dung cuối cùng trước khi đóng 4 dấu backtick; TUYỆT ĐỐI không chèn câu chào hoặc lời dẫn bên ngoài envelope."
      );
    } else if (!hasRootOpen && !hasRootClose) {
      lines.push(
        "Chẩn đoán lỗi: Bạn đang xuất cú pháp điều khiển/gọi công cụ nhưng CHƯA BỌC trong cặp thẻ <webResponse>...</webResponse>. Toàn bộ nội dung công cụ bắt buộc phải nằm bên trong đúng một root response envelope."
      );
    }
  }

  const hasPatchMarker = markers.some(
    m => m === "CUSTOM_ACTION_OPEN" || m === "CUSTOM_ACTION_CLOSE" || m === "PATCH_BEGIN" || m === "PATCH_END"
  );
  const hasFunctionMarker = markers.some(
    m => m === "FUNCTION_ACTION_OPEN" || m === "FUNCTION_ACTION_CLOSE"
  );

  lines.push(
    "Nếu phản hồi nhằm thực thi action: phát lại toàn bộ action trong đúng một root response envelope hoàn chỉnh; không chèn final answer vào envelope; ghi chú tiến độ (nếu có) chỉ đặt trong 1 thẻ <commentary> ở đầu envelope.",
    "Nếu phản hồi chỉ là final answer: giữ nguyên ý nghĩa, loại bỏ các reserved control marker trên hoặc diễn đạt chúng bằng ngôn ngữ tự nhiên; không chép nguyên cú pháp điều khiển.",
    "Chỉ phát lại phản hồi vừa bị từ chối, không tiếp tục sang bước mới."
  );

  if (hasPatchMarker) {
    lines.push(
      "",
      "Mẫu chuẩn bắt buộc khi gọi apply_patch:",
      "````markdown",
      "<webResponse>",
      '<custom_tool_call name="apply_patch">',
      "*** Begin Patch",
      "*** Update File: path/to/file.ext (hoặc *** Add File: path/to/file.ext)",
      "...",
      "*** End Patch",
      "</custom_tool_call>",
      "</webResponse>",
      "````"
    );
  } else if (hasFunctionMarker) {
    lines.push(
      "",
      "Mẫu chuẩn bắt buộc khi gọi function tool:",
      "````markdown",
      "<webResponse>",
      "<tool_call>",
      '{"name": "tên_công_cụ", "arguments": {"tham_số": "giá_trị"}}',
      "</tool_call>",
      "</webResponse>",
      "````"
    );
  }

  return lines.join("\n");
}

function parseFunctionToolCall(
  payload: string,
  rawResponse: string
): StrictWebToolCall | StrictWebResponseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.trim());
  } catch {
    return protocolError(
      rawResponse,
      "INVALID_TOOL_JSON",
      "Nội dung <tool_call> phải là JSON hoàn chỉnh và hợp lệ; parser không tự sửa JSON bị cắt hoặc sai escape."
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return protocolError(rawResponse, "INVALID_TOOL_SHAPE", "Payload <tool_call> phải là một JSON object.");
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.name !== "string" || !record.name.trim()) {
    return protocolError(rawResponse, "INVALID_TOOL_SHAPE", "Payload <tool_call> thiếu trường name hợp lệ.");
  }
  if (!record.arguments || typeof record.arguments !== "object" || Array.isArray(record.arguments)) {
    return protocolError(rawResponse, "INVALID_TOOL_SHAPE", "Payload <tool_call> thiếu arguments JSON object hợp lệ.");
  }

  const args = record.arguments as Record<string, unknown>;
  if (isApplyPatchToolName(record.name)) {
    const patch = args.input;
    if (!hasCompletePatchEnvelope(patch)) {
      return protocolError(
        rawResponse,
        "INVALID_PATCH_ENVELOPE",
        "apply_patch trong <tool_call> cũng phải chứa input hoàn chỉnh từ *** Begin Patch đến *** End Patch."
      );
    }
  }

  const shortName = record.name.startsWith("functions.") ? record.name.slice("functions.".length) : record.name;
  if (shortName === "exec_command" || shortName === "run_command") {
    const cmd = String(args.cmd || args.command || "");
    const guardResult = SafeCommandGuard.validateShellCommand(cmd);
    if (!guardResult.allowed) {
      return protocolError(
        rawResponse,
        "DISALLOWED_COMMAND",
        `Lệnh shell trong <tool_call> bị từ chối do vi phạm quy tắc an toàn [${guardResult.rule}]: ${guardResult.message} ${guardResult.guidance}`
      );
    }
  }

  return {
    ...(typeof record.id === "string" && record.id ? { id: record.id } : {}),
    name: record.name,
    arguments: args,
  };
}

function parsePatchToolCall(
  payload: string,
  rawResponse: string
): StrictWebToolCall | StrictWebResponseResult {
  const patch = payload.trim();
  if (!hasCompletePatchEnvelope(patch)) {
    return protocolError(
      rawResponse,
      "INVALID_PATCH_ENVELOPE",
      "apply_patch phải chứa nguyên vẹn *** Begin Patch ... *** End Patch; parser không tự đóng patch bị cắt."
    );
  }

  const grammarError = validatePatchGrammar(patch);
  if (grammarError) {
    return protocolError(
      rawResponse,
      "INVALID_PATCH_GRAMMAR",
      `Response protocol hợp lệ nhưng nội dung apply_patch sai grammar. ${grammarError.message}`
    );
  }

  return { name: "apply_patch", arguments: { input: patch } };
}

/** Khoảng trống hợp lệ giữa các envelope bị tách: chỉ whitespace và dòng fence markdown (``` / ````markdown). */
const SPLIT_ENVELOPE_GAP_REGEX = /^(?:\s*`{3,}[\w-]*)*\s*$/;
const SPLIT_ENVELOPE_BLOCK_REGEX = /<webResponse>([\s\S]*?)<\/webResponse>/g;
const SIBLING_ENVELOPE_REGEX =
  /<\/webResponse>(?:\s*(?:`{3,}|~{3,})[\w-]*)*\s*<webResponse>/;
const COMMENTARY_TAG_REGEX = /<\/?commentary\s*>/gi;
const COMMENTARY_OPEN_REGEX = /<commentary\s*>/i;
const COMMENTARY_CLOSE_REGEX = /<\/commentary\s*>/i;

/**
 * Tìm tool frame đầu tiên nằm ngoài Markdown fenced code block.
 * Các ví dụ XML trong ```xml ... ``` chỉ là nội dung tài liệu.
 */
function findFirstLineStartToolFrameOutsideMarkdownCode(content: string): number {
  const lines = content.split(/\r?\n/);
  let activeFence: { char: "`" | "~"; length: number } | null = null;
  let lineOffset = 0;

  for (const line of lines) {
    if (activeFence) {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFence.char &&
        closeMatch[1].length >= activeFence.length
      ) {
        activeFence = null;
      }
    } else {
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);

      if (fenceMatch) {
        const marker = fenceMatch[1];
        const info = fenceMatch[2] || "";

        if (marker[0] !== "`" || !info.includes("`")) {
          activeFence = {
            char: marker[0] as "`" | "~",
            length: marker.length,
          };
        }
      } else {
        const frameMatch =
          /^[ \t]*(?=<tool_call>|<custom_tool_call name="apply_patch">)/.exec(line);

        if (frameMatch) {
          return lineOffset + frameMatch[0].length;
        }
      }
    }

    lineOffset += line.length;
    if (lineOffset < content.length) {
      lineOffset += content.startsWith("\r\n", lineOffset) ? 2 : 1;
    }
  }

  return -1;
}

const MAX_SALVAGE_COMMENTARY_LENGTH = 800;
const COMMENTARY_HEADING_REGEX = /^\s*#{1,6}\s+\S/m;
const COMMENTARY_TABLE_REGEX = /^\s*\|.+\|\s*\r?\n\s*\|[\s:|-]+\|/m;

function isReportLikeCommentary(text: string): boolean {
  const unwrapped = unwrapCommentary(text);
  if (!unwrapped) return false;
  if (unwrapped.length > MAX_SALVAGE_COMMENTARY_LENGTH) return true;
  const plain = stripMarkdownCode(unwrapped);
  return (
    COMMENTARY_HEADING_REGEX.test(plain) ||
    COMMENTARY_TABLE_REGEX.test(plain)
  );
}

/**
 * Gỡ bỏ commentary thừa nếu không hợp lệ
 * (trích từ real-world): giữ cơ chế cứu hộ thụ động cho lời dẫn ngắn (<= 600 ký tự, không heading/bảng)
 * và từ chối báo cáo từng phần lẫn với tool call.
 */
/**
 * Gộp trường hợp model tách phản hồi thành nhiều khối `<webResponse>` liên tiếp
 * (thường: khối đầu là commentary chữ thuần ngắn gọn, khối cuối là tool call).
 *
 * Chỉ gộp khi:
 * - Giữa/quanh các khối chỉ có whitespace hoặc dòng fence markdown.
 * - Mọi khối trừ khối cuối không chứa control marker ngoài code span và không phải báo cáo từng phần (heading/bảng/quá dài).
 * Trả về `null` để giữ nguyên hành vi strict cũ khi không thỏa điều kiện.
 */
function mergeSplitResponseEnvelopes(rawResponse: string): string | null {
  const blocks = [...rawResponse.matchAll(SPLIT_ENVELOPE_BLOCK_REGEX)];
  if (blocks.length < 2) return null;

  let cursor = 0;
  for (const block of blocks) {
    const start = block.index ?? 0;
    if (!SPLIT_ENVELOPE_GAP_REGEX.test(rawResponse.slice(cursor, start))) return null;
    cursor = start + block[0].length;
  }
  if (!SPLIT_ENVELOPE_GAP_REGEX.test(rawResponse.slice(cursor))) return null;

  const inners = blocks.map(block => block[1].trim());
  const leadingTexts = inners.slice(0, -1).filter(Boolean);
  const hasControlInLeading = leadingTexts.some(
    text => detectReservedControlMarkers(stripMarkdownCode(text)).length > 0,
  );
  if (hasControlInLeading) return null;
  if (leadingTexts.some(text => isReportLikeCommentary(text))) return null;

  return [
    "````markdown",
    ROOT_OPEN,
    ...leadingTexts,
    inners[inners.length - 1],
    ROOT_CLOSE,
    "````",
  ].join("\n");
}

/**
 * Phát hiện thẻ đóng `</webResponse>` đứng riêng một dòng ngoài code fence
 * khi phía sau vẫn còn `<webResponse>` (bị ngăn bằng fence dính hoặc chữ chen giữa).
 */
function hasStandaloneEnvelopeCloseBeforeReopen(content: string): boolean {
  const lines = content.split(/\r?\n/);
  let activeFence: { char: "`" | "~"; length: number } | null = null;
  let lineOffset = 0;

  for (const line of lines) {
    if (activeFence) {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFence.char &&
        closeMatch[1].length >= activeFence.length
      ) {
        activeFence = null;
      }
    } else {
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        const info = fenceMatch[2] || "";
        if (marker[0] !== "`" || !info.includes("`")) {
          activeFence = {
            char: marker[0] as "`" | "~",
            length: marker.length,
          };
        }
      } else if (line.trim() === ROOT_CLOSE) {
        const lineEnd = lineOffset + line.length;
        const nextOffset =
          lineEnd + (content.startsWith("\r\n", lineEnd) ? 2 : 1);
        if (content.slice(nextOffset).includes(ROOT_OPEN)) {
          return true;
        }
      }
    }

    lineOffset += line.length;
    if (lineOffset < content.length) {
      lineOffset += content.startsWith("\r\n", lineOffset) ? 2 : 1;
    }
  }

  return false;
}

/** Gỡ thẻ `<commentary>` nằm ngoài code span/fence và chuẩn hóa khoảng trắng. */
function unwrapCommentary(text: string): string {
  const stripped = transformOutsideMarkdownCode(text, {
    dropCode: false,
    dropEmptyTransformedLines: true,
    mapPlain: plain => plain.replace(COMMENTARY_TAG_REGEX, ""),
  });
  return stripped.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Xóa trọn khối `<commentary>...</commentary>` (đơn dòng hoặc đa dòng) ngoài Markdown code fence/span
 * để commentary không hiển thị trong `final_answer`.
 */
function stripCommentaryBlocksOutsideMarkdownCode(content: string): string {
  const lines = content.split(/\r?\n/);
  const resultLines: string[] = [];
  let activeFence: { char: "`" | "~"; length: number } | null = null;
  let inCommentaryBlock = false;

  const stripFromPlainSegment = (plain: string): string => {
    let out = "";
    let cursor = 0;

    while (cursor < plain.length) {
      const rest = plain.slice(cursor);
      if (inCommentaryBlock) {
        const closeMatch = COMMENTARY_CLOSE_REGEX.exec(rest);
        if (!closeMatch) {
          return out;
        }
        cursor += closeMatch.index + closeMatch[0].length;
        inCommentaryBlock = false;
      } else {
        const openMatch = COMMENTARY_OPEN_REGEX.exec(rest);
        if (!openMatch) {
          out += rest;
          break;
        }
        out += rest.slice(0, openMatch.index);
        cursor += openMatch.index + openMatch[0].length;
        inCommentaryBlock = true;
      }
    }

    return out;
  };

  for (const line of lines) {
    if (activeFence) {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFence.char &&
        closeMatch[1].length >= activeFence.length
      ) {
        activeFence = null;
      }
      resultLines.push(line);
      continue;
    }

    if (!inCommentaryBlock) {
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        const info = fenceMatch[2] || "";
        if (marker[0] !== "`" || !info.includes("`")) {
          activeFence = { char: marker[0] as "`" | "~", length: marker.length };
          resultLines.push(line);
          continue;
        }
      }
    }

    const startedLineInCommentary = inCommentaryBlock;
    const wasEmptyBefore = line.trim().length === 0;
    const transformed = mapNonCodeInLine(line, {
      dropCode: false,
      mapPlain: stripFromPlainSegment,
    });

    if (
      transformed.trim().length === 0 &&
      (startedLineInCommentary || !wasEmptyBefore)
    ) {
      continue;
    }
    resultLines.push(transformed);
  }

  return resultLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Final answer ẩn các khối `<commentary>...</commentary>` ngoài code, trừ trường hợp toàn bộ nội dung chỉ nằm trong `<commentary>`. */
function normalizeFinalAnswerContent(content: string): string {
  if (!/<\/?commentary\s*>/i.test(content)) {
    return content;
  }
  const stripped = stripCommentaryBlocksOutsideMarkdownCode(content);
  return stripped.length > 0 ? unwrapCommentary(stripped) : unwrapCommentary(content);
}

/**
 * Parser fail-closed cho response Web protocol (`<webResponse>`).
 *
 * Đây là framed protocol parser, không phải XML DOM parser tổng quát: phần final answer là Markdown
 * opaque và có thể chứa HTML/code không hợp lệ theo XML. Parser chỉ diễn giải các control frame
 * chính xác; nội dung Markdown không bao giờ được quét để suy đoán shell/JSON tool call.
 *
 * Commentary: văn bản Markdown đứng TRƯỚC tool frame đầu tiên (có hoặc không bọc `<commentary>`)
 * được tách thành `commentary` để hiển thị như preamble, thay vì hủy cả batch. Văn bản chen giữa
 * hoặc sau các tool frame, hay commentary chứa control marker, vẫn bị từ chối (fail-closed).
 */
export function parseStrictWebResponse(rawResponse: string): StrictWebResponseResult {
  const effectiveResponse = mergeSplitResponseEnvelopes(rawResponse) ?? rawResponse;
  const hasTransportFence = hasCompleteTransportFence(effectiveResponse);
  const framed = unwrapTransportFence(effectiveResponse);

  if (!framed.trim()) {
    return protocolError(rawResponse, "EMPTY_RESPONSE", "Phản hồi Web không được rỗng.");
  }

  const matchedRootOpen = framed.startsWith(ROOT_OPEN) ? ROOT_OPEN : null;
  const matchedRootClose = framed.endsWith(ROOT_CLOSE) ? ROOT_CLOSE : null;

  const hasOpeningEnvelope = matchedRootOpen !== null;
  const hasClosingEnvelope = matchedRootClose !== null;

  // Strict Actions, Tolerant Answers:
  // - Tool/action responses remain fail-closed and must use the complete root envelope.
  // - Plain final answers may omit the root envelope and are returned as opaque Markdown.
  // - Reserved control markers are never downgraded to final text, because doing so could
  //   expose a malformed action as a harmless answer and hide a failed tool invocation.
  if (!hasOpeningEnvelope || !hasClosingEnvelope) {
    const detectedMarkers = detectReservedControlMarkers(framed);
    if (detectedMarkers.length > 0) {
      return protocolError(
        rawResponse,
        "MISSING_RESPONSE_ENVELOPE",
        buildMissingEnvelopeMessage(detectedMarkers, {
          framed,
          hasOpeningEnvelope,
          hasClosingEnvelope,
        })
      );
    }

    if (!hasTransportFence) {
      return protocolError(
        rawResponse,
        "MISSING_TRANSPORT_FENCE",
        [
          "Final answer của AI không được bọc trọn trong đúng một khối 4-backtick markdown.",
          "Final answer được phép bỏ webResponse envelope nhưng transport wrapper vẫn là bắt buộc.",
          "Hãy phát lại nguyên phản hồi vừa bị từ chối theo dạng:",
          "````markdown",
          "... toàn bộ final answer Markdown ...",
          "````",
          "Không viết bất kỳ ký tự nào bên ngoài transport wrapper.",
        ].join("\n")
      );
    }

    return {
      kind: "final_answer",
      content: framed.trim(),
      rawResponse,
    };
  }

  const inner = framed.slice(matchedRootOpen.length, framed.length - matchedRootClose.length);
  const trimmedInner = inner.trim();
  const startsWithNestedEnvelope = trimmedInner.startsWith(ROOT_OPEN);
  const containsSiblingEnvelope =
    SIBLING_ENVELOPE_REGEX.test(trimmedInner) ||
    hasStandaloneEnvelopeCloseBeforeReopen(trimmedInner);
  if (startsWithNestedEnvelope || containsSiblingEnvelope) {
    return protocolError(rawResponse, "MULTIPLE_RESPONSE_ENVELOPES", "Mỗi lượt chỉ được chứa đúng một webResponse envelope.");
  }

  const content = trimmedInner;
  if (!content) {
    return protocolError(rawResponse, "EMPTY_RESPONSE", "webResponse không được rỗng.");
  }
  if (/<\/?(?:thought|thinking)\b/i.test(stripMarkdownCode(content))) {
    return protocolError(rawResponse, "FORBIDDEN_THOUGHT_BLOCK", "Không được xuất thought/thinking trong response protocol.");
  }

  const calls: StrictWebToolCall[] = [];
  let offset = 0;
  let sawToolFrame = false;
  let commentary: string | undefined;

  // Tách commentary: chỉ nhận tool frame nằm ngoài Markdown fenced code block.
  const frameStart = findFirstLineStartToolFrameOutsideMarkdownCode(content);
  if (frameStart >= 0) {
    const leading = content.slice(0, frameStart);
    if (leading.trim()) {
      if (detectReservedControlMarkers(stripMarkdownCode(leading)).length > 0) {
        return protocolError(
          rawResponse,
          "MIXED_TOOL_AND_TEXT_CONTENT",
          "Commentary trước tool call chứa control frame/tool syntax không đúng chuẩn; hủy toàn bộ atomic batch."
        );
      }
      if (isReportLikeCommentary(leading)) {
        return protocolError(
          rawResponse,
          "MIXED_TOOL_AND_TEXT_CONTENT",
          "Không được viết báo cáo từng phần (heading/bảng/đoạn dài) chung với tool call; hãy chỉ xuất <tool_call> gọn hoặc để toàn bộ báo cáo ở lượt final answer cuối cùng."
        );
      }
      commentary = unwrapCommentary(leading) || undefined;
      offset = frameStart;
    }
  }

  while (offset < content.length) {
    const whitespace = content.slice(offset).match(/^\s*/)?.[0] ?? "";
    offset += whitespace.length;
    if (offset >= content.length) break;

    if (content.startsWith(TOOL_OPEN, offset)) {
      sawToolFrame = true;
      const payloadStart = offset + TOOL_OPEN.length;
      const closeIndex = content.indexOf(TOOL_CLOSE, payloadStart);
      if (closeIndex < 0) {
        return protocolError(rawResponse, "INCOMPLETE_TOOL_CALL", "Phát hiện <tool_call> chưa có </tool_call>; hủy toàn bộ atomic batch.");
      }
      const parsed = parseFunctionToolCall(content.slice(payloadStart, closeIndex), rawResponse);
      if ("kind" in parsed) return parsed;
      calls.push(parsed);
      offset = closeIndex + TOOL_CLOSE.length;
      continue;
    }

    if (content.startsWith(PATCH_OPEN, offset)) {
      sawToolFrame = true;
      const payloadStart = offset + PATCH_OPEN.length;
      const closeIndex = content.indexOf(PATCH_CLOSE, payloadStart);
      if (closeIndex < 0) {
        return protocolError(rawResponse, "INCOMPLETE_PATCH_CALL", "Phát hiện apply_patch chưa có </custom_tool_call>; hủy toàn bộ atomic batch.");
      }
      const parsed = parsePatchToolCall(content.slice(payloadStart, closeIndex), rawResponse);
      if ("kind" in parsed) return parsed;
      calls.push(parsed);
      offset = closeIndex + PATCH_CLOSE.length;
      continue;
    }

    if (sawToolFrame || hasExecutableToolAction(content.slice(offset))) {
      return protocolError(
        rawResponse,
        "MIXED_TOOL_AND_TEXT_CONTENT",
        "Response chứa tool syntax lẫn văn bản hoặc control frame không đúng chuẩn; hủy toàn bộ atomic batch."
      );
    }

    return { kind: "final_answer", content: normalizeFinalAnswerContent(content), rawResponse };
  }

  if (calls.length > 0) {
    return { kind: "tool_calls", calls, ...(commentary ? { commentary } : {}), rawResponse };
  }
  return { kind: "final_answer", content: normalizeFinalAnswerContent(content), rawResponse };
}

export {
  ROOT_OPEN as WEB_RESPONSE_OPEN_TAG,
  ROOT_CLOSE as WEB_RESPONSE_CLOSE_TAG,
};
