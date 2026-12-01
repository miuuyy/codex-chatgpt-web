#!/usr/bin/env bun
import { createInterface } from "node:readline/promises";
import { timingSafeEqual } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { stdin, stdout } from "node:process";
import { getConfigDir, getConfigPath, loadConfig } from "./config";
import { extractChromeProfileSession } from "./chrome-session-extractor";
import {
  inspectLauncherBrowserHost,
  readLauncherBrowserHostDescriptor,
} from "./launcher-browser-host";
import {
  activateCodexIntegration,
  deactivateCodexIntegration,
  inspectCodexIntegration,
  readCodexSubagentProtocol,
  setCodexSubagentProtocol,
  uninstallCodexIntegration,
} from "./codex-integration";
import { formatDoctorReport, runDoctor } from "./doctor";
import { PerformanceClient } from "./performance-client";
import { startServer } from "./server";
import { assertServiceIdle, cancelActiveTurns, getServiceStatus, installService, interruptActiveTurn, restartService, startService, stopService, uninstallService } from "./service";
import { preflightSetup, setup, type SetupOptions } from "./setup";
import { VERSION } from "./version";

const HELP = `codex-chatgpt-web ${VERSION}

Microsoft 365 Copilot browser-backed models for the native Codex harness and OpenAI Responses API.

Usage:
  codex-chatgpt-web setup [options]
  codex-chatgpt-web doctor [--json]
  codex-chatgpt-web route <status|connect|disconnect>
  codex-chatgpt-web subagents <status|compatibility-v1|native>
  codex-chatgpt-web browser check
  codex-chatgpt-web performance start [--name NAME] [--json]
  codex-chatgpt-web performance stop [--json]
  codex-chatgpt-web performance status [--json]
  codex-chatgpt-web performance list [--json]
  codex-chatgpt-web performance get --session ID_OR_NAME [--json]
  codex-chatgpt-web serve
  codex-chatgpt-web service <status|install|start|restart|stop|cancel-turns>
  codex-chatgpt-web uninstall --yes

Setup options:
  --browser-only               Browser-backed multi-provider runtime (default)
  --port NUMBER                Loopback Responses port (default: 17841)
  --chrome PATH                Google Chrome/Chromium executable used when running outside the launcher
  --browser-host-descriptor PATH
                               Use the embedded launcher browser described by this owner-only file
  --replace-codex-route        Reversibly replace existing Responses or Voice route settings
  --subagent-protocol MODE     compatibility-v1 (default) or native (advanced)
  --restart-service            Explicitly restart this project's daemon after an update
  --auto-approve-tool-calls    Opt in to per-call browser clicks on "Allow once" prompts
  --bigger-context             Enable experimental adaptive 1/2/6-message context
  --fresh-conversation         Start each automatic turn in a fresh browser chat
  --retained-conversation      Reuse the browser chat between turns (default)
  --saved-chats                Keep conversations saved in history
  --temporary-chats            Use fresh/temporary chats (default)
  --skill-attachments         Experimental selected skills as text attachments
  --inline-skills             Keep selected skills inline (default)
  --standard-context           Disable experimental multi-message context
  --acknowledge-unofficial     Accept the one-time unofficial-browser-automation notice

Global:
  --home PATH                  Override ~/.codex-chatgpt-web
  -h, --help
  -v, --version
`;

function takeOption(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  args.splice(index, 2);
  return value;
}

function takeFlag(args: string[], name: string): boolean {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

async function confirm(question: string): Promise<boolean> {
  if (!stdin.isTTY || !stdout.isTTY) return false;
  const reader = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await reader.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    reader.close();
  }
}

function assertNoArgs(args: string[]): void {
  if (args.length > 0) throw new Error(`Unknown arguments: ${args.join(" ")}`);
}

