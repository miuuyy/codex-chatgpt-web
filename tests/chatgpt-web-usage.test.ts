import { expect, test } from "bun:test";
import { estimateChatGptWebInputTokens, estimateChatGptWebUsage, compileBiggerContextPrompt } from "../src/adapters/chatgpt-web/usage";
import { compileChatGptWebPrompt } from "../src/adapters/chatgpt-web/prompt";
import { compiledChatGptWebMessages, estimateChatGptWebImageTokens, estimateCompiledChatGptWebInputTokens } from "../src/adapters/chatgpt-web/input-tokens";
import { assertChatGptWebMultipartInputWithinLimits, checkChatGptWebTransport, resolveChatGptWebMultipartStagingMode } from "../src/adapters/chatgpt-web/transport-budget";
import { estimateTokens } from "../src/lib/token-estimate";
import { resolveChatGptWebModelMode } from "../src/adapters/chatgpt-web/model";
import type { CodexParsedRequest } from "../src/types";
import { resolveChatGptWebMessageTokenBudget, resolveChatGptWebStagingTokenBudget } from "../src/chatgpt-web-models";
import { parseRequest } from "../src/responses/parser";

const capabilities = { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: true };

function request(text: string): CodexParsedRequest {
  return {
    modelId: "gpt-5.6-sol",
    stream: false,
    context: { messages: [{ role: "user", content: text, timestamp: 1 }] },
    options: { reasoning: "high" },
  };
}

test.each([undefined, 2] as const)("context diagnostics separate instructions from history without logging contents (%s parts)", parts => {
  const parsed = parseRequest({
    model: "gpt-5.6-sol",
    instructions: "PRIVATE_SYSTEM top-level instructions ".repeat(100),
    input: [
      { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "PRIVATE_TOOL", parameters: { type: "object" } }] },
      { type: "message", role: "developer", content: "PRIVATE_DEVELOPER instructions" },
      { type: "message", role: "user", content: "PRIVATE_USER request" },
      { type: "message", role: "assistant", content: "PRIVATE_ANSWER" },
      { type: "function_call_output", call_id: "PRIVATE_CALL", output: "PRIVATE_RESULT" },
    ],
    reasoning: { effort: "high" },
  });
  const options = { experimentalMultipartParts: parts };
  const plain = compileChatGptWebPrompt(parsed, capabilities, undefined, options);
  const measured = compileChatGptWebPrompt(parsed, capabilities, undefined, { ...options, includeContextTokenBreakdown: true });
  const { contextTokenBreakdown: counts, ...prompt } = measured;
  expect(prompt).toEqual(plain);
  expect(estimateCompiledChatGptWebInputTokens(measured, parsed.modelId))
    .toBe(estimateCompiledChatGptWebInputTokens(plain, parsed.modelId));
  expect(Object.keys(counts!).sort()).toEqual(["assistant", "developer", "system", "tool_result", "user"]);
  expect(counts!.developer!.records).toBe(1); // additional_tools is a registry, not a developer message.
  expect(counts!.system!.tokens).toBeGreaterThan(counts!.user!.tokens);
  expect(JSON.stringify(counts)).not.toContain("PRIVATE");
  const { sanitizeForExport } = require("../launcher/electron/logging.cjs");
  const logLine = `[chatgpt-web] context_token_breakdown ${JSON.stringify({ byRole: counts })}`;
  expect(sanitizeForExport(logLine)).toBe(logLine);
  for (const group of Object.values(counts!)) {
    expect(Object.keys(group).sort()).toEqual(["chars", "records", "tokens"]);
    expect(group.records).toBe(1);
    expect(group.tokens).toBeGreaterThan(0);
  }
});

test("usage counts the configured plugin name carried by the submitted prompt", () => {
  const parsed = request("Inspect the repository.");
  const caps = { ...capabilities, localToolsEnabled: true };
  const appName = `Codex ${"測試_".repeat(16)}`;
  const token = `turn_${"0".repeat(32)}`;
  const compiled = compileChatGptWebPrompt(parsed, caps, token, { appName });
  const expected = estimateCompiledChatGptWebInputTokens(compiled, parsed.modelId);
  expect(expected).not.toBe(estimateChatGptWebInputTokens(parsed, caps));
  for (const biggerContext of [false, true]) {
    expect(estimateChatGptWebUsage(parsed, {}, caps, biggerContext, false, appName).inputTokens).toBe(expected);
  }
});

