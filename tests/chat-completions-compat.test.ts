import { expect, test } from "bun:test";
import { chatCompatRequest } from "../src/chat-completions-compat";
import { chatGptWebTraceId } from "../src/adapters/chatgpt-web";
import { defaultConfig, providerConfig } from "../src/config";
import { responseRequest, startServer } from "../src/server";

const token = "test-token-please-do-not-use-in-prod";
const model = "chatgpt-web/gpt-5.6-luna";
const config = { ...defaultConfig(), solAvailable: false, port: 0 };
const prompt = { model, messages: [{ role: "user", content: "Use lookup to find the status." }] };
const tools = [{ type: "function", function: {
  name: "lookup", description: "Look up test status", parameters: {
    type: "object", properties: { ref: { type: "string" } }, required: ["ref"],
  },
} }];
function request(body: unknown, auth = token) {
  return new Request("http://127.0.0.1/compat/v1/chat/completions", {
    method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
}
function fakeRun(text: string, inspect?: Parameters<typeof responseRequest>[2]) {
  return (req: Request, cfg: typeof config) => responseRequest(req, cfg, inspect ?? (() => ({
    name: "mock-browser",
    async runTurn(parsed, incoming, emit) {
      expect(chatGptWebTraceId(providerConfig(cfg), parsed)).toBeString();
      expect(providerConfig(cfg).chatgptWeb?.localToolsEnabled).toBeFalse();
      expect(incoming.headers.has("authorization")).toBeFalse();
      emit({ type: "text_delta", phase: "final_answer", text });
      emit({ type: "done", endTurn: true, usage: { inputTokens: 10, outputTokens: 4 } });
    },
  })), { rememberState: false });
}

test("real HTTP routes use an opt-in token and keep Codex Responses intact", async () => {
  const previous = process.env.CHATGPT_WEB_COMPAT_TOKEN;
  process.env.CHATGPT_WEB_COMPAT_TOKEN = token;
  const server = startServer(config, { adapterFactory: () => ({
    name: "mock-browser", async runTurn(_parsed, _incoming, emit) {
      emit({ type: "text_delta", text: "ready" });
      emit({ type: "done", endTurn: true });
    },
  }) });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const models = await fetch(base + "/compat/v1/models", { headers: { authorization: `Bearer ${token}` } });
    expect(models.status).toBe(200);
    expect((await models.json()).data).toContainEqual(expect.objectContaining({ id: model }));
    expect((await fetch(base + "/compat/v1/models")).status).toBe(401);
    const chat = await fetch(base + "/compat/v1/chat/completions", request(prompt));
    expect(chat.status).toBe(200);
    expect((await chat.json()).choices[0].message.content).toBe("ready");
    const origin = new Request(base + "/compat/v1/chat/completions", request(prompt));
    origin.headers.set("origin", "https://example.com");
    expect((await fetch(origin)).status).toBe(403);
    const codex = await fetch(base + "/v1/responses", {
      method: "POST", body: JSON.stringify({ model, input: "test", stream: false }),
    });
    expect(codex.status).toBe(200);
    expect((await codex.json()).object).toBe("response");
  } finally {
    server.stop(true);
    if (previous === undefined) delete process.env.CHATGPT_WEB_COMPAT_TOKEN;
    else process.env.CHATGPT_WEB_COMPAT_TOKEN = previous;
  }
});

test("compatibility tool round trip stays out of the native MCP harness even in full mode", async () => {
  const run = fakeRun('{"answer":"","calls":[{"name":"lookup","arguments":{"ref":"A"}}]}');
  const first = await chatCompatRequest(request({ ...prompt, tools }), { ...config, mode: "full" }, run, token);
  expect(first.status).toBe(200);
  const { choices, usage } = await first.json();
  const message = choices[0].message;
  expect(choices[0].finish_reason).toBe("tool_calls");
  expect(message.tool_calls[0].function).toEqual({ name: "lookup", arguments: '{"ref":"A"}' });
  expect(usage.total_tokens).toBe(14);
  const id = message.tool_calls[0].id;
  const second = await chatCompatRequest(request({ ...prompt, tools, stream: true, messages: [
    ...prompt.messages, message, { role: "tool", tool_call_id: id, content: "Status: healthy" },
  ] }), config, fakeRun("", provider => ({
    name: "mock-browser", async runTurn(parsed, _incoming, emit) {
      expect(parsed.context.tools).toBeUndefined();
      expect(parsed.options.outputFormat?.strict).toBeTrue();
      expect(chatGptWebTraceId(provider, parsed)).toBeString();
      expect(parsed.context.messages.some(item => item.role === "toolResult" && item.content === "Status: healthy")).toBeTrue();
      emit({ type: "text_delta", phase: "final_answer", text: '{"answer":"It is healthy.","calls":[]}' });
      emit({ type: "done", endTurn: true });
    },
  })), token);
  const sse = await second.text();
  expect(sse).toContain('"content":"It is healthy."');
  expect(sse).not.toContain('\\\"answer\\\"');
  expect(sse).toContain('"finish_reason":"stop"');
  expect(sse).toContain("data: [DONE]");
});

test("streamed tool output uses Chat Completions deltas; rejects unexpected tool or model", async () => {
  const run = fakeRun('{"answer":"","calls":[{"name":"lookup","arguments":{"ref":"A"}}]}');
  const response = await chatCompatRequest(request({ ...prompt, tools, stream: true, stream_options: { include_usage: true } }), config, run, token);
  const sse = await response.text();
  expect(sse).toContain('"tool_calls":[{"index":0');
  expect(sse).toContain('"finish_reason":"tool_calls"');
  expect(sse).toContain('"prompt_tokens":10');
  expect(sse).toContain("data: [DONE]");
  const bad = await chatCompatRequest(request({ ...prompt, tools }), config, fakeRun(
    '{"answer":"","calls":[{"name":"unregistered","arguments":{}}]}',
  ), token);
  expect(bad.status).toBe(502);
  const badModel = await chatCompatRequest(request({ ...prompt, model: "unexpected-native-model" }), config, run, token);
  expect(badModel.status).toBe(400);
  const unauthorized = await chatCompatRequest(request(prompt, "bad"), config, run, token);
  expect(unauthorized.status).toBe(401);
});

test("plain chat streams live deltas and malformed tool JSON never reports success", async () => {
  const plain = await chatCompatRequest(request({ ...prompt, stream: true }), config, fakeRun("hello"), token);
  expect(await plain.text()).toContain('"content":"hello"');
  const failed = await chatCompatRequest(request({ ...prompt, stream: true, tools }), config, fakeRun("not JSON"), token);
  const failure = await failed.text();
  expect(failure).toContain('"type":"upstream_error"');
  expect(failure).not.toContain("data: [DONE]");
});

test("compatibility omits Responses commentary without contaminating the final JSON or plain reply", async () => {
  for (const [toolEnabled, stream] of [[false, false], [false, true], [true, false], [true, true]] as const) {
    const response = await chatCompatRequest(request({ ...prompt, stream, ...(toolEnabled ? { tools } : {}) }), config,
      fakeRun("", () => ({
        name: "mock-browser",
        async runTurn(_parsed, _incoming, emit) {
          emit({ type: "text_delta", phase: "commentary", text: "Local tools unavailable (Codex notice)" });
          emit({ type: "assistant_boundary" });
          emit({
            type: "text_delta", phase: "final_answer",
            text: toolEnabled ? '{"answer":"OK","calls":[]}' : "OK",
          });
          emit({ type: "done", endTurn: true });
        },
      })), token);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).not.toContain("Local tools unavailable");
    expect(body).toContain('"content":"OK"');
    if (stream) expect(body).toContain("data: [DONE]");
  }
});

