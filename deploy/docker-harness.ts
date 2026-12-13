import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../src/config";
import { resolveInteractionConnectorIdentities } from "../src/config";
import { createTunnelConfig, installTunnelClient } from "../src/tunnel";

const keyFile = "/data/mcp-runtime-key";

export function dockerHarnessOptions(env: Record<string, string | undefined>, codexToken?: string) {
  const flag = env.CHATGPT_WEB_MCP_HARNESS;
  if (flag === undefined || flag === "" || flag === "0") return undefined;
  if (flag !== "1") throw new Error("Set CHATGPT_WEB_MCP_HARNESS to 0 or 1.");
  if (!codexToken || codexToken.length < 32) {
    throw new Error("The full MCP harness requires a separate Codex gateway token.");
  }
  const tunnelId = env.CHATGPT_WEB_MCP_TUNNEL_ID ?? "";
  if (!/^tunnel_[a-f0-9]{32}$/.test(tunnelId)) {
    throw new Error("Set CHATGPT_WEB_MCP_TUNNEL_ID to the ID of a dedicated OpenAI tunnel.");
  }
  return { tunnelId };
}

export function validateRuntimeKey(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size < 1 || info.size > 64 * 1024
    || ![0o400, 0o600].includes(info.mode & 0o777) || info.uid !== process.getuid?.()) {
    throw new Error("Place the runtime key in a private file named mcp-runtime-key in appdata (owned by the container UID, mode 0400 or 0600).");
  }
}

// No full-mode setup command on the host: this config is runtime-only, leaving
// existing browser sign-in and the default Docker config intact.
export async function withDockerHarness(config: AppConfig, tunnelId: string, runtimeDir: string): Promise<AppConfig> {
  validateRuntimeKey(keyFile);
  const tunnel = createTunnelConfig({
    binaryPath: await installTunnelClient(),
    tunnelId,
    runtimeKeyFile: keyFile,
    alias: "codex-unraid",
    profileName: "codex-unraid",
  });
  return {
    ...config,
    ...resolveInteractionConnectorIdentities("automatic", "production", config, "Unraid"),
    mode: "full",
    runtimeCommand: [process.execPath, "/app/src/cli.ts"],
    autoApproveToolCalls: false,
    brokerSocketPath: join(runtimeDir, "turn-broker.sock"),
    tunnel: { ...tunnel, profileDir: join(runtimeDir, "profiles") },
  };
}
