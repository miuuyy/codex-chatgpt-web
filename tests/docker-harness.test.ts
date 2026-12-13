import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerHarnessOptions, validateRuntimeKey } from "../deploy/docker-harness";

const token = "x".repeat(32);
const tunnelId = "tunnel_" + "a".repeat(32);

test("Docker MCP harness is opt-in and requires a dedicated tunnel and Codex token", () => {
  expect(dockerHarnessOptions({})).toBeUndefined();
  expect(dockerHarnessOptions({ CHATGPT_WEB_MCP_HARNESS: "0", CHATGPT_WEB_MCP_TUNNEL_ID: "bad" })).toBeUndefined();
  expect(() => dockerHarnessOptions({ CHATGPT_WEB_MCP_HARNESS: "true" })).toThrow("0 or 1");
  const on = { CHATGPT_WEB_MCP_HARNESS: "1", CHATGPT_WEB_MCP_TUNNEL_ID: tunnelId };
  expect(() => dockerHarnessOptions(on)).toThrow("Codex gateway token");
  expect(() => dockerHarnessOptions({ CHATGPT_WEB_MCP_HARNESS: "1" }, token)).toThrow("CHATGPT_WEB_MCP_TUNNEL_ID");
  expect(dockerHarnessOptions(on, token)).toEqual({ tunnelId });
});

test.skipIf(process.platform === "win32")("Docker runtime key must be a nonempty, owner-only real file", () => {
  const root = mkdtempSync(join(tmpdir(), "docker-mcp-test-"));
  try {
    const key = join(root, "key");
    expect(() => validateRuntimeKey(key)).toThrow("private file");
    writeFileSync(key, "", { mode: 0o600 });
    expect(() => validateRuntimeKey(key)).toThrow("private file");
    writeFileSync(key, "example");
    expect(() => validateRuntimeKey(key)).not.toThrow();
    chmodSync(key, 0o644);
    expect(() => validateRuntimeKey(key)).toThrow("private file");
    chmodSync(key, 0o400);
    const symlink = join(root, "link");
    symlinkSync(key, symlink);
    expect(() => validateRuntimeKey(symlink)).toThrow("private file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