test("confirmed browser security check propagates across compatibility clients without signaling success", async () => {
  const message = "ChatGPT requires human verification. Open the browser console to check the page.";
  const run = fakeRun("", () => ({
    name: "mock-browser",
    async runTurn(_parsed, _incoming, emit) {
      emit({
        type: "error", status: 403, errorType: "permission_error", code: "chatgpt_security_check",
        retryable: false, message,
      });
    },
  }));
  const error = { type: "permission_error", code: "chatgpt_security_check", retryable: false, message };
  const nonstream = await chatCompatRequest(request(prompt), config, run, token);
  expect(nonstream.status).toBe(403);
  expect(await nonstream.json()).toEqual({ error });

  const streamed = await chatCompatRequest(request({ ...prompt, stream: true }), config, run, token);
  // Streaming HTTP headers were already sent before the browser failed.
  expect(streamed.status).toBe(200);
  const sse = await streamed.text();
  const frames = sse.split("\n\n").filter(frame => frame.startsWith("data: ") && frame !== "data: [DONE]");
  expect(frames.map(frame => JSON.parse(frame.slice(6))).at(-1)).toEqual({ error });
  expect(sse).not.toContain("data: [DONE]");
  expect(sse).not.toContain('"finish_reason":"stop"');
});

test("compat streaming reads on demand and cancels upstream when a slow client leaves", async () => {
  let pulls = 0;
  let cancelled: unknown;
  let resolveCancel!: () => void;
  const stopped = new Promise<void>(resolve => { resolveCancel = resolve; });
  const encoder = new TextEncoder();
  const upstream = new ReadableStream<Uint8Array>({
    pull(source) {
      // Finite even when run against an eager/buggy reader.
      if (pulls === 128) { source.close(); return; }
      ++pulls;
      source.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"x"}\n\n'));
    },
    cancel(reason) { cancelled = reason; resolveCancel(); },
  }, { highWaterMark: 0 });
  const response = await chatCompatRequest(request({ ...prompt, stream: true }), config,
    async () => new Response(upstream), token);
  const reader = response.body!.getReader();
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));
  try {
    await tick();
    expect(pulls).toBe(0);
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"role":"assistant"');
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"content":"x"');
    await tick();
    // At most the one delta awaiting its consumer, never an unbounded upstream drain.
    expect(pulls).toBeLessThanOrEqual(2);
    const paused = pulls;
    await tick();
    expect(pulls).toBe(paused);
  } finally {
    await reader.cancel("client left");
  }
  await stopped;
  expect(cancelled).toBe("client left");
});

