import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Page } from "playwright-core";
import { ChatGptSubmissionRejectionObserver } from "../src/adapters/chatgpt-web/browser-worker";

test("a current owned ChatGPT 429 immediately stops the turn without reading its body", async () => {
  const frame = {};
  const main = "https://chatgpt.com/backend-api/f/conversation";
  const page = Object.assign(new EventEmitter(), { mainFrame: () => frame });
  const rejected: unknown[] = [];
  const observer = new ChatGptSubmissionRejectionObserver(error => rejected.push(error));
  const request = (url = main, owner = frame, method = "POST") => ({
    method: () => method, url: () => url, frame: () => owner,
  });
  let bodyReads = 0;
  const respond = (req: ReturnType<typeof request>) => {
    page.emit("response", {
      request: () => req, status: () => 429, headers: () => ({ "content-type": "application/json" }),
      json: async () => { bodyReads += 1; return { error: "private body" }; },
      text: async () => { bodyReads += 1; return "private body"; },
    });
  };
  try {
    const old = request();
    observer.begin(page as unknown as Page);
    page.emit("request", old);
    observer.begin(page as unknown as Page);
    respond(old);
    for (const unrelated of [request("https://chatgpt.com/backend-api/sentinel"),
      request("https://example.invalid/backend-api/f/conversation"), request(main, {}), request(main, frame, "GET")]) {
      page.emit("request", unrelated);
      respond(unrelated);
    }
    expect(await observer.failure()).toBeUndefined();
    expect(rejected).toEqual([]);
    const owned = request();
    page.emit("request", owned);
    respond(owned);
    // Do not wait for requestfinished, the response body, or the missing-assistant timer.
    expect(rejected).toHaveLength(1);
    expect(await observer.failure()).toMatchObject({
      status: 429, errorType: "rate_limit_error", code: "rate_limit_exceeded", retryable: false,
    });
    respond(owned);
    expect(rejected).toHaveLength(1);
    expect(bodyReads).toBe(0);
    observer.begin(page as unknown as Page);
    expect(await observer.failure()).toBeUndefined();
  } finally {
    observer.dispose();
  }
});
