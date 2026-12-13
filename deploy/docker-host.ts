import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { browserLoginStateExists, camofoxLoginStateExists, loginToChatGpt } from "../src/browser-login";
import { defaultConfig, getConfigPath, loadConfig, saveConfig, type AppConfig } from "../src/config";
import { TurnBroker, closeTurnBrokers } from "../src/adapters/chatgpt-web/turn-broker";
import { connectTunnel, stopTunnel, waitForTunnelReady } from "../src/tunnel";
import { dockerHarnessOptions, withDockerHarness } from "./docker-harness";
import { startServer } from "../src/server";
import { dockerBrowserSettings, dockerLoginAction } from "./operator-settings";
import { gatewayRequest } from "./gateway";

function configForContainer(): AppConfig {
  const existing = existsSync(getConfigPath()) ? loadConfig() : defaultConfig("browser-only");
  if (existing.mode !== "browser-only" || existing.browserInteractionMode !== "automatic") {
    throw new Error("Use a fresh Docker-only appdata directory; do not mount a desktop launcher config");
  }
  const camofoxUrl = process.env.CAMOFOX_URL?.trim() || process.env.CHATGPT_WEB_CAMOFOX_URL?.trim();
  if (existing.browserHost === "camofox" || camofoxUrl) {
    return { ...existing, browserHost: "camofox", camofoxUrl: existing.camofoxUrl ?? camofoxUrl,
      headed: true, chromeExecutablePath: "/app/deploy/chromium.sh" };
  }
  if (existing.browserHost !== "managed-chrome") {
    throw new Error("Use a fresh Docker-only appdata directory; do not mount a desktop launcher config");
  }
  return { ...existing, chromeExecutablePath: "/app/deploy/chromium.sh", headed: dockerBrowserSettings(process.env, "managed-chrome").headed };
}

async function interactiveLogin(config: ReturnType<typeof configForContainer>) {
  const result = await loginToChatGpt(config);
  saveConfig({ ...config, solAvailable: result.solAvailable,
    extraHighAvailable: result.extraHighAvailable, proAvailable: result.proAvailable });
  console.log("Verified browser login and saved account capabilities.");
}

if (import.meta.main) {
  let config = configForContainer();
  if (process.argv.includes("--login")) {
    await interactiveLogin(config);
  } else {
    const compatToken = process.env.CHATGPT_WEB_COMPAT_TOKEN ?? "";
    const codexToken = process.env.CHATGPT_WEB_CODEX_TOKEN || undefined;
    if (compatToken.length < 32 || (codexToken !== undefined && (codexToken.length < 32 || codexToken === compatToken))) {
      throw new Error("Set a random compatibility token of 32+ characters; optional Codex token must be equally strong and different.");
    }
    const browserHost = config.browserHost === "camofox" ? "camofox" : "managed-chrome";
    const camofox = browserHost === "camofox";
    const consoleEnabled = dockerBrowserSettings(process.env, browserHost).consoleEnabled;
    const stateVerified = camofox
      ? await camofoxLoginStateExists(config)
      : browserLoginStateExists(config);
    const login = camofox
      ? stateVerified ? "serve" : consoleEnabled ? "bootstrap" : "stop"
      : dockerLoginAction(consoleEnabled, existsSync(getConfigPath()), existsSync(config.storageStatePath), stateVerified);
    if (login === "bootstrap") {
      console.info("First-run sign-in: open the private operator console, sign in to ChatGPT, then wait for the bridge to start. The API stays offline until login is verified.");
      await interactiveLogin(config);
      config = configForContainer();
    }
    if (login === "stop" || !(camofox ? await camofoxLoginStateExists(config) : browserLoginStateExists(config))) {
      throw new Error("Complete interactive browser sign-in before starting the API service.");
    }
    const harness = dockerHarnessOptions(process.env, codexToken);
    // Unraid appdata may sit on a user share that does not support Unix sockets.
    const runtimeDir = harness ? mkdtempSync("/tmp/codex-unraid-") : undefined;
    let runtime = config;
    let bridge: ReturnType<typeof startServer> | undefined;
    let gateway: ReturnType<typeof Bun.serve> | undefined;
    let tunnelAttempted = false;
    let signalled = false;
    try {
      if (harness && runtimeDir) {
        runtime = await withDockerHarness(config, harness.tunnelId, runtimeDir);
        await TurnBroker.forSocket(runtime.brokerSocketPath).listen();
        tunnelAttempted = true;
        connectTunnel(runtime);
        const status = await waitForTunnelReady(runtime);
        if (!status.ok) throw new Error("The Codex MCP tunnel did not become ready. Check the tunnel ID and runtime key.");
        console.log("Codex MCP tunnel ready. Use the Codex Unraid connector in ChatGPT.");
      }
      bridge = startServer(runtime);
      const upstream = `http://127.0.0.1:${bridge.port}`;
      gateway = Bun.serve({
        hostname: "0.0.0.0", port: 17842, idleTimeout: 0,
        fetch: req => gatewayRequest(req, { upstream, compatToken, codexToken }),
      });
      console.log(`Private-network gateway listening on container port ${gateway.port}.`);
      await new Promise<void>(resolve => {
        const stop = () => { signalled = true; resolve(); };
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
      });
    } finally {
      try {
        await gateway?.stop(true);
        // The upstream listener already handles normal signal-driven shutdown.
        if (!signalled) {
          await bridge?.stop(true);
          if (harness) await closeTurnBrokers();
        }
      } finally {
        try {
          if (tunnelAttempted) stopTunnel(runtime);
        } finally {
          if (runtimeDir) rmSync(runtimeDir, { recursive: true, force: true });
        }
      }
    }
  }
}