function authorizeLauncherControl(operation: string): void {
  const descriptorPath = process.env.CODEX_CHATGPT_WEB_BROWSER_HOST_DESCRIPTOR?.trim();
  const supplied = process.env.CODEX_WEB_GPT_LAUNCHER_CONTROL_TOKEN?.trim();
  delete process.env.CODEX_WEB_GPT_LAUNCHER_CONTROL_TOKEN;
  if (!descriptorPath || !supplied) {
    throw new Error(`Launcher-controlled ${operation} requires a live launcher authorization`);
  }
  const descriptor = readLauncherBrowserHostDescriptor(descriptorPath);
  const expectedBytes = Buffer.from(descriptor.control.token);
  const suppliedBytes = Buffer.from(supplied);
  if (expectedBytes.length !== suppliedBytes.length || !timingSafeEqual(expectedBytes, suppliedBytes)) {
    throw new Error(`Launcher-controlled ${operation} authorization is invalid`);
  }
}

async function setupCommand(args: string[]): Promise<void> {
  const preflightOnly = takeFlag(args, "--preflight-only");
  takeFlag(args, "--browser-only");
  const full = takeFlag(args, "--full");
  if (full) {
    stdout.write("Ignoring deprecated --full: the legacy MCP/Tunnel harness has been removed.\n");
  }
  const portRaw = takeOption(args, "--port");
  let acknowledged = takeFlag(args, "--acknowledge-unofficial");
  const options: SetupOptions = {
    mode: "browser-only",
    ...(portRaw ? { port: Number(portRaw) } : {}),
  };
  const connectorNameSuffix = takeOption(args, "--connector-name-suffix");
  if (connectorNameSuffix !== undefined) options.connectorNameSuffix = connectorNameSuffix;
  const subagentProtocol = takeOption(args, "--subagent-protocol");
  if (subagentProtocol !== undefined) {
    if (subagentProtocol !== "compatibility-v1" && subagentProtocol !== "native") {
      throw new Error("--subagent-protocol must be compatibility-v1 or native");
    }
    options.subagentProtocol = subagentProtocol;
  }
  const chrome = takeOption(args, "--chrome");
  const browserHostDescriptorPath = takeOption(args, "--browser-host-descriptor");
  if (chrome) options.chromeExecutablePath = chrome;
  if (browserHostDescriptorPath) options.browserHostDescriptorPath = browserHostDescriptorPath;
  takeFlag(args, "--refresh-account-capabilities");
  options.autoApproveToolCalls = takeFlag(args, "--auto-approve-tool-calls");
  const skillAttachments = takeFlag(args, "--skill-attachments");
  const inlineSkills = takeFlag(args, "--inline-skills");
  if (skillAttachments && inlineSkills) throw new Error("Choose --skill-attachments or --inline-skills");
  const savedChats = takeFlag(args, "--saved-chats");
  const temporaryChats = takeFlag(args, "--temporary-chats");
  if (savedChats && temporaryChats) throw new Error("Choose --saved-chats or --temporary-chats");
  if (savedChats || temporaryChats) options.useSavedChats = savedChats;
  const freshConversation = takeFlag(args, "--fresh-conversation");
  const retainedConversation = takeFlag(args, "--retained-conversation");
  if (freshConversation && retainedConversation) {
    throw new Error("Choose --fresh-conversation or --retained-conversation");
  }
  if (freshConversation || retainedConversation) options.experimentalFreshConversationPerTurn = freshConversation;
  const biggerContext = takeFlag(args, "--bigger-context");
  const standardContext = takeFlag(args, "--standard-context");
  if (biggerContext && standardContext) {
    throw new Error("Choose at most one context mode: --bigger-context or --standard-context");
  }
  if (biggerContext || standardContext) options.experimentalBiggerContext = biggerContext;
  if (skillAttachments || inlineSkills) options.experimentalSkillAttachments = skillAttachments;
  options.replaceCodexRoute = takeFlag(args, "--replace-codex-route");
  options.restartService = takeFlag(args, "--restart-service");
  assertNoArgs(args);

  if (!acknowledged) {
    stdout.write(
      "This is independent, unofficial software. It automates your ChatGPT web session, can break when the UI changes, "
      + "and must not be used to evade usage limits or access controls.\n",
    );
    acknowledged = await confirm("Continue and store this acknowledgement?");
  }
  if (!acknowledged) throw new Error("Setup cancelled: acknowledgement was not provided");
  options.acknowledgedUnofficial = true;

  if (preflightOnly) {
    preflightSetup(options);
    stdout.write("Setup preflight complete.\n");
    return;
  }

  if (options.useSavedChats === undefined && stdin.isTTY && stdout.isTTY) {
    options.useSavedChats = await confirm("Bật lưu cuộc trò chuyện trong lịch sử ChatGPT (Saved Chats) để map đúng đoạn chat cũ thay vì cuộc trò chuyện tạm thời?");
  }

  const result = await setup(options);
  stdout.write(`Setup complete: ${result.mode}\n`);
  stdout.write(`Config: ${result.configPath}\n`);
  stdout.write(`Chat mode: ${options.useSavedChats ? "Saved chats (lưu lịch sử và map đúng đoạn chat cũ)" : "Temporary chats (cuộc trò chuyện tạm thời)"}\n`);
  stdout.write("Restart the Codex app once so its native model catalog refreshes through the installed route.\n");
}

