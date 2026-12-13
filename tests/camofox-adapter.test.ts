import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CamofoxClient, seedCamofoxSession } from "../src/adapters/chatgpt-web/camofox-client";
import { CamofoxLocator, CamofoxPage, openCamofoxBrowser } from "../src/adapters/chatgpt-web/camofox-page-shim";
import { ChatGptBrowserWorker } from "../src/adapters/chatgpt-web/browser-worker";

type Recorded = { method: string; path: string; body: unknown };

function startMock(options: { loggedInUsers?: Set<string> } = {}) {
  const requests: Recorded[] = [];
  let tabSequence = 0;
  const tabs: Array<{ tabId: string; listItemId: string }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const method = request.method;
      let body: unknown = undefined;
      if (method === "POST" || method === "DELETE") {
        const text = await request.text();
        if (text) body = JSON.parse(text);
      }
      requests.push({ method, path: url.pathname, body });
      const segments = url.pathname.split("/").filter(Boolean);
      const userId = segments[1] ?? "";
      if (method === "GET" && url.pathname === "/health") return Response.json({ ok: true });
      if (method === "GET" && url.pathname === "/tabs") return Response.json({ running: true, tabs });
      if (method === "POST" && url.pathname === "/tabs") {
        tabSequence += 1;
        const tab = { tabId: `tab-${tabSequence}`, listItemId: (body as { sessionKey?: string }).sessionKey ?? "default" };
        tabs.push(tab);
        return Response.json({ ...tab, url: "about:blank" });
      }
      if (method === "DELETE" && segments[0] === "tabs") {
          const index = tabs.findIndex(tab => tab.tabId === segments[2]);
          if (index >= 0) tabs.splice(index, 1);
          return Response.json({ ok: true });
        }
      if (method === "POST" && segments[0] === "tabs" && segments[2] === "init-script") return Response.json({ ok: true });
      if (method === "POST" && segments[0] === "tabs" && segments[2] === "navigate") {
        return Response.json({ ok: true, url: (body as { url?: string }).url ?? "https://chatgpt.com/", httpStatus: 200 });
      }
      if (method === "POST" && segments[0] === "tabs" && segments[2] === "evaluate") return Response.json({ ok: true, result: 42 });
      if (method === "POST" && segments[0] === "tabs" && segments[2] === "click") return Response.json({ ok: true });
      if (method === "POST" && segments[0] === "tabs" && segments[2] === "type") return Response.json({ ok: true });
      if (method === "POST" && segments[0] === "tabs" && segments[2] === "press") return Response.json({ ok: true });
      if (method === "GET" && segments[0] === "sessions" && segments[2] === "storage_state") {
        const loggedIn = options.loggedInUsers?.has(userId) ?? false;
        return Response.json({
          cookies: loggedIn ? [{ name: "session", value: "existing", domain: ".chatgpt.com", path: "/" }] : [],
          origins: [],
        });
      }
      if (method === "POST" && segments[0] === "sessions" && segments[2] === "cookies") return Response.json({ ok: true });
      if (method === "POST" && segments[0] === "sessions" && segments[2] === "local-storage") return Response.json({ ok: true });
      return Response.json({ error: "not mocked" }, { status: 501 });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  return {
    base,
    requests,
    stop: () => server.stop(),
    find(method: string, pathPart: string) {
      return requests.filter(request => request.method === method && request.path.includes(pathPart));
    },
  };
}

