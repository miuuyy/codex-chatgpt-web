import { expect, test } from "bun:test";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { ChatGptBrowserWorker, chatGptFinalAnswerBuffer, type BrowserTurn } from "../src/adapters/chatgpt-web/browser-worker";
import { createChatGptWebAdapter } from "../src/adapters/chatgpt-web/index";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import { createChatGptStructuredOutputValidator } from "../src/adapters/chatgpt-web/output-validation";
import { compileChatGptWebPrompt } from "../src/adapters/chatgpt-web/prompt";
import { parseRequest } from "../src/responses/parser";
import type { AdapterEvent, CodexProviderConfig } from "../src/types";

const capabilities = { localToolsEnabled: true, solAvailable: true, extraHighAvailable: true, proAvailable: true };
const turnToken = "turn_12345678901234567890123456789012";
const parse = (text: unknown) => parseRequest({
  model: CHATGPT_WEB_MODEL_ID,
  stream: true,
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Return it." }] }],
  text,
});

test("verbosity and JSON-schema controls survive parser-to-prompt transport", () => {
  const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };
  const parsed = parse({ verbosity: "high", format: { type: "json_schema", name: "result", strict: true, schema } });
  expect(parsed.options.verbosity).toBe("high");
  expect(parsed.options.outputFormat).toEqual({ type: "json_schema", name: "result", strict: true, schema });
  const compiled = compileChatGptWebPrompt(parsed, capabilities, turnToken);
  expect(compiled.text).toContain("Codex requested high response verbosity.");
  expect(compiled.text).toContain('strict JSON-schema final answer named "result"');
  expect(compiled.text).toContain(JSON.stringify(schema));
});

test("strict JSON validation accepts only the exact full schema-conforming answer", () => {
  const validate = createChatGptStructuredOutputValidator({
    type: "json_schema",
    name: "payload",
    strict: true,
    schema: {
      type: "object",
      properties: { ok: { type: "boolean" }, count: { type: "integer", minimum: 0 } },
      required: ["ok", "count"],
      additionalProperties: false,
    },
  })!;
  expect(() => validate('{"ok":true,"count":2}')).not.toThrow();
  for (const invalid of [
    'prefix {"ok":true,"count":2}',
    '```json\n{"ok":true,"count":2}\n```',
    '{"ok":"yes","count":2}',
    '{"ok":true,"count":2,"extra":1}',
  ]) expect(() => validate(invalid)).toThrow(ChatGptWebAdapterError);
});

test("non-strict JSON schema does not install a local output validator", () => {
  const nonStrict = parse({ format: { type: "json_schema", name: "item", strict: false, schema: { type: "string" } } });
  expect(createChatGptStructuredOutputValidator(nonStrict.options.outputFormat)).toBeUndefined();
});

test("invalid strict schema fails before browser execution and compaction ignores response controls", () => {
  expect(() => createChatGptStructuredOutputValidator({
    type: "json_schema", name: "bad", strict: true, schema: { type: "not-a-json-schema-type" },
  })).toThrow(ChatGptWebAdapterError);
  const parsed = parse({ verbosity: "low", format: { type: "json_schema", name: "x", strict: true, schema: { type: "string" } } });
  parsed._compactionRequest = true;
  const compiled = compileChatGptWebPrompt(parsed, { ...capabilities, localToolsEnabled: false });
  expect(compiled.text).not.toContain("response verbosity");
  expect(compiled.text).not.toContain("JSON-schema final answer");
});