async function doctorCommand(args: string[]): Promise<void> {
  const json = takeFlag(args, "--json");
  assertNoArgs(args);
  const report = await runDoctor();
  stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctorReport(report));
  if (!report.ok) process.exitCode = 1;
}

async function routeCommand(args: string[]): Promise<void> {
  const action = args.shift() ?? "status";
  assertNoArgs(args);
  const result = action === "status"
    ? (() => {
        const status = inspectCodexIntegration();
        return {
          installed: status.installed,
          active: status.active,
          ...(status.routeUrl ? { routeUrl: status.routeUrl } : {}),
          errors: status.errors,
        };
      })()
    : action === "connect"
      ? activateCodexIntegration()
      : action === "disconnect"
        ? deactivateCodexIntegration()
        : undefined;
  if (!result) throw new Error(`Unknown route action: ${action}`);
  stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if ("changed" in result && result.changed) {
    process.stderr.write("Fully restart Codex to apply the route change.\n");
  }
}

async function subagentsCommand(args: string[]): Promise<void> {
  const action = args.shift() ?? "status";
  assertNoArgs(args);
  const config = loadConfig();
  if (action === "status") {
    const integration = inspectCodexIntegration();
    stdout.write(`${JSON.stringify({
      protocol: readCodexSubagentProtocol(config.subagentProtocol),
      installed: integration.installed,
      active: integration.active,
    }, null, 2)}\n`);
    return;
  }
  if (action !== "compatibility-v1" && action !== "native") {
    throw new Error("Subagent protocol must be one of: status, compatibility-v1, native");
  }
  const journal = setCodexSubagentProtocol(config, action);
  stdout.write(`${JSON.stringify({
    protocol: journal.installed.subagent_protocol,
    codexRestartRequired: true,
    launcherRestartRequired: true,
  }, null, 2)}\n`);
}

