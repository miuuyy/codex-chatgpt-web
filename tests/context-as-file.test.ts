import { expect, test } from "bun:test";
import { parseRequest } from "../src/responses/parser";
import { compileChatGptWebPrompt } from "../src/adapters/chatgpt-web/prompt";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import { chatGptPromptFilePayloads } from "../src/adapters/chatgpt-web/browser-worker";
import { validateSkillFiles } from "../src/adapters/chatgpt-web/skill-attachments";

const capabilities = { localToolsEnabled: true, solAvailable: true, extraHighAvailable: true, proAvailable: true };
const token = "turn_12345678901234567890123456789012";
const parse = (message: string) => parseRequest({
  model: CHATGPT_WEB_MODEL_ID,
  input: [{ role: "user", content: [{ type: "input_text", text: message }] }],
  reasoning: { effort: "high" },
});

test("context-as-file moves the context envelope into one attached text file", () => {
  const body = "needle ".repeat(5000);
  const compiled = compileChatGptWebPrompt(parse(body), capabilities, token, { experimentalContextAsFile: true });
  expect(compiled.skillFiles).toHaveLength(1);
  expect(compiled.text).not.toContain("needle");
  expect(compiled.text).not.toContain("<codex_context_json>\n");
  expect(compiled.text).toContain(compiled.skillFiles![0]!.name);
  expect(compiled.turnToken).toBe(token);
  validateSkillFiles(compiled.skillFiles);
  const [file] = chatGptPromptFilePayloads(compiled);
  expect(file!.name).toMatch(/^codex_context--[a-f0-9]{16}\.txt$/);
  expect(file!.buffer.toString("utf8")).toContain("needle");
  expect(file!.buffer.toString("utf8")).toContain("<codex_context_json>");
});

test("context stays inline by default", () => {
  const compiled = compileChatGptWebPrompt(parse("hello inline"), capabilities, token);
  expect(compiled.skillFiles).toBeUndefined();
  expect(compiled.text).toContain("hello inline");
});
