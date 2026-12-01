const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const launcherRoot = path.resolve(__dirname, "..");
const repositoryRoot = path.resolve(launcherRoot, "..");
const read = (...parts) => fs.readFileSync(path.join(repositoryRoot, ...parts), "utf8");

const englishReadme = read("README.md");
const localizedReadmeSources = ["README.zh-CN.md", "README.ja.md", "README.ko.md"]
  .map((name) => path.join(repositoryRoot, name))
  .filter((fullPath) => fs.existsSync(fullPath))
  .map((fullPath) => fs.readFileSync(fullPath, "utf8"));
const languages = require("../electron/languages.json");
const appSource = read("launcher", "src", "App.tsx");

function loadI18nModule() {
  const source = read("launcher", "src", "i18n.ts");
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
    },
  }).outputText;
  const loaded = { exports: {} };
  Function("module", "exports", "require", output)(loaded, loaded.exports, require);
  return loaded.exports;
}

function commandFences(source) {
  return [...source.matchAll(/```(bash|powershell)\r?\n([\s\S]*?)```/g)]
    .map((match) => `${match[1]}\n${match[2].replace(/\r\n/g, "\n").trim()}`);
}

function linkTargets(source) {
  const markdown = [...source.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((match) => match[1]);
  const html = [...source.matchAll(/(?:href|src)="([^"]+)"/g)].map((match) => match[1]);
  return [...new Set([...markdown, ...html])].sort();
}

if (localizedReadmeSources.length > 0) {
  test("localized READMEs preserve every command block and link target from English", () => {
    for (const source of localizedReadmeSources) {
      assert.deepEqual(commandFences(source), commandFences(englishReadme));
      assert.deepEqual(linkTargets(source), linkTargets(englishReadme));
    }
  });
}

test("runtime message localization preserves English backend messages and literal connector names", () => {
  const { copyFor, localizeRuntimeMessage } = loadI18nModule();
  const connectorNames = ["Codex Native2", "Native $&", "Native $'", "Native $`", 'Native "quoted"', "Native \\path"];

  for (const connectorName of connectorNames) {
    const connector = `ChatGPT connector ${JSON.stringify(connectorName)} is available`;
    assert.equal(localizeRuntimeMessage(copyFor("en"), connector, "connector", "en"), connector);
  }
  assert.equal(
    localizeRuntimeMessage(copyFor("en"), "Checking ChatGPT connector", undefined, "en"),
    "Checking ChatGPT connector",
  );
  assert.equal(
    localizeRuntimeMessage(copyFor("en"), "Tunnel runtime is not ready", "tunnel-runtime", "en"),
    "Tunnel runtime is not ready",
  );
  assert.equal(
    localizeRuntimeMessage(copyFor("en"), "Unexpected connector diagnostic", "connector", "en"),
    "Unexpected connector diagnostic",
  );
});

test("launcher UI wires doctor check messages through localizeRuntimeMessage", () => {
  assert.match(
    appSource,
    /check\.status === "ok"\s*\?\s*localizeRuntimeMessage\(copy, check\.message, check\.id, language\)\s*:\s*check\.message/,
  );
});

test("native dialogs and IPC accept only English as configured in languages.json", () => {
  assert.deepEqual(Object.keys(languages), ["en"]);
  const trayControllerSource = read("launcher", "electron", "app", "tray-controller.cjs");
  const ipcRouterSource = read("launcher", "electron", "app", "ipc-router.cjs");
  const copySource = trayControllerSource.slice(
    trayControllerSource.indexOf("const NATIVE_COPY ="),
    trayControllerSource.indexOf("class TrayController"),
  );
  const validation = ipcRouterSource.slice(
    ipcRouterSource.indexOf("function validateLanguage("),
    ipcRouterSource.indexOf("function validateBounds("),
  );
  const { nativeCopyFor, validateLanguage } = Function("languages", `${copySource}\n${validation}\nreturn {nativeCopyFor, validateLanguage};`)(languages);
  assert.equal(validateLanguage("en"), "en");
  const english = nativeCopyFor("en");
  assert.ok(Object.values(english).every(value => typeof value === "string" && value.trim()));
  assert.equal(nativeCopyFor("zh-CN"), english);

  for (const language of ["zh-CN", "ja", "ko", "zh-TW", "__proto__", "constructor", "unknown", null, [], {}]) {
    assert.throws(() => validateLanguage(language), /Language must/);
  }
});

test("plugin setup instructions show configured connector name in English", () => {
  const { copyFor } = loadI18nModule();
  const connectorName = "Codex Work";
  const copy = copyFor("en", connectorName);
  assert.ok(copy.connectorMigrationNotice.includes(connectorName));
});