async function performanceCommand(args: string[]): Promise<void> {
  const action = args.shift() ?? "status";
  const json = takeFlag(args, "--json");
  const client = new PerformanceClient();
  const printJson = (value: unknown) => stdout.write(`${JSON.stringify(value, null, 2)}\n`);

  if (action === "start" || action === "stop") {
    const name = action === "start" ? takeOption(args, "--name") : undefined;
    assertNoArgs(args);
    const result = action === "start" ? await client.start(name) : await client.stop();
    if (json) {
      printJson(result);
    } else if (action === "start") {
      stdout.write(`Recording active: ${result.activeSession?.name ?? result.recordingId}\n`);
      stdout.write(`Session ID: ${result.recordingId}\n`);
    } else {
      stdout.write("Recording stopped; no active recording.\n");
      if (result.session) {
        stdout.write(`Session: ${result.session.name} (${result.session.id})\n`);
        stdout.write(`Samples: ${result.session.sampleCount}, turns: ${result.session.turnCount}, tab events: ${result.session.tabEventCount}\n`);
      }
    }
    if (result.storageError) {
      process.stderr.write("Warning: performance history storage error; check recording status.\n");
      process.exitCode = 1;
    }
    return;
  }

  if (action === "status") {
    assertNoArgs(args);
    const result = await client.status();
    if (json) {
      printJson(result);
    } else {
      stdout.write(result.recordingId ? "Recording: active\n" : "Recording: inactive\n");
      if (result.activeSession) {
        stdout.write(`Session: ${result.activeSession.name} (${result.activeSession.id})\n`);
        stdout.write(`Samples: ${result.activeSession.sampleCount}, turns: ${result.activeSession.turnCount}, tab events: ${result.activeSession.tabEventCount}\n`);
      }
      stdout.write(`Storage: ${result.storageError ? "error" : "ok"}\n`);
    }
    return;
  }

  if (action === "list") {
    assertNoArgs(args);
    const result = await client.list();
    if (json) {
      printJson(result);
    } else if (result.sessions.length === 0) {
      stdout.write("No performance recordings.\n");
    } else {
      for (const session of result.sessions) {
        const state = session.id === result.recordingId
          ? "active"
          : session.interrupted ? "interrupted" : "stopped";
        stdout.write(`${session.id}\t${state}\t${session.name}\t${session.turnCount} turns\t${session.sampleCount} samples\n`);
      }
    }
    return;
  }

  if (action === "get") {
    const selector = takeOption(args, "--session");
    assertNoArgs(args);
    if (!selector) throw new Error("performance get requires --session ID_OR_NAME");
    printJson(await client.get(selector));
    return;
  }

  throw new Error("Performance command must be: start, stop, status, list, or get");
}

async function serviceCommand(args: string[]): Promise<void> {
  const action = args.shift() ?? "status";
  assertNoArgs(args);
  const config = action === "status" ? undefined : loadConfig();
  if (action === "cancel-turns") {
    stdout.write(`${JSON.stringify(await cancelActiveTurns(config!), null, 2)}\n`);
    return;
  }
  const status = action === "status" ? getServiceStatus()
    : action === "install" ? installService(config!)
      : action === "start" ? startService()
        : action === "restart" ? await restartService(config!)
          : action === "stop" ? await stopService(config!)
            : undefined;
  if (!status) throw new Error(`Unknown service action: ${action}`);
  stdout.write(`${JSON.stringify(status, null, 2)}\n`);
}

async function interruptHookCommand(args: string[]): Promise<void> {
  assertNoArgs(args);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > 32 * 1024) throw new Error("Codex Interrupt hook payload is too large");
    chunks.push(buffer);
  }
  let payload: { hook_event_name?: unknown; session_id?: unknown; turn_id?: unknown };
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Codex Interrupt hook payload is not valid JSON");
  }
  const threadId = typeof payload.session_id === "string" ? payload.session_id.trim() : "";
  const turnId = typeof payload.turn_id === "string" ? payload.turn_id.trim() : "";
  if (payload.hook_event_name !== "Interrupt"
    || !/^[A-Za-z0-9_-]{6,128}$/.test(threadId)
    || !/^[A-Za-z0-9_-]{6,128}$/.test(turnId)) {
    throw new Error("Codex Interrupt hook payload has no valid session_id or turn_id");
  }
  await interruptActiveTurn(loadConfig(), { threadId, turnId });
}