test("cancelling while upstream is silent releases its pending read", async () => {
  let requestStarted!: () => void;
  let resolveCancel!: () => void;
  const started = new Promise<void>(resolve => { requestStarted = resolve; });
  const stopped = new Promise<void>(resolve => { resolveCancel = resolve; });
  const upstream = new ReadableStream<Uint8Array>({
    pull() { requestStarted(); },
    cancel() { resolveCancel(); },
  }, { highWaterMark: 0 });
  const response = await chatCompatRequest(request({ ...prompt, stream: true }), config,
    async () => new Response(upstream), token);
  const reader = response.body!.getReader();
  await reader.read(); // assistant role
  await started;
  await reader.cancel("client left");
  await stopped;
});

test("compat streams split UTF-8 deltas, heartbeats and one terminal event in order", async () => {
  const lines = [
    { type: "response.heartbeat" },
    { type: "response.output_text.delta", delta: "🟢" },
    { type: "response.output_text.delta", delta: "OK" },
    { type: "response.completed", response: {} },
  ];
  const bytes = new TextEncoder().encode(lines.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
  let offset = 0;
  const upstream = new ReadableStream<Uint8Array>({
    pull(source) {
      if (offset >= bytes.length) { source.close(); return; }
      source.enqueue(bytes.slice(offset, ++offset));
    },
  }, { highWaterMark: 0 });
  const response = await chatCompatRequest(request({ ...prompt, stream: true }), config,
    async () => new Response(upstream), token);
  const frames = (await response.text()).trim().split("\n\n");
  expect(frames[1]).toBe(": keepalive");
  expect(frames[2]).toContain('"content":"🟢"');
  expect(frames[3]).toContain('"content":"OK"');
  expect(frames[4]).toContain('"finish_reason":"stop"');
  expect(frames.slice(5)).toEqual(["data: [DONE]"]);
});

test("truncated compatibility streams signal an error rather than success", async () => {
  const response = await chatCompatRequest(request({ ...prompt, stream: true }), config,
    async () => new Response('data: {"type":"response.output_text.delta","delta":"partial"}\n\n'), token);
  const body = await response.text();
  expect(body).toContain('"content":"partial"');
  expect(body).toContain("Browser stream closed without a terminal event");
  expect(body).not.toContain("data: [DONE]");
});