const directories: string[] = [];
function storageStateFixture() {
  const directory = mkdtempSync(join(tmpdir(), "camofox-adapter-"));
  directories.push(directory);
  const path = join(directory, "storage-state.json");
  writeFileSync(path, JSON.stringify({
    cookies: [
      { name: "__Secure-next-auth.session-token", value: "session-value", domain: "chatgpt.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" as const },
    ],
    origins: [
      { origin: "https://chatgpt.com", localStorage: [{ name: "theme", value: "dark" }] },
    ],
  }, null, 2));
  return path;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("camofox adapter", () => {
  it("seeds the checkpoint into the camofox session and drives a page through the mock", async () => {
    const mock = startMock();
    try {
      const storageStatePath = storageStateFixture();
      const { browser, context } = await openCamofoxBrowser({
        camofoxUrl: mock.base,
        camofoxApiKey: "test-key",
        camofoxUserId: "user-1",
        camofoxSessionKey: "default",
        camofoxSeedStorageState: true,
        storageStatePath,
        headed: false,
      });

      const cookies = mock.find("POST", "/sessions/user-1/cookies");
      expect(cookies).toHaveLength(1);
      expect((cookies[0].body as { cookies: unknown[] }).cookies).toHaveLength(1);
      const localStorage = mock.find("POST", "/sessions/user-1/local-storage");
      expect(localStorage).toHaveLength(1);
      expect((localStorage[0].body as { origins: unknown[] }).origins).toHaveLength(1);

      expect(mock.requests.filter(request => request.method === "POST" && request.path === "/tabs")).toHaveLength(0);
      expect(mock.find("POST", "/init-script")).toHaveLength(0);

      const page = await context.newPage();
      expect(mock.requests.filter(request => request.method === "POST" && request.path === "/tabs")).toHaveLength(1);
      expect(mock.find("POST", "/init-script").length).toBeGreaterThan(0);
      expect(mock.find("POST", "/init-script").every(request => typeof (request.body as { script?: string }).script === "string")).toBe(true);

      await page.goto("https://chatgpt.com/");
      const navigation = mock.find("POST", "/navigate");
      expect(navigation).toHaveLength(1);
      expect((navigation[0].body as { url: string }).url).toBe("https://chatgpt.com/");

      expect(await page.evaluate<number>(() => 42)).toBe(42);
      const evaluation = mock.find("POST", "/evaluate");
      expect(evaluation).toHaveLength(1);
      expect(typeof (evaluation[0].body as { expression: string }).expression).toBe("string");

      await browser.close();
      expect(mock.find("DELETE", "/tabs/").length).toBeGreaterThan(0);
    } finally {
      mock.stop();
    }
  });

  it("does not overwrite an existing camofox login", async () => {
    const mock = startMock({ loggedInUsers: new Set(["user-2"]) });
    try {
      const client = new CamofoxClient(mock.base, "test-key");
      const storageStatePath = storageStateFixture();
      const seeded = await seedCamofoxSession(client, "user-2", storageStatePath, true);
      expect(seeded).toBe(false);
      expect(mock.find("POST", "/sessions/user-2/cookies")).toHaveLength(0);
      expect(mock.find("POST", "/sessions/user-2/local-storage")).toHaveLength(0);
    } finally {
      mock.stop();
    }
  });

  it("opens camofox without requiring the Playwright checkpoint", async () => {
    const mock = startMock();
    try {
      const provider = {
        chatgptWeb: {
          appName: "camofox-adapter-test",
          browserHost: "camofox",
          camofoxUrl: mock.base,
          camofoxApiKey: "test-key",
          camofoxUserId: "user-3",
          camofoxSessionKey: "default",
          camofoxSeedStorageState: false,
          storageStatePath: "/nonexistent/camofox-storage-state.json",
        },
      } as any;
      const worker = ChatGptBrowserWorker.forProvider(provider);
      const opened = await (worker as any).ensureManagedBrowser();
      expect(opened.context).toBeTruthy();
      expect(mock.find("POST", "/tabs")).toHaveLength(0);
      await opened.context.close();
    } finally {
      mock.stop();
    }
  });

  it("count returns zero for a non-matching locator", async () => {
    const page = { evaluate: async () => ({ count: 0, paths: [] }) } as any;
    const locator = new CamofoxLocator(page, [{ css: "#does-not-exist" }]);
    expect(await locator.count()).toBe(0);
    await expect(locator.click()).rejects.toThrow("Locator does not match any elements");
  });

  it("url falls back to the last navigation when stats is empty", async () => {
    const client = {
      navigate: async () => ({ url: "https://chatgpt.com/?temporary-chat=true" }),
      tabStats: async () => ({ url: "" }),
    } as any;
    const page = new CamofoxPage("tab-1", "user-1", client, { headed: false });
    await page.goto("https://chatgpt.com/?temporary-chat=true");
    expect(page.url()).toBe("https://chatgpt.com/?temporary-chat=true");
  });

  it("falls back to the requested URL when camofox returns an invalid URL", async () => {
    const client = {
      navigate: async () => ({ url: "" }),
      tabStats: async () => ({ url: "" }),
    } as any;
    const page = new CamofoxPage("tab-2", "user-1", client, { headed: false });
    await page.goto("https://chatgpt.com/?temporary-chat=true");
    expect(page.url()).toBe("https://chatgpt.com/?temporary-chat=true");
  });
});