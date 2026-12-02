import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  formatChatGptWebMultipartCommit,
  splitChatGptWebMultipartFinalPartFile,
} from "../src/adapters/chatgpt-web/prompt";

const transactionId = "ctx_" + "a".repeat(32);

test("large final multipart part moves to an attached file and keeps the manifest", () => {
  const payload = JSON.stringify({ version: 1, records: ["x".repeat(50_000)] });
  const multipart = { parts: [JSON.stringify({ r: 1 }), payload], commit: "TASK CONTRACT" };
  const inline = formatChatGptWebMultipartCommit(multipart, transactionId);
  const split = splitChatGptWebMultipartFinalPartFile(multipart, transactionId);
  expect(inline.length).toBeGreaterThan(50_000);
  expect(split.text.length).toBeLessThan(5_000);
  expect(split.text).not.toContain("xxxxxxxxxx");
  expect(split.text).toContain(split.file.name);
  expect(split.text).toContain("TASK CONTRACT");
  expect(split.text).toContain(createHash("sha256").update(payload).digest("hex"));
  expect(split.file.text).toContain(payload);
  expect(split.file.name).toMatch(/^codex_final_part--[a-f0-9]{16}\.txt$/);
});