test.each([
  ["highly compressible", "a".repeat(480_000)],
  ["ordinary repeated words", `${"word ".repeat(79_999)}word`],
])("%s context uses tokenizer-derived usage without character-pressure inflation", (_label, text) => {
  expect(estimateChatGptWebInputTokens(request(text), capabilities)).toBeLessThan(100_000);
}, 15_000);

test("multipart selection accounts for whole-record and composer fit before submission", () => {
  const plus = { ...capabilities, extraHighAvailable: false, proAvailable: false };
  for (const [contents, expected] of [
    [["small task"], undefined],
    [[50_000, 40_000, 50_000, 5_000].map(n => "word ".repeat(n)), 6],
    [Array.from({ length: 3 }, () => " ".repeat(450_000)), 6],
  ] as const) {
    const parsed = request("");
    parsed.context.messages = contents.map((content, index) => ({ role: "user", content, timestamp: index + 1 }));
    const compiled = compileBiggerContextPrompt(parsed, plus);
    expect(compiled.multipart?.parts.length).toBe(expected);
    if (compiled.multipart) {
      expect(compiled.multipart!.parts.flatMap(part => JSON.parse(part).records).map(record => record.message.content))
        .toEqual([...contents]);
    }
  }
  // Low-token text can still exceed the reasoning model's server character ceiling.
  // Stage the complete record instead of sending it inline or dropping its contents.
  const sparsePro = request("x".repeat(600_000));
  const stagedPro = compileBiggerContextPrompt(sparsePro, capabilities);
  expect(stagedPro.multipart?.parts.length).toBe(2);
  expect(stagedPro.multipart!.parts.flatMap(part => JSON.parse(part).records).map(record => record.message.content))
    .toEqual([sparsePro.context.messages[0]!.content]);
  const proMessages = compiledChatGptWebMessages(stagedPro);
  expect(proMessages[1]!.length).toBeLessThanOrEqual(500_000);
  expect(resolveChatGptWebMultipartStagingMode(
    "gpt-5.6-sol", capabilities, estimateTokens(proMessages[0]!), proMessages[0]!.length,
  ).effort).toBe("max");
}, 60_000);

test("Bigger Context compaction preserves a whole record above the inline JSON byte limit", () => {
  const parsed = request("x".repeat(160_000));
  parsed._compactionRequest = true;
  const compiled = compileBiggerContextPrompt(parsed, capabilities);
  expect(compiled.multipart?.parts.length).toBe(2);
  expect(compiled.trimmedCompactionMessages).toBeUndefined();
  expect(compiled.multipart!.parts.flatMap(part => JSON.parse(part).records).map(record => record.message.content))
    .toEqual([parsed.context.messages[0]!.content]);
});

test("the same GPT-6 history uses two messages on Plus and fits inline on Pro", () => {
  const parsed = request("");
  parsed._chatgptModelFamily = "6";
  parsed.context.messages = Array.from({ length: 4 }, (_, index) => ({
    role: "user", content: `record-${index}: ${"word ".repeat(24_000)}`, timestamp: index + 1,
  }));
  const original = structuredClone(parsed);
  for (const proAvailable of [false, true]) {
    const caps = { ...capabilities, proAvailable };
    const compiled = compileBiggerContextPrompt(parsed, caps);
    if (proAvailable) {
      expect(compiled).toEqual(compileChatGptWebPrompt(parsed, caps));
    } else {
      expect(compiled.multipart?.parts.length).toBe(2);
      expect(compiled.multipart!.parts.flatMap(part => JSON.parse(part).records).map(record => record.message.content))
        .toEqual(parsed.context.messages.map(message => message.content));
    }
    expect(estimateChatGptWebUsage(parsed, { answer: "done" }, caps, true).inputTokens)
      .toBe(estimateCompiledChatGptWebInputTokens(compiled, parsed.modelId));
    expect(parsed).toEqual(original);
  }
}, 30_000);

