const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { packagedRuntimePaths } = require("../electron/runtime-command.cjs");
const { linuxDesktopEntry, requireAutostartState } = require("../electron/autostart.cjs");
const {
  MAX_RESTARTS_PER_WINDOW,
  RuntimeSupervisor,
  managedTunnelConnectArgs,
  validateConfig,
} = require("../electron/runtime-supervisor.cjs");

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

async function localHealthServer(statusForPath = () => 200, bodyForPath = () => "ok") {
  const server = http.createServer((request, response) => {
    response.writeHead(statusForPath(request.url || "/"));
    response.end(bodyForPath(request.url || "/"));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

function launcherConfig(descriptorPath, overrides = {}) {
  const root = path.dirname(descriptorPath);
  return {
    version: 3,
    releaseVersion: "0.2.0",
    mode: "browser-only",
    host: "127.0.0.1",
    port: 17841,
    contextWindow: 256_000,
    appName: "Codex Native",
    browserHost: "launcher",
    browserHostDescriptorPath: descriptorPath,
    chromeExecutablePath: process.execPath,
    storageStatePath: path.join(root, "storage-state.json"),
    brokerSocketPath: process.platform === "win32"
      ? "\\\\.\\pipe\\codex-chatgpt-web-runtime-supervisor-test"
      : path.join(root, "turn-broker.sock"),
    headed: true,
    extraHighAvailable: true, proAvailable: true,
    autoApproveToolCalls: false,
    controlToken: "runtime-supervisor-control-token-0123456789abcdef",
    runtimeCommand: [process.execPath],
    ...overrides,
  };
}

test("packaged runtime paths are native on Windows and Unix", () => {
  const windows = packagedRuntimePaths("C:\\Program Files\\Codex\\resources", "win32");
  assert.equal(path.basename(windows.executable), "bun.exe");
  assert.equal(path.basename(windows.entrypoint), "cli.js");

  const linux = packagedRuntimePaths("/opt/codex/resources", "linux");
  assert.equal(path.basename(linux.executable), "bun");
  assert.equal(path.basename(linux.entrypoint), "cli.js");
});

test("Linux autostart launches the durable AppImage invisibly", () => {
  const entry = linuxDesktopEntry(
    { getPath: () => "/tmp/transient-electron" },
    "/home/example/Applications/Codex Web GPT.AppImage",
  );
  assert.match(
    entry,
    /^Exec="\/home\/example\/Applications\/Codex Web GPT\.AppImage" --hidden$/m,
  );
  assert.doesNotMatch(entry, /APPIMAGE_EXTRACT_AND_RUN/);
  assert.match(entry, /^Terminal=false$/m);
  assert.match(entry, /^X-GNOME-Autostart-enabled=true$/m);
});

test("Linux autostart escapes desktop-entry field codes in executable paths", () => {
  const entry = linuxDesktopEntry(
    { getPath: () => "/tmp/transient-electron" },
    "/home/example/100% ready/Codex Web GPT.AppImage",
  );
  assert.match(entry, /"\/home\/example\/100%% ready\/Codex Web GPT\.AppImage" --hidden/);
});

test("Linux autostart follows the stable installer wrapper across app updates", () => {
  const previous = process.env.CODEX_WEB_GPT_LAUNCHER_EXECUTABLE;
  process.env.CODEX_WEB_GPT_LAUNCHER_EXECUTABLE = "/home/example/.local/bin/codex-web-gpt";
  try {
    const entry = linuxDesktopEntry({ getPath: () => "/tmp/versioned-appimage-mount" });
    assert.match(entry, /"\/home\/example\/\.local\/bin\/codex-web-gpt" --hidden/);
  } finally {
    if (previous === undefined) delete process.env.CODEX_WEB_GPT_LAUNCHER_EXECUTABLE;
    else process.env.CODEX_WEB_GPT_LAUNCHER_EXECUTABLE = previous;
  }
});

test("launcher autostart fails explicitly when the operating system rejects the requested state", () => {
  assert.deepEqual(
    requireAutostartState({ supported: true, enabled: true }, true),
    { supported: true, enabled: true },
  );
  assert.throws(
    () => requireAutostartState({ supported: true, enabled: false }, true),
    /did not enable launcher autostart/,
  );
});

test("launcher runtime ownership rejects a different browser descriptor", () => {
  assert.throws(
    () => validateConfig(launcherConfig("/one/launcher.json"), "/two/launcher.json"),
    /different launcher browser host/,
  );
});

test("launcher runtime ownership cannot cross production and DEV profiles", () => {
  const descriptorPath = path.join(os.tmpdir(), "launcher.json");
  const production = { ...launcherConfig(descriptorPath), solAvailable: true };
  const development = { ...production, purpose: "dev-harness" };
  assert.equal(validateConfig(production, descriptorPath, process.platform, "production"), production);
  assert.equal(validateConfig(development, descriptorPath, process.platform, "development"), development);
  assert.throws(
    () => validateConfig(development, descriptorPath, process.platform, "production"),
    /Production launcher refuses a DEV harness/,
  );
  assert.throws(
    () => validateConfig(production, descriptorPath, process.platform, "development"),
    /DEV launcher refuses a configuration/,
  );
  assert.throws(
    () => validateConfig({ ...production, subagentProtocol: "v0" }, descriptorPath),
    /invalid subagent protocol/,
  );
  assert.throws(
    () => validateConfig({ ...production, stallTimeoutSec: 0 }, descriptorPath),
    /invalid stallTimeoutSec/,
  );
  assert.equal(
    validateConfig({ ...production, stallTimeoutSec: 900 }, descriptorPath).stallTimeoutSec,
    900,
  );
  for (const enabled of [false, true]) {
    for (const browserInteractionMode of ["automatic", "manual"]) {
      assert.equal(validateConfig({ ...production, browserInteractionMode,
        experimentalFreshConversationPerTurn: enabled }, descriptorPath).experimentalFreshConversationPerTurn, enabled);
    }
  }
  for (const invalid of ["true", 1, null]) {
    assert.throws(() => validateConfig({ ...production,
      experimentalFreshConversationPerTurn: invalid }, descriptorPath), /invalid experimentalFreshConversationPerTurn/);
  }
});

test("DEV runtime supervision ignores launcher version mismatch and starts only the isolated MCP tunnel", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-dev-tunnel-supervisor-"));
  const descriptorPath = path.join(root, "runtime", "launcher-browser.json");
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
  const config = launcherConfig(descriptorPath, {
    releaseVersion: "9.9.9",
    purpose: "dev-harness",
    mode: "full",
    appName: "Codex Native2 DEV",
    tunnel: {
      binaryPath: path.join(root, "bin", "tunnel-client"),
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile: path.join(root, "secrets", "runtime.key"),
      profileDir: path.join(root, "tunnel", "profiles"),
      profileName: "codex-chatgpt-web-dev",
      alias: "codex-chatgpt-web-dev",
    },
  });
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify(config)}\n`);
  let daemonStarts = 0;
  let proxyProbes = 0;
  let tunnelStarts = 0;
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: descriptorPath,
    launcherProfile: "development",
  });
  supervisor.proxyHealth = async () => {
    proxyProbes += 1;
    return false;
  };
  supervisor.startTunnel = async () => {
    tunnelStarts += 1;
    supervisor.tunnel = { pid: 123_456_789, exitCode: null, signalCode: null, managed: true };
  };
  supervisor.startDaemon = async () => {
    daemonStarts += 1;
  };
  supervisor.tunnelHealth = async () => true;
  try {
    const runtime = await supervisor.startConfigured();
    assert.equal(runtime.status, "ready");
    assert.equal(runtime.daemonPid, undefined);
    assert.equal(runtime.tunnelPid, 123_456_789);
    assert.equal(tunnelStarts, 1);
    assert.equal(daemonStarts, 0);
    assert.equal(proxyProbes, 0);
    assert.equal(await supervisor.ownedRuntimeReady(config), true);
    const state = JSON.parse(fs.readFileSync(supervisor.statePath, "utf8"));
    assert.equal(state.daemonPid, null);
    assert.equal(state.tunnelPid, 123_456_789);
  } finally {
    supervisor.tunnel = null;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher runtime validation rejects a relative full-mode executable before spawn", () => {
  const descriptorPath = path.join(os.tmpdir(), "launcher.json");
  assert.throws(() => validateConfig(launcherConfig(descriptorPath, {
    mode: "full",
    tunnel: {
      binaryPath: "tunnel-client",
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile: path.join(os.tmpdir(), "runtime.key"),
      profileDir: path.join(os.tmpdir(), "profiles"),
      profileName: "codex-chatgpt-web",
      alias: "codex-chatgpt-web",
    },
  }), descriptorPath), /absolute tunnel\.binaryPath/);
});

test("launcher runtime validation accepts native Windows paths and a named pipe", () => {
  const descriptorPath = "C:\\Users\\Example\\AppData\\Local\\Codex Web GPT\\launcher-browser.json";
  const config = {
    version: 3,
    releaseVersion: "0.2.0",
    mode: "browser-only",
    host: "127.0.0.1",
    port: 17841,
    contextWindow: 256_000,
    appName: "Codex Native",
    browserHost: "launcher",
    browserHostDescriptorPath: descriptorPath.toLowerCase(),
    chromeExecutablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    storageStatePath: "C:\\Users\\Example\\AppData\\Local\\Codex Web GPT\\storage-state.json",
    brokerSocketPath: "\\\\.\\pipe\\codex-chatgpt-web-runtime-supervisor-test",
    headed: true,
    solAvailable: true,
    extraHighAvailable: true, proAvailable: true,
    autoApproveToolCalls: false,
    controlToken: "runtime-supervisor-control-token-0123456789abcdef",
    runtimeCommand: ["C:\\Users\\Example\\.codex-chatgpt-web\\runtime\\bun.exe"],
  };
  assert.equal(validateConfig(config, descriptorPath, "win32"), config);
});

test("launcher delegates long-lived tunnel supervision to native runtimes connect", () => {
  const config = launcherConfig("C:\\Users\\Example\\.codex-chatgpt-web\\runtime\\launcher-browser.json", {
    mode: "full",
    runtimeCommand: [
      "C:\\Users\\Example\\.codex-chatgpt-web\\versions\\0.2.0-win32-x64\\runtime\\bun.exe",
      "C:\\Users\\Example\\.codex-chatgpt-web\\versions\\0.2.0-win32-x64\\app\\cli.js",
    ],
    brokerSocketPath: "\\\\.\\pipe\\codex-chatgpt-web-example",
    tunnel: {
      binaryPath: "C:\\Users\\Example\\.codex-chatgpt-web\\bin\\tunnel-client.exe",
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile: "C:\\Users\\Example\\.codex-chatgpt-web\\secrets\\tunnel-runtime.key",
      profileDir: "C:\\Users\\Example\\.codex-chatgpt-web\\tunnel\\profiles",
      profileName: "codex-chatgpt-web",
      alias: "codex-chatgpt-web",
    },
  });
  const invocation = {
    executable: "C:\\Program Files\\Codex Web GPT\\resources\\runtime\\bun.exe",
    args: [
      "C:\\Program Files\\Codex Web GPT\\resources\\runtime\\app\\cli.js",
      "mcp",
      "--broker-socket",
      config.brokerSocketPath,
    ],
    cwd: "C:\\Program Files\\Codex Web GPT\\resources\\runtime",
  };
  const args = managedTunnelConnectArgs(config, invocation);
  assert.deepEqual(args.slice(0, 4), [
    "runtimes", "connect", "--alias", "codex-chatgpt-web",
  ]);
  assert.equal(args.includes("run"), false);
  assert.equal(args.at(-1), "--json");
  assert.equal(args[args.indexOf("--mcp-command") + 1].includes("bun.exe"), true);
  assert.equal(args[args.indexOf("--mcp-command") + 1].includes("\\\\\\\\.\\\\pipe\\\\codex-chatgpt-web-example"), true);
  assert.equal(args[args.indexOf("--mcp-command") + 1].includes("versions"), false);
  assert.throws(
    () => managedTunnelConnectArgs(config),
    /requires an explicit runtime invocation/,
  );
});

test("launcher repairs its runtime before building the tunnel MCP command", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-runtime-"));
  const config = launcherConfig(path.join(root, "launcher-browser.json"), {
    mode: "full",
    runtimeCommand: [path.join(root, "versions", "stale", "runtime", "bun")],
    tunnel: {
      binaryPath: path.join(root, "bin", "tunnel-client"),
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile: path.join(root, "secrets", "tunnel-runtime.key"),
      profileDir: path.join(root, "tunnel", "profiles"),
      profileName: "codex-chatgpt-web",
      alias: "codex-chatgpt-web",
    },
  });
  const repairedRuntime = path.join(root, "launcher-runtime");
  let runtimeRepairs = 0;
  let connectArgs;
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: true },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    installedRuntimeRoot: path.join(root, "versions", "stale"),
    runtimeRootProvider: () => {
      runtimeRepairs += 1;
      return repairedRuntime;
    },
    resolveProxy: async () => "DIRECT",
    coreHome: root,
    browserDescriptorPath: config.browserHostDescriptorPath,
    runtimeInvocationFactory: ({ installedRuntimeRoot, args }) => ({
      executable: path.join(installedRuntimeRoot, "runtime", "bun"),
      args: [path.join(installedRuntimeRoot, "app", "cli.js"), ...args],
      cwd: installedRuntimeRoot,
    }),
  });
  supervisor.runTunnelCommand = async (_config, args) => {
    connectArgs = args;
    return { code: 0, stdout: "", stderr: "", output: "" };
  };

  try {
    await supervisor.runTunnelConnectCommand(config);
    const command = connectArgs[connectArgs.indexOf("--mcp-command") + 1];
    const serializedRuntime = repairedRuntime.replaceAll("\\", "\\\\");
    assert.equal(runtimeRepairs, 1);
    assert.equal(command.includes(serializedRuntime), true);
    assert.equal(command.includes(`${path.sep}versions${path.sep}`), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tunnel control failures preserve stderr even when stdout is also present", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-control-output-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  try {
    const result = await supervisor.runTunnelCommand({
      tunnel: {
        binaryPath: process.execPath,
        profileDir: root,
      },
    }, [
      "-e",
      "process.stdout.write('machine-readable output'); process.stderr.write('root failure'); process.exit(9)",
    ], 5_000, "Synthetic tunnel command");
    assert.equal(result.code, 9);
    assert.equal(result.stdout, "machine-readable output");
    assert.equal(result.stderr, "root failure");
    assert.equal(result.output, "root failure\nmachine-readable output");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tunnel health diagnostics preserve the machine-readable readiness state", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-health-detail-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  let commandArgs;
  supervisor.runTunnelCommand = async (_config, args) => {
    commandArgs = args;
    return {
      code: 0,
      output: JSON.stringify({
        entries: [{
          alias: "codex-web-gpt",
          runtime_state: "stopped",
          classification: "stale_alias",
          live_runtime: { found: false },
        }],
      }),
    };
  };
  try {
    assert.deepEqual(await supervisor.readTunnelHealth({
      tunnel: { alias: "codex-web-gpt" },
    }), {
      ready: false,
      pid: null,
      state: "stopped",
      processRunning: false,
      healthy: false,
      absent: false,
      statusKnown: true,
      detail: "state=stopped; process_running=false; healthy=false; ready=false; classification=stale_alias; live_admin=false; pid=missing",
    });
    assert.deepEqual(commandArgs, ["runtimes", "cleanup", "--json"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tunnel failures surface a bounded summary instead of dumping the JSON payload into the UI", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-summary-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const output = JSON.stringify({
    runtime_state: "stopped",
    process_running: false,
    healthy: false,
    ready: false,
    remote_error: "runtime principal cannot use the requested tunnel",
    launch_diagnostics: { log_tail: `old line\n${"x".repeat(4_000)}\nroot failure` },
  });
  supervisor.runTunnelCommand = async () => ({
    code: 2,
    stdout: output,
    stderr: "",
    output,
  });
  try {
    const health = await supervisor.readTunnelHealth({
      tunnel: { alias: "codex-web-gpt" },
    });
    assert.match(health.detail, /state=stopped/);
    assert.match(health.detail, /runtime principal cannot use/);
    assert.doesNotMatch(health.detail, /"launch_diagnostics"/);
    assert.equal(health.detail.length <= 1_200, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tunnel readiness preserves a native managed process identity when one is reported", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-health-pid-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.runTunnelCommand = async () => ({
    code: 0,
    output: JSON.stringify({
      entries: [{
        alias: "codex-web-gpt",
        runtime_state: "ready",
        classification: "active_runtime",
        live_runtime: {
          found: true,
          base_url: "http://127.0.0.1:12345",
          system: { pid: 123_456_779 },
        },
      }],
    }),
  });
  try {
    assert.deepEqual(await supervisor.readTunnelHealth({
      tunnel: { alias: "codex-web-gpt" },
    }), {
      ready: true,
      pid: 123_456_779,
      state: "ready",
      processRunning: true,
      healthy: true,
      absent: false,
      statusKnown: true,
      detail: "state=ready; process_running=true; healthy=true; ready=true; classification=active_runtime; live_admin=true; pid=123456779",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("steady tunnel monitoring uses the runtime local health endpoints without a control-plane status lookup", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-local-tunnel-health-"));
  const health = await localHealthServer(() => 200, pathname => pathname.startsWith("/api/logs")
    ? JSON.stringify({ events: [] }) : "ok");
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.tunnel = { pid: process.pid, managed: true };
  supervisor.tunnelHealthBaseUrl = health.baseUrl;
  supervisor.readTunnelHealth = async () => {
    throw new Error("control-plane lookup must not run for a healthy local runtime");
  };
  try {
    const observation = await supervisor.observeTunnelForMonitor({ tunnel: {} });
    assert.equal(observation.ready, true);
    assert.equal(observation.statusKnown, true);
    assert.match(observation.detail, /healthz returned HTTP 200/);
    assert.match(observation.detail, /readyz returned HTTP 200/);
  } finally {
    await health.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an unavailable local probe plus a stalled native status is unknown, not proof that the tunnel died", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-unknown-tunnel-health-"));
  const port = await freePort();
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.tunnelHealthBaseUrl = `http://127.0.0.1:${port}`;
  supervisor.readTunnelHealth = async () => {
    throw new Error("Tunnel health probe timed out after 5000ms");
  };
  try {
    const observation = await supervisor.observeTunnelForMonitor({ tunnel: {} });
    assert.equal(observation.ready, false);
    assert.equal(observation.statusKnown, false);
    assert.match(observation.detail, /native status unavailable/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an explicit local readiness failure remains actionable tunnel evidence", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-degraded-tunnel-health-"));
  const health = await localHealthServer(pathname => pathname === "/readyz" ? 503 : 200);
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.tunnelHealthBaseUrl = health.baseUrl;
  try {
    const observation = await supervisor.readLocalTunnelHealth();
    assert.equal(observation.ready, false);
    assert.equal(observation.statusKnown, true);
    assert.equal(observation.state, "degraded");
    assert.match(observation.detail, /readyz returned HTTP 503/);
  } finally {
    await health.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recent internal MCP transport failures override false-green tunnel readiness", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-mcp-degraded-"));
  const health = await localHealthServer(
    () => 200,
    pathname => pathname.startsWith("/api/logs")
      ? JSON.stringify({
        events: [{
          time: new Date().toISOString(),
          level: "WARN",
          message: "dispatcher received MCP upstream error; posted error response to control plane",
          attrs: {
            failure_source: "client_internal",
            status_code: 502,
            upstream_response_received: false,
            rpc_method: "initialize",
          },
        }],
      })
      : "ok",
  );
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.tunnel = { pid: process.pid, managed: true };
  supervisor.tunnelHealthBaseUrl = health.baseUrl;
  try {
    const observation = await supervisor.readLocalTunnelHealth();
    assert.equal(observation.ready, false);
    assert.equal(observation.statusKnown, true);
    assert.equal(observation.fatal, true);
    assert.match(observation.detail, /MCP transport returned internal HTTP 502/);
  } finally {
    await health.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ready inventory cannot replace missing MCP evidence, and local evidence restores readiness", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-evidence-"));
  let diagnosticsAvailable = false;
  const health = await localHealthServer(
    pathname => pathname.startsWith("/api/logs") && !diagnosticsAvailable ? 503 : 200,
    pathname => pathname.startsWith("/api/logs") ? JSON.stringify({ events: [] }) : "ok",
  );
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root, coreHome: root, browserDescriptorPath: path.join(root, "launcher.json"),
  });
  let inventoryReads = 0;
  let stopped = false;
  supervisor.readTunnelHealth = async () => {
    inventoryReads += 1;
    return { ready: !stopped, statusKnown: true, state: stopped ? "stopped" : "ready",
      processRunning: !stopped, detail: "native inventory" };
  };
  try {
    // This inventory shape is observed on both real managed profiles: ready without a URL.
    const missing = await supervisor.observeTunnelForMonitor({ tunnel: {} });
    assert.equal(missing.ready, false);
    assert.equal(missing.statusKnown, false);
    assert.equal(missing.fatal, false);
    supervisor.tunnelHealthBaseUrl = health.baseUrl;
    const unavailable = await supervisor.observeTunnelForMonitor({ tunnel: {} });
    assert.equal(unavailable.ready, false);
    assert.equal(unavailable.statusKnown, false);
    assert.equal(unavailable.fatal, false, "unreadable diagnostics are not proof of a broken dispatcher");
    diagnosticsAvailable = true;
    const restored = await supervisor.observeTunnelForMonitor({ tunnel: {} });
    assert.equal(restored.ready, true);
    assert.equal(restored.statusKnown, true);
    assert.equal(inventoryReads, 2, "healthy local monitoring needs no inventory lookup");
    diagnosticsAvailable = false;
    stopped = true;
    const absent = await supervisor.observeTunnelForMonitor({ tunnel: {} });
    assert.equal(absent.ready, false);
    assert.equal(absent.statusKnown, true);
    assert.equal(absent.state, "stopped");
  } finally {
    await health.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tunnel readiness accepts the official tmux status without inventing a PID", { timeout: 5000 }, async t => {
  // This checks an already-ready status, so runner scheduling must not consume the polling budget.
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-health-tmux-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.runTunnelCommand = async () => ({
    code: 0,
    output: JSON.stringify({
      entries: [{
        alias: "codex-chatgpt-web",
        runtime_state: "ready",
        classification: "active_runtime",
        live_runtime: { found: true, base_url: "http://127.0.0.1:12345" },
      }],
    }),
  });
  try {
    const health = await supervisor.readTunnelHealth({
      tunnel: { alias: "codex-chatgpt-web" },
    });
    assert.equal(health.ready, true);
    assert.equal(health.pid, null);
    await supervisor.waitForTunnel({ tunnel: { alias: "codex-chatgpt-web" } }, 1);
    assert.equal(supervisor.tunnel?.managed, true);
    assert.equal(supervisor.tunnel?.pid, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a clean machine reports the official unknown-alias status as an absent runtime", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-absent-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.runTunnelCommand = async () => ({
    code: 0,
    output: JSON.stringify({ entries: [] }),
  });
  try {
    const health = await supervisor.readTunnelHealth({
      tunnel: { alias: "codex-chatgpt-web" },
    });
    assert.equal(health.ready, false);
    assert.equal(health.absent, true);
    assert.equal(health.statusKnown, true);
    assert.equal(health.pid, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("managed startup fails immediately when native status reports a stopped runtime", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-stopped-start-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.readTunnelHealth = async () => ({
    ready: false,
    pid: null,
    state: "stopped",
    processRunning: false,
    healthy: false,
    absent: false,
    detail: "state=stopped; process_running=false",
  });
  try {
    await assert.rejects(
      supervisor.waitForTunnel({ tunnel: {} }, 120_000),
      /stopped during startup/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher adopts a healthy native managed tunnel without spawning a foreground wrapper", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-managed-tunnel-adopt-"));
  const health = await localHealthServer(() => 200, pathname => pathname.startsWith("/api/logs")
    ? JSON.stringify({ events: [] }) : "ok");
  const binaryPath = path.join(root, "tunnel-client");
  const runtimeKeyFile = path.join(root, "runtime.key");
  const profileDir = path.join(root, "profiles");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(binaryPath, "binary");
  fs.writeFileSync(runtimeKeyFile, "runtime-key");
  fs.writeFileSync(path.join(profileDir, "codex-chatgpt-web.yaml"), "profile");
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  let connects = 0;
  let monitors = 0;
  supervisor.tunnelHealthBaseUrl = "http://127.0.0.1:1";
  supervisor.readTunnelHealth = async () => ({
    ready: true,
    pid: process.pid,
    statusKnown: true,
    detail: "ready",
  });
  supervisor.runTunnelConnectCommand = async () => {
    connects += 1;
    return { code: 0, output: "{}" };
  };
  const healthFile = path.join(root, "health.url");
  fs.writeFileSync(healthFile, health.baseUrl);
  supervisor.runTunnelCommand = async () => ({ code: 0,
    output: JSON.stringify({ aliases: [{ alias: "codex-chatgpt-web", health_url_file: healthFile }] }) });
  supervisor.startTunnelMonitor = () => { monitors += 1; };
  try {
    await supervisor.startTunnel({
      mode: "full",
      tunnel: {
        alias: "codex-chatgpt-web",
        binaryPath,
        runtimeKeyFile,
        profileDir,
        profileName: "codex-chatgpt-web",
      },
    });
    assert.equal(connects, 0);
    assert.equal(monitors, 1);
    assert.equal(supervisor.tunnel?.pid, process.pid);
    assert.equal(supervisor.tunnel?.managed, true);
    assert.equal(supervisor.tunnelHealthBaseUrl, health.baseUrl, "adoption cannot inherit a stale endpoint");
    assert.equal((await supervisor.readLocalTunnelHealth()).ready, true);
  } finally {
    await health.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("first launcher tunnel startup creates its missing profile and keeps the verified runtime alive", {
  skip: process.platform === "win32", // Executable manager fixture uses a Unix shebang.
}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-first-tunnel-"));
  const health = await localHealthServer(() => 200, pathname => pathname.startsWith("/api/logs")
    ? JSON.stringify({ events: [] }) : "ok");
  const profileDir = path.join(root, "profiles");
  const profile = path.join(profileDir, "first-setup.yaml");
  const binaryPath = path.join(root, "tunnel-client");
  const runtimeKeyFile = path.join(root, "runtime.key");
  const eventPath = path.join(root, "commands.jsonl");
  fs.writeFileSync(binaryPath, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const profile = ${JSON.stringify(profile)};
fs.appendFileSync(${JSON.stringify(eventPath)}, JSON.stringify(args) + "\\n");
if (args[1] === "connect") {
  fs.writeFileSync(profile, "native manager profile fixture");
  console.log("{}");
} else if (args[1] === "stop") {
  if (fs.existsSync(profile)) {
    console.error("refusing a stop after successful startup");
    process.exitCode = 1;
  } else {
    console.error("runtime alias not found");
    process.exitCode = 1;
  }
} else if (args[1] === "cleanup") {
  console.log(JSON.stringify({ entries: fs.existsSync(profile) ? [{
    alias: "first-setup", runtime_state: "ready",
    live_runtime: { base_url: ${JSON.stringify(health.baseUrl)}, system: { pid: ${process.pid} } }
  }] : [] }));
} else process.exitCode = 2;
`, { mode: 0o700 });
  fs.writeFileSync(runtimeKeyFile, "fixture");
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root, coreHome: root, browserDescriptorPath: path.join(root, "launcher.json"),
    resolveProxy: async () => "DIRECT",
  });
  let monitored = false;
  const config = { mode: "full", brokerSocketPath: path.join(root, "broker.sock"), tunnel: {
    binaryPath, runtimeKeyFile, profileDir, profileName: "first-setup", alias: "first-setup",
    tunnelId: `tunnel_${"a".repeat(32)}`,
  } };
  supervisor.startTunnelMonitor = () => { monitored = true; };
  try {
    await supervisor.startTunnel(config);
    const commands = fs.readFileSync(eventPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(commands.map(args => args[1]), ["cleanup", "stop", "connect", "cleanup"]);
    assert.equal(monitored, true);
    assert.equal(fs.existsSync(profile), true);
    assert.equal(supervisor.tunnel?.pid, process.pid);
    assert.equal((await supervisor.readLocalTunnelHealth()).ready, true);
  } finally {
    await health.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const existingReady of [true, false]) {
  test(`a ${existingReady ? "previously running" : "newly connected"} tunnel cannot start monitoring before MCP verification`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-start-proof-"));
    const health = await localHealthServer(() => 200, pathname => pathname.startsWith("/api/logs")
      ? JSON.stringify({ events: [{ time: new Date().toISOString(),
        message: "dispatcher received MCP upstream error; posted error response to control plane",
        attrs: { failure_source: "client_internal", status_code: 502, upstream_response_received: false, rpc_method: "tools/call" },
      }] }) : "ok");
    const supervisor = new RuntimeSupervisor({
      app: { getVersion: () => "0.2.0", isPackaged: false },
      logger: { info() {}, warn() {}, error() {} },
      sourceRoot: root, coreHome: root, browserDescriptorPath: path.join(root, "launcher.json"),
    });
    let connected = existingReady;
    let monitoring = false;
    const config = { mode: "full", tunnel: { alias: "owned-test" } };
    supervisor.assertTunnelClientReady = () => {};
    supervisor.readTunnelHealth = async () => ({ ready: connected, statusKnown: true,
      state: connected ? "ready" : "stopped", processRunning: connected, pid: null });
    const healthFile = path.join(root, "health.url");
    fs.writeFileSync(healthFile, health.baseUrl);
    supervisor.runTunnelCommand = async () => ({ code: 0,
      output: JSON.stringify({ aliases: [{ alias: "owned-test", health_url_file: healthFile }] }) });
    supervisor.runTunnelConnectCommand = async () => { connected = true; return { code: 0 }; };
    supervisor.runTunnelStopCommand = async () => { connected = false; return { code: 0 }; };
    supervisor.waitForTunnelStopped = async () => { assert.equal(connected, false); };
    supervisor.startTunnelMonitor = () => { monitoring = true; };
    try {
      await assert.rejects(supervisor.startTunnel(config), /MCP transport is unhealthy/);
      assert.equal(monitoring, false);
      assert.equal(connected, false, "failed startup must complete its existing cleanup");
      assert.equal(supervisor.tunnel, null);
    } finally {
      await health.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("tunnel recovery replaces a false-green managed runtime and proves the fresh MCP transport", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-managed-tunnel-recovery-"));
  const binaryPath = path.join(root, "tunnel-client");
  const runtimeKeyFile = path.join(root, "runtime.key");
  const profileDir = path.join(root, "profiles");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(binaryPath, "binary");
  fs.writeFileSync(runtimeKeyFile, "runtime-key");
  fs.writeFileSync(path.join(profileDir, "codex-chatgpt-web.yaml"), "profile");
  const config = {
    mode: "full",
    tunnel: {
      binaryPath,
      runtimeKeyFile,
      profileDir,
      profileName: "codex-chatgpt-web",
    },
  };
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
    launcherProfile: "development",
  });
  const events = [];
  let reads = 0;
  supervisor.readConfig = () => config;
  supervisor.readTunnelHealth = async () => {
    reads += 1;
    return {
      ready: true,
      pid: reads === 1 ? 123_456_778 : 123_456_779,
      statusKnown: true,
      detail: "ready",
    };
  };
  supervisor.runTunnelStopCommand = async () => {
    events.push("stop");
    return { code: 0, output: "{}" };
  };
  supervisor.waitForTunnelStopped = async () => {
    events.push("stopped");
  };
  supervisor.runTunnelConnectCommand = async () => {
    events.push("connect");
    return { code: 0, output: "{}" };
  };
  supervisor.waitForTunnelMcpTransport = async () => {
    events.push("mcp");
  };
  supervisor.startTunnelMonitor = () => { events.push("monitor"); };
  supervisor.tryWriteState = () => true;
  try {
    await supervisor.recover("tunnel");
    assert.deepEqual(events, [
      "stop",
      "stopped",
      "connect",
      "mcp",
      "monitor",
    ]);
    assert.equal(supervisor.tunnel?.pid, 123_456_779);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fresh tunnel recovery discovers its official loopback diagnostics before probing MCP", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-health-discovery-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const config = {
    tunnel: {
      alias: "codex-chatgpt-web",
      binaryPath: path.join(root, "tunnel-client"),
      profileDir: root,
    },
  };
  const commands = [];
  const healthFile = path.join(root, "health.url");
  fs.writeFileSync(healthFile, "http://127.0.0.1:43127\n");
  supervisor.runTunnelCommand = async (_config, args) => {
    commands.push(args);
    return {
      code: 0,
      output: JSON.stringify({
        aliases: [{ alias: "codex-chatgpt-web", health_url_file: healthFile }],
      }),
    };
  };
  supervisor.probeTunnelMcpTransport = async () => ({
    observed: true,
    ok: true,
    fatal: false,
    detail: "MCP transport has no recent internal failures",
  });
  try {
    await supervisor.waitForTunnelMcpTransport(config, 25);
    assert.equal(supervisor.tunnelHealthBaseUrl, "http://127.0.0.1:43127");
    assert.deepEqual(commands, [["runtimes", "list", "--json"]]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tunnel diagnostics discovery rejects a non-loopback endpoint", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-health-nonlocal-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const healthFile = path.join(root, "health.url");
  fs.writeFileSync(healthFile, "https://example.com/healthz\n");
  supervisor.runTunnelCommand = async () => ({
    code: 0,
    output: JSON.stringify({ aliases: [{ alias: "codex-chatgpt-web", health_url_file: healthFile }] }),
  });
  try {
    await assert.rejects(
      supervisor.discoverTunnelHealthBaseUrl({
        tunnel: { alias: "codex-chatgpt-web", binaryPath: path.join(root, "tunnel-client"), profileDir: root },
      }),
      /no verified loopback endpoint/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher stops an unhealthy managed runtime before reconnecting the alias", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-managed-tunnel-reconnect-"));
  const binaryPath = path.join(root, "tunnel-client");
  const runtimeKeyFile = path.join(root, "runtime.key");
  const profileDir = path.join(root, "profiles");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(binaryPath, "binary");
  fs.writeFileSync(runtimeKeyFile, "runtime-key");
  fs.writeFileSync(path.join(profileDir, "codex-chatgpt-web.yaml"), "profile");
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const events = [];
  let reads = 0;
  supervisor.readTunnelHealth = async () => {
    reads += 1;
    return reads === 1
      ? { ready: false, pid: 123_456_777, statusKnown: true, detail: "state=degraded" }
      : { ready: true, pid: 123_456_776, statusKnown: true, detail: "state=ready" };
  };
  supervisor.runTunnelStopCommand = async () => {
    events.push("stop");
    return { code: 0, output: "{}" };
  };
  supervisor.waitForTunnelStopped = async () => {
    events.push("stopped");
  };
  supervisor.runTunnelConnectCommand = async () => {
    events.push("connect");
    return { code: 0, output: "{}" };
  };
  supervisor.waitForTunnelMcpTransport = async () => { events.push("mcp"); };
  supervisor.startTunnelMonitor = () => { events.push("monitor"); };
  try {
    await supervisor.startTunnel({
      mode: "full",
      tunnel: {
        binaryPath,
        runtimeKeyFile,
        profileDir,
        profileName: "codex-chatgpt-web",
      },
    });
    assert.deepEqual(events, [
      "stop",
      "stopped",
      "connect",
      "mcp",
      "monitor",
    ]);
    assert.equal(supervisor.tunnel?.pid, 123_456_776);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("failed tunnel startup accepts an absent alias only after its recorded process has exited", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-dead-cleanup-"));
  const binaryPath = path.join(root, "tunnel-client");
  const runtimeKeyFile = path.join(root, "runtime.key");
  fs.writeFileSync(binaryPath, "binary");
  fs.writeFileSync(runtimeKeyFile, "runtime-key");
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  supervisor.waitForKnownTunnelStatus = async () => ({
    ready: false,
    pid: null,
    state: undefined,
    processRunning: undefined,
    healthy: undefined,
    absent: true,
    statusKnown: true,
    detail: "alias is not known",
  });
  supervisor.runTunnelStopCommand = async () => ({
    code: 1,
    stdout: "",
    stderr: "alias codex-chatgpt-web is not known",
    output: "alias codex-chatgpt-web is not known",
  });
  supervisor.runTunnelConnectCommand = async () => {
    supervisor.tunnel = {
      pid: 999_999_999,
      exitCode: null,
      signalCode: null,
      managed: true,
    };
    throw new Error("synthetic connect failure");
  };
  try {
    await assert.rejects(
      supervisor.startTunnel({
        mode: "full",
        runtimeCommand: [process.execPath],
        brokerSocketPath: path.join(root, "broker.sock"),
        tunnel: {
          binaryPath,
          runtimeKeyFile,
          profileDir: root,
          profileName: "codex-chatgpt-web",
          alias: "codex-chatgpt-web",
          tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
        },
      }),
      (error) => {
        assert.match(error.message, /synthetic connect failure/);
        assert.doesNotMatch(error.message, /startup cleanup failed/);
        return true;
      },
    );
    assert.equal(supervisor.tunnel, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("graceful tunnel stop uses the native status contract instead of killing a recorded PID", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-wrapper-stop-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const child = { pid: 123_456_781, exitCode: null, signalCode: null, managed: true };
  const confirmations = [];
  supervisor.tunnel = child;
  supervisor.runTunnelStopCommand = async () => ({ code: 0, output: "{}" });
  supervisor.waitForTunnelStopped = async (_config, timeoutMs) => {
    confirmations.push(timeoutMs);
  };
  try {
    await supervisor.stopTunnelGracefully({ tunnel: {} }, 10);
    assert.deepEqual(confirmations, [10]);
    assert.equal(supervisor.tunnel, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("failed native tunnel shutdown keeps the managed runtime monitored", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-stop-refused-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const child = { pid: 123_456_780, exitCode: null, signalCode: null };
  let monitorRestarts = 0;
  supervisor.tunnel = child;
  supervisor.runTunnelStopCommand = async () => ({ code: 9, output: "runtime refused stop" });
  supervisor.startTunnelMonitor = () => { monitorRestarts += 1; };
  try {
    await assert.rejects(
      supervisor.stopTunnelGracefully({ tunnel: {} }, 10),
      /runtime refused stop/,
    );
    assert.equal(supervisor.tunnel, child);
    assert.equal(monitorRestarts, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an accepted tunnel stop without terminal proof keeps the alias supervised", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-stop-unconfirmed-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const managed = { pid: null, exitCode: null, signalCode: null, managed: true };
  let monitorRestarts = 0;
  supervisor.tunnel = managed;
  supervisor.runTunnelStopCommand = async () => ({ code: 0, output: "{}" });
  supervisor.waitForTunnelStopped = async () => {
    throw new Error("native status remained ambiguous");
  };
  supervisor.startTunnelMonitor = () => { monitorRestarts += 1; };
  try {
    await assert.rejects(
      supervisor.stopTunnelGracefully({ tunnel: {} }, 10),
      /native status remained ambiguous/,
    );
    assert.equal(supervisor.tunnel, managed);
    assert.equal(monitorRestarts, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stopping a tunnel monitor invalidates results from its previous generation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-monitor-generation-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  try {
    const before = supervisor.tunnelMonitorGeneration;
    supervisor.stopTunnelMonitor();
    assert.equal(supervisor.tunnelMonitorGeneration, before + 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher shutdown reacquires a managed tunnel that was between monitor and recovery states", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-tunnel-stop-reconcile-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const config = { mode: "full", tunnel: { alias: "codex-chatgpt-web" } };
  let stops = 0;
  let confirmations = 0;
  supervisor.readConfig = () => config;
  supervisor.readTunnelHealth = async () => ({
    ready: true,
    pid: 123_456_779,
    state: "ready",
    processRunning: true,
    healthy: true,
    absent: false,
    statusKnown: true,
    detail: "state=ready",
  });
  supervisor.runTunnelStopCommand = async () => {
    stops += 1;
    return { code: 0, output: "{}" };
  };
  supervisor.waitForTunnelStopped = async () => {
    confirmations += 1;
  };
  try {
    assert.deepEqual(await supervisor.stopForSetup(), { status: "stopped" });
    assert.equal(stops, 1);
    assert.equal(confirmations, 1);
    assert.equal(supervisor.tunnel, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("crash-loop diagnostics include the last redacted child failure", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-crash-loop-diagnostic-"));
  const operations = [];
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
    publishOperation: operation => operations.push(operation),
  });
  supervisor.restartHistory.tunnel = Array.from(
    { length: MAX_RESTARTS_PER_WINDOW },
    () => Date.now(),
  );
  supervisor.lastChildFailure.tunnel = "tunnel exited (1): invalid profile for [tunnel-id]";
  try {
    supervisor.scheduleRecovery("tunnel");
    const failure = operations.at(-1);
    assert.equal(failure.status, "failed");
    assert.match(failure.message, /automatic restart is disabled/);
    assert.match(failure.message, /last failure: tunnel exited \(1\): invalid profile for \[tunnel-id\]/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher supervisor refuses shutdown while a Codex turn is active and compensates the drain", async () => {
  const actions = [];
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  supervisor.control = async (_config, action) => {
    actions.push(action);
    return action === "drain"
      ? { accepting_turns: false, active_http_turns: 1, active_browser_turns: 0 }
      : { accepting_turns: true, active_http_turns: 1, active_browser_turns: 0 };
  };
  await assert.rejects(
    supervisor.acquireDrain({}, 0),
    /atomic idleness could not be proven.*1 active HTTP turn/,
  );
  assert.deepEqual(actions, ["drain", "resume"]);
});

for (const failure of ["active-turn", "unverified-pid", "shutdown-error"]) {
  test(`ownership write failure preserves the runtime when cleanup is unsafe: ${failure}`, async () => {
    const operations = [];
    const supervisor = new RuntimeSupervisor({
      app: { getVersion: () => "0.2.0", isPackaged: false },
      logger: { info() {}, warn() {}, error() {} },
      sourceRoot: os.tmpdir(), coreHome: os.tmpdir(),
      browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
      publishOperation: value => operations.push(value),
    });
    const daemon = supervisor.daemon = { pid: 123_456_783, exitCode: null, signalCode: null };
    const tunnel = supervisor.tunnel = { pid: 123_456_784, managed: true };
    supervisor.readConfig = () => ({ mode: "full" });
    supervisor.writeState = () => { throw new Error("disk full"); };
    supervisor.proxyHealth = async (_config, _timeout, pid) => {
      assert.equal(pid, daemon.pid);
      return failure !== "unverified-pid";
    };
    const actions = [];
    supervisor.control = async (_config, action) => {
      actions.push(action);
      return { status: "ok", accepting_turns: action === "resume",
        active_http_turns: failure === "active-turn" ? 1 : 0, active_browser_turns: 0 };
    };
    const drain = supervisor.acquireDrain.bind(supervisor);
    supervisor.acquireDrain = config => drain(config, 0);
    supervisor.shutdownDaemon = async () => { throw new Error("shutdown unavailable"); };
    supervisor.stopChild = async () => { assert.fail("must not force-kill an unverified or active daemon"); };
    supervisor.stopTunnelGracefully = async () => { assert.fail("must preserve the tunnel if the daemon cannot stop"); };
    assert.equal(supervisor.tryWriteState("degraded"), false);
    await supervisor.stateWriteCleanup;
    assert.equal(supervisor.daemon, daemon);
    assert.equal(supervisor.tunnel, tunnel);
    assert.equal(supervisor.stopping, true);
    assert.deepEqual(actions, failure === "unverified-pid" ? [] : ["drain", "resume"]);
    assert.match(operations.at(-1).message, /owned runtime cleanup failed/);
    await assert.rejects(supervisor.startIfConfigured(), /owned runtime cleanup failed/);
  });
}

test("ownership cleanup waits for in-flight recovery and prevents overlapping starts", async () => {
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(), coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  const pending = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  const recovery = pending();
  const cleanup = pending();
  const stopping = pending();
  supervisor.recoveryTasks.add(recovery.promise);
  supervisor.tunnel = { pid: 123_456_783, managed: true };
  supervisor.readConfig = () => ({ mode: "full" });
  supervisor.writeState = () => { throw new Error("disk full"); };
  let stops = 0;
  supervisor.stopTunnelGracefully = async () => {
    stops += 1;
    stopping.resolve();
    await cleanup.promise;
    supervisor.tunnel = null;
    supervisor.tryWriteState("stopping");
  };
  let starts = 0;
  supervisor.startConfigured = async () => { starts += 1; return { status: "ready" }; };
  assert.equal(supervisor.tryWriteState("degraded"), false);
  const failedStart = assert.rejects(supervisor.startIfConfigured(), /disk full/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stops, 0);
  recovery.resolve();
  await stopping.promise;
  assert.equal(starts, 0);
  assert.equal(supervisor.tryWriteState("degraded"), false);
  const cleanupTask = supervisor.stateWriteCleanup;
  cleanup.resolve();
  await cleanupTask;
  await failedStart;
  assert.equal(stops, 1);
  assert.equal(starts, 0);
  supervisor.writeState = () => {};
  assert.deepEqual(await supervisor.startIfConfigured(), { status: "ready" });
  assert.equal(starts, 1);
  assert.equal(supervisor.stateWriteFailure, null);
});

test("launcher supervisor waits for an in-flight HTTP turn to finish after draining", async () => {
  const actions = [];
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  let drainChecks = 0;
  supervisor.control = async (_config, action) => {
    actions.push(action);
    drainChecks += 1;
    return {
      accepting_turns: false,
      active_http_turns: drainChecks === 1 ? 1 : 0,
      active_browser_turns: 0,
    };
  };

  await supervisor.acquireDrain({}, 1_000);
  assert.deepEqual(actions, ["drain", "drain"]);
});

test("explicit launcher shutdown cancels active turns before the graceful stop", async () => {
  const actions = [];
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  supervisor.cancelActiveTurns = async () => {
    actions.push("cancel-turns");
    return { cancelledHttpTurns: 1, cancelledBrowserTurns: 1 };
  };
  supervisor.stopForSetup = async () => {
    actions.push("graceful-stop");
    return { status: "stopped" };
  };

  assert.deepEqual(
    await supervisor.shutdown({ cancelActiveTurns: true, force: true }),
    { status: "stopped" },
  );
  assert.deepEqual(actions, ["cancel-turns", "graceful-stop"]);
});

for (const reason of [undefined, "browser_surface_bootstrap_timeout", "helper_heartbeat_expired"])
test(`launcher supervisor forwards exact trace cancellation: ${reason ?? "user close"}`, async () => {
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  supervisor.readConfig = () => ({ controlToken: "control", host: "127.0.0.1", port: 17841 });
  supervisor.daemon = { exitCode: null, signalCode: null };
  supervisor.control = async (_config, action, options) => {
    assert.equal(action, "cancel-turn");
    assert.deepEqual(options.body, { traceId: "trace_exact", ...(reason ? { reason } : {}) });
    assert.equal(options.timeoutMs, 15_000);
    return {
      status: "ok",
      trace_id: "trace_exact",
      cancelled_browser_turns: 1,
      cancelled_broker_turns: 1,
    };
  };

  const result = await supervisor.cancelBrowserTurn("trace_exact", reason);
  assert.equal(result.trace_id, "trace_exact");
});

test("explicit launcher shutdown force-stops only its owned runtime when graceful shutdown fails", async () => {
  const actions = [];
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  supervisor.cancelActiveTurns = async () => { actions.push("cancel-turns"); };
  supervisor.stopForSetup = async () => {
    actions.push("graceful-stop");
    throw new Error("daemon still reports one HTTP turn");
  };
  supervisor.forceStopOwnedRuntime = async error => {
    actions.push(`forced-stop:${error.message}`);
    return { status: "forced", detail: error.message };
  };

  assert.deepEqual(
    await supervisor.shutdown({ cancelActiveTurns: true, force: true }),
    { status: "forced", detail: "daemon still reports one HTTP turn" },
  );
  assert.deepEqual(actions, [
    "cancel-turns",
    "graceful-stop",
    "forced-stop:daemon still reports one HTTP turn",
  ]);
});

test("launcher resumes an owned drained daemon before reporting it ready", async () => {
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  const child = { pid: 123_456_789, exitCode: null, signalCode: null };
  let accepting = false;
  const actions = [];
  supervisor.daemon = child;
  supervisor.proxyHealth = async (_config, _timeoutMs, expectedPid, requireAccepting) => (
    expectedPid === child.pid && (!requireAccepting || accepting)
  );
  supervisor.control = async (_config, action) => {
    actions.push(action);
    accepting = true;
    return { status: "ok", accepting_turns: true };
  };
  supervisor.waitForProxy = async () => {
    assert.equal(accepting, true);
  };

  await supervisor.startDaemon({});
  assert.deepEqual(actions, ["resume"]);
  assert.equal(supervisor.daemon, child);
});

test("launcher restarts the daemon when a failed stop already terminated the drained child", async () => {
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  let portReleased = 0;
  let starts = 0;
  supervisor.daemon = null;
  supervisor.waitForPortRelease = async () => { portReleased += 1; };
  supervisor.startDaemon = async () => {
    starts += 1;
    supervisor.daemon = { pid: 123_456_782, exitCode: null, signalCode: null };
  };

  const result = await supervisor.restoreDrainedDaemon({});
  assert.deepEqual(result, { status: "restarted", pid: 123_456_782 });
  assert.equal(portReleased, 1);
  assert.equal(starts, 1);
});

test("launcher marks compensation ready only after both owned runtime processes pass health checks", async () => {
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: os.tmpdir(),
    coreHome: os.tmpdir(),
    browserDescriptorPath: path.join(os.tmpdir(), "launcher.json"),
  });
  supervisor.daemon = { pid: 123_456_783, exitCode: null, signalCode: null };
  supervisor.proxyHealth = async () => true;
  assert.equal(await supervisor.ownedRuntimeReady({ mode: "browser-only" }), true);

  supervisor.tunnel = { pid: 123_456_784, exitCode: null, signalCode: null };
  supervisor.tunnelHealth = async () => false;
  assert.equal(await supervisor.ownedRuntimeReady({ mode: "full" }), false);
  supervisor.tunnelHealth = async () => true;
  assert.equal(await supervisor.ownedRuntimeReady({ mode: "full" }), true);
});

test("failed initial health checks stop their child without scheduling crash recovery", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-startup-cleanup-"));
  const childPath = path.join(root, "child.cjs");
  fs.writeFileSync(childPath, "setInterval(() => {}, 1000);\n");
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
    runtimeInvocationFactory: () => ({
      executable: process.execPath,
      args: [childPath],
      cwd: root,
    }),
  });
  let recoveries = 0;
  supervisor.waitForProxy = async () => {
    throw new Error("synthetic health failure");
  };
  supervisor.scheduleRecovery = () => {
    recoveries += 1;
  };
  try {
    await assert.rejects(supervisor.startDaemon({}), /synthetic health failure/);
    assert.equal(supervisor.daemon, null);
    assert.equal(recoveries, 0);
  } finally {
    await supervisor.stopChild("daemon").catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher preserves stale ownership evidence when an old active runtime cannot be drained", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-active-stale-"));
  const descriptorPath = path.join(root, "runtime", "launcher-browser.json");
  const statePath = path.join(root, "runtime", "launcher-supervisor.json");
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
  fs.writeFileSync(descriptorPath, "{}\n");
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify(launcherConfig(descriptorPath, {
    releaseVersion: "0.1.16",
    controlToken: "active-stale-control-token-0123456789abcdef",
  }))}\n`);
  const staleState = {
    version: 1,
    ownerPid: 999_999_999,
    daemonPid: process.pid,
    tunnelPid: null,
    status: "ready",
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(statePath, `${JSON.stringify(staleState)}\n`);
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: descriptorPath,
  });
  supervisor.proxyHealth = async () => true;
  supervisor.stopStaleOwnedRuntime = async () => {
    throw new Error("daemon has 0 active HTTP turn(s) and 1 active browser turn(s)");
  };

  try {
    const result = await supervisor.startConfigured();
    assert.equal(result.status, "external");
    assert.match(result.detail, /1 active browser turn/);
    assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")), staleState);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher recovers a stale tunnel even when no stale Responses proxy is reachable", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-stale-tunnel-only-"));
  const descriptorPath = path.join(root, "runtime", "launcher-browser.json");
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
  fs.writeFileSync(descriptorPath, "{}\n");
  fs.writeFileSync(path.join(root, "config.json"), `${JSON.stringify(launcherConfig(descriptorPath, {
    mode: "full",
    controlToken: "stale-tunnel-control-token-0123456789abcdef",
    tunnel: {
      binaryPath: path.join(root, "tunnel-client"),
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile: path.join(root, "runtime.key"),
      profileDir: path.join(root, "profiles"),
      profileName: "codex-chatgpt-web",
      alias: "codex-chatgpt-web",
    },
  }))}\n`);
  fs.writeFileSync(path.join(root, "runtime", "launcher-supervisor.json"), `${JSON.stringify({
    version: 1,
    ownerPid: 999_999_999,
    daemonPid: null,
    tunnelPid: process.pid,
    status: "degraded",
    updatedAt: new Date().toISOString(),
  })}\n`);
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: descriptorPath,
  });
  let recovered = 0;
  supervisor.proxyHealth = async () => false;
  supervisor.stopStaleOwnedRuntime = async () => {
    recovered += 1;
    return true;
  };
  supervisor.startTunnel = async () => {
    supervisor.tunnel = { pid: 123_456_780 };
  };
  supervisor.startDaemon = async () => {
    supervisor.daemon = { pid: 123_456_781 };
  };
  try {
    const result = await supervisor.startConfigured();
    assert.equal(result.status, "ready");
    assert.equal(recovered, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stale ownership recovery stops a managed tmux runtime even though it has no PID", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-stale-tmux-tunnel-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  fs.mkdirSync(path.dirname(supervisor.statePath), { recursive: true });
  fs.writeFileSync(supervisor.statePath, `${JSON.stringify({
    version: 1,
    ownerPid: 999_999_999,
    daemonPid: null,
    tunnelPid: null,
    status: "ready",
    updatedAt: new Date().toISOString(),
  })}\n`);
  supervisor.proxyHealthPayload = async () => null;
  supervisor.waitForKnownTunnelStatus = async () => ({
    ready: true,
    pid: null,
    state: "ready",
    processRunning: true,
    healthy: true,
    absent: false,
    statusKnown: true,
    detail: "state=ready; process_running=true; healthy=true; ready=true; pid=missing",
  });
  let stops = 0;
  supervisor.runTunnelStopCommand = async () => {
    stops += 1;
    return { code: 0, output: "{}" };
  };
  supervisor.waitForTunnelStopped = async () => ({
    ready: false,
    pid: null,
    state: "stopped",
    processRunning: false,
    absent: false,
    statusKnown: true,
    detail: "state=stopped; process_running=false",
  });
  try {
    assert.equal(await supervisor.stopStaleOwnedRuntime({
      mode: "full",
      tunnel: { alias: "codex-chatgpt-web" },
    }), true);
    assert.equal(stops, 1);
    assert.equal(fs.existsSync(supervisor.statePath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher fails closed on a corrupt runtime ownership marker", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-corrupt-runtime-state-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  fs.mkdirSync(path.dirname(supervisor.statePath), { recursive: true });
  fs.writeFileSync(supervisor.statePath, "{\"version\":1}\n");
  try {
    assert.throws(() => supervisor.readState(), /ownership state is invalid/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher clears an empty stale ownership marker when Windows reuses its PID", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-reused-owner-pid-"));
  const pidOccupant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  fs.mkdirSync(path.dirname(supervisor.statePath), { recursive: true });
  fs.writeFileSync(supervisor.statePath, `${JSON.stringify({
    version: 1,
    ownerPid: pidOccupant.pid,
    daemonPid: null,
    tunnelPid: null,
    status: "failed",
    updatedAt: new Date().toISOString(),
  })}\n`);
  try {
    assert.deepEqual(await supervisor.startConfigured(), { status: "not-configured" });
    assert.equal(fs.existsSync(supervisor.statePath), false);
  } finally {
    pidOccupant.kill("SIGTERM");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a failed full-runtime marker with no child evidence cannot block removal on a stalled tunnel probe", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-dead-runtime-removal-"));
  const descriptorPath = path.join(root, "runtime", "launcher-browser.json");
  const configPath = path.join(root, "config.json");
  const statePath = path.join(root, "runtime", "launcher-supervisor.json");
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
  fs.writeFileSync(descriptorPath, "{}\n");
  fs.writeFileSync(configPath, `${JSON.stringify(launcherConfig(descriptorPath, {
    mode: "full",
    tunnel: {
      binaryPath: path.join(root, "tunnel-client"),
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeKeyFile: path.join(root, "runtime.key"),
      profileDir: path.join(root, "profiles"),
      profileName: "codex-chatgpt-web",
      alias: "codex-chatgpt-web",
    },
  }))}\n`);
  fs.writeFileSync(statePath, `${JSON.stringify({
    version: 1,
    ownerPid: process.pid,
    daemonPid: null,
    tunnelPid: null,
    status: "external",
    updatedAt: new Date().toISOString(),
  })}\n`);
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: descriptorPath,
  });
  let tunnelProbes = 0;
  supervisor.proxyHealth = async () => false;
  supervisor.readTunnelHealth = async () => {
    tunnelProbes += 1;
    throw new Error("Tunnel health probe timed out after 5000ms");
  };
  try {
    assert.deepEqual(await supervisor.stopForSetup(), { status: "stopped" });
    assert.equal(tunnelProbes, 0);
    assert.equal(fs.existsSync(statePath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("external migration clears only stale launcher ownership evidence", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-external-migration-"));
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info() {}, warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  fs.mkdirSync(path.dirname(supervisor.statePath), { recursive: true });
  const state = (ownerPid) => ({
    version: 1,
    ownerPid,
    daemonPid: null,
    tunnelPid: null,
    status: "failed",
    updatedAt: new Date().toISOString(),
  });
  try {
    fs.writeFileSync(supervisor.statePath, `${JSON.stringify(state(process.pid))}\n`);
    assert.throws(
      () => supervisor.prepareExternalMigration(),
      /ownership processes are still alive/,
    );
    fs.writeFileSync(supervisor.statePath, `${JSON.stringify(state(999_999_999))}\n`);
    supervisor.prepareExternalMigration();
    assert.equal(fs.existsSync(supervisor.statePath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher supervisor starts, health-checks, drains, and stops its daemon", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-supervisor-"));
  const descriptorPath = path.join(root, "runtime", "launcher-browser.json");
  const configPath = path.join(root, "config.json");
  const serverPath = path.join(root, "fake-runtime.cjs");
  const port = await freePort();
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
  fs.writeFileSync(descriptorPath, "{}\n");
  fs.writeFileSync(configPath, `${JSON.stringify(launcherConfig(descriptorPath, {
    port,
    controlToken: "runtime-supervisor-control-token-0123456789abcdef",
  }))}\n`);
  fs.writeFileSync(serverPath, `
const fs = require("node:fs");
const http = require("node:http");
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
let draining = false;
const server = http.createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  if (request.url === "/healthz") {
    response.end(JSON.stringify({
      status: "ok",
      service: "codex-chatgpt-web",
      mode: config.mode,
      version: config.releaseVersion,
      pid: process.pid,
      accepting_turns: !draining,
    }));
    return;
  }
  if (request.method === "POST" && request.url === "/admin/drain") draining = true;
  else if (request.method === "POST" && request.url === "/admin/resume") draining = false;
  else if (request.method === "POST" && request.url === "/admin/shutdown" && draining) {
    response.end(JSON.stringify({ status: "ok", accepting_turns: false, active_http_turns: 0, active_browser_turns: 0 }));
    server.close(() => process.exit(0));
    return;
  }
  else {
    response.statusCode = 404;
    response.end("{}");
    return;
  }
  response.end(JSON.stringify({ accepting_turns: !draining, active_http_turns: 0, active_browser_turns: 0 }));
});
server.listen(config.port, config.host);
process.once("SIGTERM", () => server.close(() => process.exit(0)));
`);

  const records = [];
  const logger = {
    info(event, detail) { records.push({ level: "info", event, detail }); },
    warn(event, detail) { records.push({ level: "warning", event, detail }); },
    error(event, detail) { records.push({ level: "error", event, detail }); },
  };
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger,
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: descriptorPath,
    runtimeInvocationFactory: () => ({
      executable: process.execPath,
      args: [serverPath, configPath],
      cwd: root,
    }),
  });

  try {
    const started = await supervisor.startIfConfigured();
    assert.equal(started.status, "ready");
    const state = JSON.parse(fs.readFileSync(path.join(root, "runtime", "launcher-supervisor.json"), "utf8"));
    assert.equal(state.status, "ready");
    assert.equal(Number.isInteger(state.daemonPid), true);
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).ok, true);

    const stopped = await supervisor.stopForSetup();
    assert.equal(stopped.status, "stopped");
    assert.equal(fs.existsSync(path.join(root, "runtime", "launcher-supervisor.json")), false);
    assert.equal(records.some((record) => record.event === "runtime.daemon_started"), true);

    // A real filesystem write error must stop the idle child, and block new
    // starts until ownership can be persisted again.
    await supervisor.startIfConfigured();
    const child = supervisor.daemon;
    const statePath = supervisor.statePath;
    const blocker = path.join(root, "not-a-directory");
    fs.writeFileSync(blocker, "blocked");
    supervisor.statePath = path.join(blocker, "state.json");
    try {
      assert.equal(supervisor.tryWriteState("ready"), false);
      await supervisor.stateWriteCleanup;
      assert.equal(supervisor.daemon, null);
      assert.notEqual(child.exitCode, null);
      assert.equal(supervisor.stopping, true);
      await assert.rejects(supervisor.startIfConfigured(), /ENOTDIR|EEXIST/);
    } finally {
      supervisor.statePath = statePath;
    }
    assert.equal((await supervisor.startIfConfigured()).status, "ready");
  } finally {
    await supervisor.stopForSetup().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("launcher supervisor safely replaces an idle daemon left by a crashed launcher owner", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-stale-owner-"));
  const descriptorPath = path.join(root, "runtime", "launcher-browser.json");
  const statePath = path.join(root, "runtime", "launcher-supervisor.json");
  const configPath = path.join(root, "config.json");
  const serverPath = path.join(root, "fake-runtime.cjs");
  const port = await freePort();
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true });
  fs.writeFileSync(descriptorPath, "{}\n");
  fs.writeFileSync(configPath, `${JSON.stringify(launcherConfig(descriptorPath, {
    port,
    controlToken: "stale-owner-test-control-token-0123456789",
  }))}\n`);
  fs.writeFileSync(serverPath, `
const fs = require("node:fs");
const http = require("node:http");
const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
let draining = false;
const server = http.createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  response.setHeader("connection", "close");
  if (request.url === "/healthz") {
    response.end(JSON.stringify({
      status: "ok",
      service: "codex-chatgpt-web",
      mode: config.mode,
      version: config.releaseVersion,
      pid: process.pid,
      accepting_turns: !draining,
    }));
    return;
  }
  if (request.headers.authorization !== "Bearer " + config.controlToken) {
    response.statusCode = 401;
    response.end("{}");
    return;
  }
  if (request.method === "POST" && request.url === "/admin/drain") draining = true;
  else if (request.method === "POST" && request.url === "/admin/resume") draining = false;
  else if (request.method === "POST" && request.url === "/admin/shutdown" && draining) {
    response.end(JSON.stringify({ status: "ok", accepting_turns: false, active_http_turns: 0, active_browser_turns: 0 }));
    server.close(() => process.exit(0));
    return;
  } else {
    response.statusCode = 404;
    response.end("{}");
    return;
  }
  response.end(JSON.stringify({ status: "ok", accepting_turns: !draining, active_http_turns: 0, active_browser_turns: 0 }));
});
server.listen(config.port, config.host);
`);
  const stale = spawn(process.execPath, [serverPath, configPath], {
    cwd: root,
    stdio: "ignore",
  });
  const logger = { info() {}, warn() {}, error() {} };
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger,
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: descriptorPath,
    runtimeInvocationFactory: () => ({
      executable: process.execPath,
      args: [serverPath, configPath],
      cwd: root,
    }),
  });

  try {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).ok, true);
    fs.writeFileSync(statePath, `${JSON.stringify({
      version: 1,
      ownerPid: 999_999_999,
      daemonPid: stale.pid,
      tunnelPid: null,
      status: "ready",
      updatedAt: new Date().toISOString(),
    })}\n`);

    const started = await supervisor.startIfConfigured();
    assert.equal(started.status, "ready");
    assert.notEqual(started.daemonPid, stale.pid);
    assert.equal(stale.exitCode !== null || stale.killed, true);
  } finally {
    await supervisor.stopForSetup().catch(() => {});
    if (stale.exitCode === null) stale.kill("SIGTERM");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("observed CLI fresh-conversation changes retire completed tabs once and defer launcher transactions", async () => {
  const vm = require("node:vm");
  const { BrowserHost } = require("../electron/browser-host.cjs");
  const { releaseRetainedConversation } = require("../electron/retained-turn-release.cjs");
  const main = fs.readFileSync(path.join(__dirname, "../electron/main.cjs"), "utf8");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-fresh-config-"));
  const descriptorPath = path.join(root, "launcher.json");
  const configPath = path.join(root, "config.json");
  // Start with the same initialized defaults as the launcher, so adding a setting
  // cannot be mistaken for a fresh-conversation update after setup rolls back.
  const state = { ...require("../electron/state.cjs").createStateStore(path.join(root, "state.json")).read(),
    biggerContextAvailable: true };
  const key = "a".repeat(64);
  const old = { id: "old", traceId: "old-trace", status: "ready", interactionMode: "automatic", conversationKey: key,
    connectorIdentity: "Codex Native2", connectorBound: true };
  const active = { id: "active", traceId: "active-trace", status: "running", interactionMode: "automatic", conversationKey: key };
  const manual = { id: "manual", status: "ready", interactionMode: "manual", conversationKey: "b".repeat(64) };
  let operation = null, updates = 0;
  const removed = [];
  const browserHost = Object.assign(Object.create(BrowserHost.prototype), {
    manualOperation: null, turnTabs: new Map([[old.id, old], [active.id, active], [manual.id, manual]]),
    userCancelledTurnOwners: new Map(), logger: { info() {} },
    removeTurnTab(tab, abort) { assert.equal(abort, false); removed.push(tab.id); this.turnTabs.delete(tab.id); },
    createTurnTab: async () => ({ id: "new", surfaceId: "new-surface" }),
    syncViewVisibility() {}, snapshot: () => ({}), publishState() {}, writeDescriptor() {},
  });
  const sandbox = {
    browserHost, releaseRetainedConversation, runtimeHost: { currentOperation: () => operation },
    stateStore: { read: () => ({ ...state }), update: patch => { updates++; return Object.assign(state, patch); } },
    send() {},
  };
  vm.runInNewContext(main.slice(main.indexOf("function syncBrowserPreferences("), main.indexOf("function registerIpc(")), sandbox);
  const supervisor = new RuntimeSupervisor({ coreHome: root, browserDescriptorPath: descriptorPath,
    onConfigRead: config => sandbox.syncBrowserPreferences(sandbox.stateStore, config) });
  const persist = (enabled, autoApproveToolCalls = false) => fs.writeFileSync(configPath, JSON.stringify(launcherConfig(descriptorPath, {
    solAvailable: true, browserInteractionMode: "automatic", experimentalFreshConversationPerTurn: enabled, autoApproveToolCalls,
  })));
  try {
    persist(true);
    operation = "fresh-conversation-per-turn";
    supervisor.readConfig();
    assert.deepEqual(removed, [], "an uncommitted setup config must not retire history");
    persist(false);
    operation = null;
    supervisor.readConfig();
    assert.equal(updates, 0, "rolled-back setup preserves the saved preference");
    for (const enabled of [true, false]) {
      persist(false, enabled);
      supervisor.readConfig();
      assert.equal(state.autoApproveToolCalls, enabled);
      assert.deepEqual(removed, [], "changing approval permissions must preserve retained chats");
    }
    assert.equal(updates, 2);
    for (const enabled of [true, false]) {
      persist(enabled); // A separate CLI updates the persisted config.
      supervisor.readConfig();
      assert.equal(state.experimentalFreshConversationPerTurn, enabled);
      supervisor.readConfig();
      assert.equal(updates, enabled ? 3 : 4, "unchanged observations do not commit or clear twice");
    }
    assert.deepEqual(removed, [old.id]);
    assert.equal(browserHost.turnTabs.get(active.id), active);
    assert.equal(browserHost.turnTabs.get(manual.id), manual);
    const lease = await browserHost.beginTurn("new-trace", false, 123, key, "Codex Native2");
    assert.equal(lease.reused, false);
    assert.equal(lease.tabId, "new");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("child log lines keep UTF-8 characters split across output chunks", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-web-gpt-utf8-lines-"));
  const lines = [];
  const supervisor = new RuntimeSupervisor({
    app: { getVersion: () => "0.2.0", isPackaged: false },
    logger: { info: (event, data) => lines.push({ event, line: data?.line }), warn() {}, error() {} },
    sourceRoot: root,
    coreHome: root,
    browserDescriptorPath: path.join(root, "launcher.json"),
  });
  const script = [
    "const bytes = Buffer.from('café ✓ 日本\\n', 'utf8');",
    "process.stdout.write(bytes.subarray(0, 4));",
    "setTimeout(() => process.stdout.write(bytes.subarray(4), () => setInterval(() => {}, 1000)), 100);",
  ].join("\n");
  try {
    supervisor.spawnChild("daemon", { executable: process.execPath, args: ["-e", script], cwd: root });
    const deadline = Date.now() + 5_000;
    while (!lines.some(entry => entry.event === "runtime.daemon_stdout") && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(lines.filter(entry => entry.event === "runtime.daemon_stdout").map(entry => entry.line), ["café ✓ 日本"]);
  } finally {
    await supervisor.stopChild("daemon").catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