async function runStrictAdapterAnswer(answer: string, compat = false, asBrowserParagraph = false): Promise<AdapterEvent[]> {
  const nonce = `${Date.now()}-${Math.random()}`;
  const threadId = `thread_structured_${nonce}`;
  const turnId = `turn_structured_${nonce}`;
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://strict-output-${nonce}`,
    chatgptWeb: { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider);
  const originalRun = worker.run.bind(worker);
  const request = parse({
    format: {
      type: "json_schema",
      name: compat ? "client_tool_reply" : "adapter_payload",
      strict: true,
      schema: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  });
  if (compat) {
    request._clientChatCompletions = true;
    request.options.outputFormat!.schema = {
      type: "object", required: ["answer", "calls"], additionalProperties: false,
      properties: {
        answer: { type: "string" },
        calls: { type: "array", maxItems: 1, items: {
          type: "object", required: ["name", "arguments"], additionalProperties: false,
          properties: { name: { const: "read_test_status" }, arguments: { type: "object" } },
        } },
      },
    };
  }
  const raw = request._rawBody as {
    input: Array<Record<string, unknown>>;
    prompt_cache_key?: string;
    client_metadata?: Record<string, unknown>;
  };
  raw.prompt_cache_key = threadId;
  raw.client_metadata = {
    "x-codex-turn-metadata": JSON.stringify({ thread_id: threadId, turn_id: turnId }),
  };
  const currentUser = raw.input.find(item => item.type === "message" && item.role === "user");
  if (!currentUser) throw new Error("structured-output fixture has no user message");
  currentUser.internal_chat_message_metadata_passthrough = { turn_id: turnId };

  const events: AdapterEvent[] = [];
  (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = async turn => {
    const prepared = await turn.prepare();
    expect(prepared.text).toContain('strict JSON-schema final answer named "' + (compat ? "client_tool_reply" : "adapter_payload") + '"');
    if (compat) {
      expect(prepared.text.indexOf("Put the user-requested reply inside the answer string"))
        .toBeGreaterThan(prepared.text.indexOf("</codex_context_json>"));
    }
    if (asBrowserParagraph) {
      const buffer = chatGptFinalAnswerBuffer(turn);
      const htmlText = answer.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const delta = buffer.observe([{ key: "answer", tag: "p", html: "<p>" + htmlText + "</p>", text: answer, streamable: false }]);
      if (delta) turn.onTextDelta(delta);
      const final = buffer.finish();
      if (final.delta) turn.onTextDelta(final.delta);
      return final.markdown;
    }
    const cut = Math.max(1, Math.floor(answer.length / 2));
    turn.onTextDelta(answer.slice(0, cut));
    turn.onTextDelta(answer.slice(cut));
    return answer;
  };
  try {
    await createChatGptWebAdapter(provider).runTurn!(
      request,
      { headers: new Headers() },
      event => events.push(event),
    );
    return events;
  } finally {
    (worker as unknown as { run: (turn: BrowserTurn) => Promise<string> }).run = originalRun;
  }
}

test("adapter withholds invalid strict JSON instead of streaming apparent success", async () => {
  const events = await runStrictAdapterAnswer('{"ok":"not-boolean"}');
  expect(events.filter(event => event.type === "text_delta" && event.phase === "final_answer")).toEqual([]);
  expect(events.at(-1)).toMatchObject({
    type: "error",
    code: "structured_output_validation_failed",
    retryable: false,
  });
});

test("adapter emits one validated strict JSON final answer only after completion", async () => {
  const answer = '{"ok":true}';
  const events = await runStrictAdapterAnswer(answer);
  expect(events.filter(event => event.type === "text_delta" && event.phase === "final_answer"))
    .toEqual([{ type: "text_delta", text: answer, phase: "final_answer" }]);
  expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop", endTurn: true });
});

test("compatibility validates a whole fenced reply but still rejects prose or invalid schema", async () => {
  const valid = '{"answer":"OK","calls":[]}';
  const fence = "```";
  const fenced = fence + "json\n" + valid + "\n" + fence;
  const events = await runStrictAdapterAnswer(fenced, true);
  expect(events.filter(event => event.type === "text_delta" && event.phase === "final_answer")).toEqual([
    { type: "text_delta", text: valid, phase: "final_answer" },
  ]);
  expect(events.at(-1)).toMatchObject({ type: "done" });
  for (const answer of ["Explanation first\n" + fenced, fenced + "\nExtra note.", fence + "json\n{\"answer\":\"OK\"}\n" + fence]) {
    const rejected = await runStrictAdapterAnswer(answer, true);
    expect(rejected.filter(event => event.type === "text_delta" && event.phase === "final_answer")).toEqual([]);
    expect(rejected.at(-1)).toMatchObject({ type: "error", code: "structured_output_validation_failed" });
  }
  expect((await runStrictAdapterAnswer(fence + "json\n{\"ok\":true}\n" + fence)).at(-1))
    .toMatchObject({ type: "error", code: "structured_output_validation_failed" });
});

test("browser paragraph extraction preserves tool JSON arrays, identifiers and literal backslashes", async () => {
  const answer = JSON.stringify({
    answer: "",
    calls: [{ name: "read_test_status", arguments: { path: "C:\\work\\test_file.txt", filter: "[a_b]" } }],
  });
  // Demonstrate the old Markdown path would corrupt this exact response.
  const oldPath = chatGptFinalAnswerBuffer({});
  oldPath.observe([{ key: "answer", tag: "p", html: "<p>" + answer + "</p>", text: answer, streamable: false }]);
  expect(() => JSON.parse(oldPath.finish().markdown)).toThrow();

  const events = await runStrictAdapterAnswer(answer, true, true);
  expect(events.filter(event => event.type === "text_delta" && event.phase === "final_answer")).toEqual([
    { type: "text_delta", text: answer, phase: "final_answer" },
  ]);
  expect(events.at(-1)).toMatchObject({ type: "done" });
  const malformed = await runStrictAdapterAnswer("Here is the result: " + answer, true, true);
  expect(malformed.at(-1)).toMatchObject({ type: "error", code: "structured_output_validation_failed" });
  const unknownTool = await runStrictAdapterAnswer(answer.replace("read_test_status", "other_tool"), true, true);
  expect(unknownTool.at(-1)).toMatchObject({ type: "error", code: "structured_output_validation_failed" });
});