test("GPT-6 compaction respects the selected account and effort", () => {
  const parsed = { ...request("Summarize this task."), _chatgptModelFamily: "6" as const, _compactionRequest: true };
  for (const proAvailable of [false, true]) {
    const caps = { ...capabilities, proAvailable };
    for (const effort of ["low", "medium", "high", "xhigh"] as const) {
      parsed.options.reasoning = effort;
      const supported = effort !== "low";
      const selected = compileBiggerContextPrompt(parsed, caps);
      expect(selected.multipart).toBeUndefined();
      expect(selected.trimmedCompactionMessages).toBeUndefined();
      if (!supported) {
        expect(estimateChatGptWebUsage(parsed, { answer: "summary" }, caps, true))
          .toEqual(estimateChatGptWebUsage(parsed, { answer: "summary" }, caps, false));
        expect(() => compileChatGptWebPrompt(parsed, caps, undefined, { experimentalMultipartParts: 6 }))
          .toThrow("GPT-6 Instant uses standard context");
      }
    }
  }
  parsed.options.reasoning = "max";
  expect(compileBiggerContextPrompt(parsed, capabilities).multipart).toBeUndefined();
});

test("Plus history is rebalanced into smaller Instant uploads and a larger selected-mode final message", () => {
  const plus = { ...capabilities, proAvailable: false, extraHighAvailable: false };
  const parsed = request("");
  parsed.context.messages = Array.from({ length: 60 }, (_, index) => ({
    role: "user", content: `record-${index}: ${"word ".repeat(3000)}`, timestamp: index + 1,
  }));
  for (const compaction of [false, true]) {
    parsed._compactionRequest = compaction;
    const compiled = compileChatGptWebPrompt(parsed, plus, undefined, { experimentalMultipartParts: 6 });
    const records = compiled.multipart!.parts.flatMap(part => JSON.parse(part).records);
    expect(records.map(record => record.message.content)).toEqual(parsed.context.messages.map(message => message.content));
    expect(compiled.trimmedCompactionMessages).toBeUndefined();
    const messages = compiledChatGptWebMessages(compiled);
    const stagingTokens = messages.slice(0, -1).map(text => estimateTokens(text));
    const stagingBudget = resolveChatGptWebStagingTokenBudget("gpt-5.6-sol", "low", plus);
    expect(Math.max(...stagingTokens)).toBeLessThanOrEqual(stagingBudget);
    expect(resolveChatGptWebMultipartStagingMode("gpt-5.6-sol", plus,
      Math.max(...stagingTokens), Math.max(...messages.slice(0, -1).map(text => text.length))).effort).toBe("low");
    const finalTokens = estimateTokens(messages.at(-1)!);
    expect(finalTokens).toBeGreaterThan(Math.max(...stagingTokens));
    expect(finalTokens).toBeLessThanOrEqual(resolveChatGptWebMessageTokenBudget("gpt-5.6-sol", "high", plus));
  }
}, 30_000);

test("multipart planning leaves room for final attachments and execution instructions without losing history", () => {
  for (const scenario of [
    { extraHighAvailable: false, proAvailable: false, images: 3, schema: false },
    { extraHighAvailable: true, proAvailable: true, images: 10, schema: false },
    { extraHighAvailable: false, proAvailable: false, images: 0, schema: true },
  ]) {
    const caps = { ...capabilities, proAvailable: scenario.proAvailable };
    const parsed = request("");
    const texts = Array.from({ length: 36 }, (_, index) => `record ${index}: ${"word ".repeat(5_000)}`);
    parsed.context.messages = texts.map((content, index) => ({ role: "user", content, timestamp: index + 1 }));
    const images = Array.from({ length: scenario.images }, (_, index) => ({
      type: "image" as const, imageUrl: `data:image/png;base64,partition-image-${index}`, detail: "original" as const,
    }));
    if (images.length) parsed.context.messages.push({ role: "user", content: images, timestamp: 37 });
    if (scenario.schema) parsed.options.outputFormat = {
      type: "json_schema", name: "result", strict: true, schema: { type: "string", description: "schema ".repeat(24_000) },
    };
    const compiled = compileChatGptWebPrompt(parsed, caps, undefined, { experimentalMultipartParts: 6 });
    const records = compiled.multipart!.parts.flatMap(part => JSON.parse(part).records);
    expect(records.map(record => record.message_index)).toEqual(parsed.context.messages.map((_, index) => index));
    expect(records.slice(0, texts.length).map(record => record.message.content)).toEqual(texts);
    expect(compiled.images.map(image => ({ imageUrl: image.imageUrl, detail: image.detail })))
      .toEqual(images.map(image => ({ imageUrl: image.imageUrl, detail: image.detail })));
    if (scenario.schema) expect(compiled.multipart!.commit).toContain(JSON.stringify(parsed.options.outputFormat!.schema));
    const messages = compiledChatGptWebMessages(compiled);
    const tokens = messages.map(text => estimateTokens(text));
    const chars = messages.map(text => text.length);
    const maxStageMessageTokens = Math.max(...tokens.slice(0, -1));
    const maxStageChars = Math.max(...chars.slice(0, -1));
    const stage = resolveChatGptWebMultipartStagingMode(parsed.modelId, caps, maxStageMessageTokens, maxStageChars);
    expect(() => assertChatGptWebMultipartInputWithinLimits(
      estimateCompiledChatGptWebInputTokens(compiled, parsed.modelId), Math.max(...tokens),
      parsed.modelId, "high", caps, Math.max(...chars), 6,
      { stagingEffort: stage.effort, maxStageMessageTokens, maxStageChars, finalMessageTokens: tokens.at(-1)!, finalMessageChars: chars.at(-1)!, finalImageTokens: estimateChatGptWebImageTokens(compiled) },
    )).not.toThrow();
  }
}, 30_000);

