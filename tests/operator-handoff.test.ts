import { describe, expect, test } from "bun:test";
import type { Page, Response } from "playwright-core";
import { ChatGptBrowserWorker } from "../src/adapters/chatgpt-web/browser-worker";
import { EventEmitter } from "node:events";
import { OperatorHandoff, challengeNavigation, challengeInterstitial } from "../src/adapters/chatgpt-web/operator-handoff";
import { dockerBrowserSettings, dockerLoginAction } from "../deploy/operator-settings";

describe("manual verification", () => {
  const url = "https://chatgpt.com/";
  const nav = (endpoint: string, headers = {}) => ({ url: () => endpoint, headers: () => headers }) as Response;
  const page = (where: string, title: string, visible: boolean) => ({
    url: () => where, title: async () => title, locator: () => ({ first: () => ({ isVisible: async () => visible }) }),
  }) as unknown as Page;
  test("uses confirmed first-party interstitials, not a generic error, chat title, or another origin", async () => {
    expect(challengeNavigation(nav(url, { "cf-mitigated": "challenge" }))).toBe(true);
    expect(challengeNavigation(nav(url))).toBe(false);
    expect(challengeNavigation(nav("https://unrelated.test/", { "cf-mitigated": "challenge" }))).toBe(false);
    expect(await challengeInterstitial(page(url, "Just a moment...", true))).toBe(true);
    expect(await challengeInterstitial(page(url, "Just a moment...", false))).toBe(false);
    expect(await challengeInterstitial(page(url, "Conversation", true))).toBe(false);
    expect(await challengeInterstitial(page("https://example.org/", "Just a moment...", true))).toBe(false);
  });
  test("only fresh, still-unsent turns can passively observe readiness; no clicks, navigation retry or replay", async () => {
    const prepare = (ChatGptBrowserWorker.prototype as unknown as {
      prepareChatSurface: (page: unknown, checkpoint: undefined, signal: undefined, passive: boolean) => Promise<unknown>;
    }).prepareChatSurface;
    for (const [passive, clears] of [[true, false], [false, true], [true, true]]) {
      let navigations = 0, observations = 0;
      const page = {
        url: () => navigations ? url : "about:blank",
        goto: async () => { navigations++; return nav(url, { "cf-mitigated": "challenge" }); },
        title: async () => "ChatGPT",
        locator: () => ({ filter: () => ({ first: () => ({
          waitFor: async () => { observations++; if (!clears) throw new Error("still blocked"); },
        }) }) }),
      };
      const validated = new Error("ordinary authenticated surface validation reached");
      const operation = prepare.call({ config: { useTemporaryChats: false }, operatorMode: () => true,
        activeComposer: async () => { throw validated; } }, page, undefined, undefined, passive);
      if (passive && clears) await expect(operation).rejects.toBe(validated);
      else await expect(operation).rejects.toMatchObject({ code: "chatgpt_security_check", retryable: false });
      expect(navigations).toBe(1);
      expect(observations).toBe(passive ? 1 : 0);
    }
  });
  test("exclusive handoff holds exact page, rejects concurrent work, never runs the waiting request", async () => {
    const gate = new OperatorHandoff();
    const events = new EventEmitter();
    let front = 0, closed = false, calls = 0;
    const pg = { isClosed: () => closed, once: events.once.bind(events), bringToFront: async () => { front++; } } as unknown as Page;
    let unlock!: () => void;
    const first = gate.run(async () => {
      await new Promise<void>(resolve => { unlock = resolve; });
      return await gate.retain(pg);
    });
    const op = async () => ++calls;
    await expect(gate.run(op)).rejects.toMatchObject({ code: "operator_console_busy", retryable: false });
    unlock(); expect(await first).toBe(true);
    expect(front).toBe(1);
    await expect(gate.run(op)).rejects.toMatchObject({ code: "chatgpt_security_check", retryable: false });
    closed = true; events.emit("close"); expect(calls).toBe(0);
    expect(await gate.run(op)).toBe(1);
  });
  test("console disabled, headed default; conflicting or malformed settings fail closed", () => {
    expect(dockerBrowserSettings({})).toEqual({ consoleEnabled: false, headed: true });
    expect(dockerBrowserSettings({ CHATGPT_WEB_HEADLESS: "1" }).headed).toBe(false);
    expect(() => dockerBrowserSettings({ CHATGPT_WEB_OPERATOR_CONSOLE: "yes" })).toThrow();
    expect(() => dockerBrowserSettings({ CHATGPT_WEB_HEADLESS: "1", CHATGPT_WEB_OPERATOR_CONSOLE: "1" })).toThrow();
  });
  test("console bootstrap is only for fresh appdata, never partial sessions; verified login bypasses setup", () => {
    expect(dockerLoginAction(false, false, false, false)).toBe("stop");
    expect(dockerLoginAction(true, false, false, false)).toBe("bootstrap");
    expect(dockerLoginAction(true, false, true, false)).toBe("stop");
    expect(dockerLoginAction(true, true, true, false)).toBe("stop");
    expect(dockerLoginAction(true, true, true, true)).toBe("serve");
  });
});