async function uninstallCommand(args: string[]): Promise<void> {
  const yes = takeFlag(args, "--yes");
  const keepData = takeFlag(args, "--keep-data");
  const launcherControl = takeFlag(args, "--launcher-control");
  assertNoArgs(args);
  if (launcherControl) authorizeLauncherControl("uninstall");
  if (!yes && !await confirm("Restore Codex config, stop services, and remove this installation?")) {
    throw new Error("Uninstall cancelled");
  }
  const config = existsSync(getConfigPath()) ? loadConfig() : undefined;
  if (config?.browserHost === "launcher" && !launcherControl) {
    throw new Error(
      "Launcher-owned integration must be removed from Codex Web GPT Settings so the active runtime can be drained safely.",
    );
  }
  if (!config && process.platform === "darwin" && getServiceStatus().installed) {
    throw new Error("Service exists but configuration is missing; refusing an unverifiable uninstall");
  }
  const launcherRuntimeStopped = config?.browserHost === "launcher" && launcherControl;
  if (config && process.platform === "darwin" && !launcherRuntimeStopped) await assertServiceIdle(config);
  if (config && process.platform === "darwin" && !launcherRuntimeStopped) await uninstallService(config);
  uninstallCodexIntegration();
  if (!keepData) rmSync(getConfigDir(), { recursive: true, force: true });
  stdout.write(keepData ? "Uninstalled; private application data was preserved.\n" : "Uninstalled and removed private application data.\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const home = takeOption(args, "--home");
  if (home) process.env.CODEX_CHATGPT_WEB_HOME = home;
  if (takeFlag(args, "--help") || takeFlag(args, "-h")) {
    stdout.write(HELP);
    return;
  }
  if (takeFlag(args, "--version") || takeFlag(args, "-v")) {
    stdout.write(`${VERSION}\n`);
    return;
  }
  const command = args.shift() ?? "help";
  if (command === "help") stdout.write(HELP);
  else if (command === "setup") await setupCommand(args);
  else if (command === "doctor" || command === "status") await doctorCommand(args);
  else if (command === "route") await routeCommand(args);
  else if (command === "subagents") await subagentsCommand(args);
  else if (command === "performance") await performanceCommand(args);
  else if (command === "browser") {
    const action = args.shift();
    if (action === "extract-chrome-session") {
      const profileDir = takeOption(args, "--profile-dir");
      const targetUrl = takeOption(args, "--target-url");
      const providerId = takeOption(args, "--provider");
      const chromePath = takeOption(args, "--chrome");
      takeFlag(args, "--json");
      assertNoArgs(args);
      if (!profileDir || !targetUrl) {
        throw new Error("browser extract-chrome-session requires --profile-dir and --target-url");
      }
      const extracted = await extractChromeProfileSession({
        profileDir,
        targetUrl,
        ...(providerId ? { providerId } : {}),
        ...(chromePath ? { chromeExecutablePath: chromePath } : {}),
      });
      stdout.write(`${JSON.stringify(extracted)}\n`);
      return;
    }
    assertNoArgs(args);
    if (action !== "check") throw new Error("Browser command must be: browser check");
    const config = loadConfig();
    if (config.browserHost === "launcher") {
      await inspectLauncherBrowserHost(config.browserHostDescriptorPath!);
      stdout.write("Playwright can reach the authenticated Web provider surface embedded in the launcher.\n");
    } else {
      if (!existsSync(config.chromeExecutablePath)) {
        throw new Error(`Chrome executable is missing: ${config.chromeExecutablePath}`);
      }
      stdout.write(`Configured Chrome executable is present: ${config.chromeExecutablePath}\n`);
    }
  } else if (command === "serve") {
    assertNoArgs(args);
    const config = loadConfig();
    const server = startServer(config);
    stdout.write(`codex-chatgpt-web ${VERSION} listening on http://${config.host}:${server.port}/v1 (${config.mode})\n`);
    await new Promise<void>(() => {});
  } else if (command === "service") await serviceCommand(args);
  else if (command === "hook") {
    const action = args.shift();
    if (action !== "interrupt") throw new Error("Hook command must be: hook interrupt");
    await interruptHookCommand(args);
  }
  else if (command === "uninstall") await uninstallCommand(args);
  else throw new Error(`Unknown command: ${command}\n\n${HELP}`);
}

main().catch(error => {
  process.stderr.write(`codex-chatgpt-web: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