test("#1001 keeps a fitting GPT-6 Plus code transcript inline across planning and usage", () => {
  const caps = { ...capabilities, localToolsEnabled: true, proAvailable: false, extraHighAvailable: false };
  const parsed = parseRequest({
    model: "gpt-5.6-sol", reasoning: { effort: "high" },
    input: Array.from({ length: 11 }, () => ({
      role: "user", type: "message", content: 'const title = rows[0]?.key ?? "demo";\n'.repeat(480),
    })),
  });
  parsed._chatgptModelFamily = "6";
  const token = `turn_${"0".repeat(32)}`;
  const inline = compileChatGptWebPrompt(parsed, caps, token);
  const inlineTokens = estimateCompiledChatGptWebInputTokens(inline, parsed.modelId);
  const staged = compileChatGptWebPrompt(parsed, caps, token, { experimentalMultipartParts: 2 });
  expect(inlineTokens).toBeGreaterThan(80_000);
  expect(inlineTokens).toBeLessThan(90_000);
  expect(estimateCompiledChatGptWebInputTokens(staged, parsed.modelId)).toBeGreaterThan(120_000);
  const mode = resolveChatGptWebModelMode(parsed.modelId, parsed.options.reasoning, caps);
  const id = "ctx_b6088f32f1ca497eb6b50dfcab1abaca";
  const selected = compileBiggerContextPrompt(parsed, caps, token, { multipartTransactionId: id });
  expect(selected).toEqual(inline);
  expect(checkChatGptWebTransport(selected, parsed.modelId, mode, caps, "6", id).estimatedInputTokens).toBe(inlineTokens);
  expect(() => checkChatGptWebTransport(staged, parsed.modelId, mode, caps, "6", id)).toThrow("120,000-token");
  expect(estimateChatGptWebUsage(parsed, {}, caps, true).inputTokens).toBe(inlineTokens);
}, 30_000);

test("Bigger Context refuses an oversized ordinary GPT-6 Plus transcript before Send and preserves its records", () => {
  const caps = { ...capabilities, proAvailable: false };
  const parsed = request("");
  parsed._chatgptModelFamily = "6";
  parsed.context.messages = Array.from({ length: 12 }, (_, i) => ({
    role: "user", timestamp: i, content: "sample ".repeat(11_000),
  }));
  const id = "ctx_b6088f32f1ca497eb6b50dfcab1abaca";
  expect(() => compileBiggerContextPrompt(parsed, caps, undefined, { multipartTransactionId: id }))
    .toThrow("120,000-token six-part ceiling");
  const compiled = compileChatGptWebPrompt(parsed, caps, undefined, { experimentalMultipartParts: 6, multipartTransactionId: id });
  expect(estimateChatGptWebUsage(parsed, {}, caps, true).inputTokens).toBeGreaterThan(120_000);
  expect(compiled.multipart?.parts.length).toBe(6);
  expect(compiled.multipart!.parts.flatMap(part => JSON.parse(part).records).map(record => record.message.content))
    .toEqual(parsed.context.messages.map(message => message.content));
  const mode = resolveChatGptWebModelMode(parsed.modelId, "high", caps);
  expect(() => checkChatGptWebTransport(compiled, parsed.modelId, mode, caps, "6", id)).toThrow("120,000-token six-part ceiling");
  parsed._compactionRequest = true;
  const compact = compileBiggerContextPrompt(parsed, caps, undefined, { multipartTransactionId: id });
  expect(compact.multipart?.parts.length).toBe(6);
  expect(compact.trimmedCompactionMessages).toBeGreaterThan(0);
  expect(checkChatGptWebTransport(compact, parsed.modelId, mode, caps, "6", id).estimatedInputTokens)
    .toBe(estimateCompiledChatGptWebInputTokens(compact, parsed.modelId, id));
}, 30_000);

test("the selected multipart transaction ID counts toward the GPT-6 Plus ceiling", () => {
  const caps = { ...capabilities, proAvailable: false, extraHighAvailable: false };
  const parsed = request("");
  parsed._chatgptModelFamily = "6";
  parsed.context.messages = [28_000, 28_000, 28_000, 26_265].map((words, timestamp) =>
    ({ role: "user", timestamp, content: "test ".repeat(words) }));
  const id = "ctx_b6088f32f1ca497eb6b50dfcab1abaca";
  const candidate = compileChatGptWebPrompt(parsed, caps, undefined, { experimentalMultipartParts: 2, multipartTransactionId: id });
  expect(estimateCompiledChatGptWebInputTokens(candidate, parsed.modelId)).toBeLessThan(120_000);
  expect(estimateCompiledChatGptWebInputTokens(candidate, parsed.modelId, id)).toBeGreaterThanOrEqual(120_000);
  expect(() => compileBiggerContextPrompt(parsed, caps, undefined, { multipartTransactionId: id })).toThrow("120,000-token six-part ceiling");
}, 30_000);

test("Pro compaction keeps all records across smaller uploads when two parts need Pro for staging (#1020)", () => {
  for (const [family, effort] of [["6", "max"], ["6.2", "high"]] as const) {
    const parsed = request("");
    parsed._chatgptModelFamily = family;
    parsed._compactionRequest = true;
    parsed.options.reasoning = effort;
    parsed.context.messages = Array.from({ length: 12 }, (_, i) => ({
      role: "user", content: `record ${i}\n` + " ".repeat(190_000), timestamp: i,
    }));
    const mode = resolveChatGptWebModelMode(parsed.modelId, effort, capabilities);
    const compiled = compileBiggerContextPrompt(parsed, capabilities);
    expect(compiled.multipart?.parts).toHaveLength(6);
    expect(compiled.trimmedCompactionMessages).toBeUndefined();
    expect(compiled.multipart!.parts.flatMap(part => JSON.parse(part).records).map(r => r.message.content))
      .toEqual(parsed.context.messages.map(r => r.content));
    expect(checkChatGptWebTransport(compiled, parsed.modelId, mode, capabilities, family).stagingMode.effort).toBe("low");
    expect(estimateChatGptWebUsage(parsed, {}, capabilities, true).inputTokens)
      .toBe(estimateCompiledChatGptWebInputTokens(compiled, parsed.modelId));
  }
}, 60_000);

test("compaction keeps a complete two-part plan for an indivisible record that needs Pro staging", () => {
  const parsed = request(" ".repeat(600_000));
  parsed._compactionRequest = true;
  parsed._chatgptModelFamily = "6";
  const compiled = compileBiggerContextPrompt(parsed, capabilities);
  expect(compiled.multipart?.parts).toHaveLength(2);
  expect(compiled.trimmedCompactionMessages).toBeUndefined();
  const messages = compiled.multipart!.parts.flatMap(part => JSON.parse(part).records);
  expect(messages.map(record => record.message.content)).toEqual(parsed.context.messages.map(record => record.content));
  const mode = resolveChatGptWebModelMode(parsed.modelId, "high", capabilities);
  expect(checkChatGptWebTransport(compiled, parsed.modelId, mode, capabilities, "6").stagingMode.effort).toBe("max");
  expect(() => resolveChatGptWebMultipartStagingMode(parsed.modelId, capabilities, 5000, 600_000, "6.2"))
    .toThrow("No ChatGPT effort available");
}, 30_000);
