import { describe, expect, test } from "bun:test";
import type { Locator, Page } from "playwright-core";
import {
  clickWithVerifiedCdpFallback,
  type VerifiedClickState,
} from "../src/adapters/web/browser/verified-cdp-click";

function fixture(options: {
  clickError?: Error;
  initialState?: VerifiedClickState;
  points?: Array<{ x: number; y: number } | null>;
  onMouse?: (type: string, setState: (state: VerifiedClickState) => void) => void;
  sessionError?: Error;
  verifyPlaywright?: () => Promise<void>;
} = {}) {
  let state: VerifiedClickState = options.initialState ?? "ready";
  const calls: string[] = [];
  const points = [...(options.points ?? [{ x: 100, y: 80 }])];
  const session = {
    async send(method: string, params: { type: string }) {
      expect(method).toBe("Input.dispatchMouseEvent");
      calls.push(params.type);
      options.onMouse?.(params.type, value => { state = value; });
    },
    async detach() { calls.push("detach"); },
  };
  const page = {
    context: () => ({
      async newCDPSession(target: unknown) {
        expect(target).toBe(page);
        calls.push("attach");
        if (options.sessionError) throw options.sessionError;
        return session;
      },
    }),
  } as unknown as Page;
  const locator = {
    async click() {
      calls.push("playwright");
      if (options.clickError) throw options.clickError;
    },
    async elementHandle() {
      calls.push("handle");
      return {
        async evaluate() {
          calls.push("hit-test");
          return points.length > 1 ? points.shift() : points[0];
        },
        async dispose() { calls.push("dispose"); },
      };
    },
  } as unknown as Locator;
  return {
    calls,
    click: (signal?: AbortSignal, fallbackTimeoutMs = 500) =>
      clickWithVerifiedCdpFallback(page, locator, {
        timeoutMs: 50,
        fallbackTimeoutMs,
        signal,
        verifyPlaywright: options.verifyPlaywright,
        readState: async () => state,
      }),
  };
}

function timeoutError(): Error {
  const error = new Error("locator.click: Timeout 50ms exceeded");
  error.name = "TimeoutError";
  return error;
}

describe("Shared verified CDP click fallback", () => {
  test("normal Playwright success does not create a CDP session", async () => {
    const f = fixture();
    expect(await f.click()).toBe("playwright");
    expect(f.calls).toEqual(["playwright"]);
  });

  test("successful Playwright input with confirmed postcondition avoids CDP", async () => {
    let verified = 0;
    const f = fixture({
      verifyPlaywright: async () => { verified += 1; },
    });
    expect(await f.click()).toBe("playwright");
    expect(verified).toBe(1);
    expect(f.calls).toEqual(["playwright"]);
  });

  test("acknowledged Playwright click with missing postcondition enters guarded CDP recovery", async () => {
    const f = fixture({
      verifyPlaywright: async () => { throw timeoutError(); },
      onMouse(type, setState) {
        if (type === "mouseReleased") setState("satisfied");
      },
    });
    expect(await f.click()).toBe("cdp");
    expect(f.calls.filter(call => call === "playwright")).toHaveLength(1);
    expect(f.calls.filter(call => call === "mousePressed")).toHaveLength(1);
    expect(f.calls.slice(-2)).toEqual(["dispose", "detach"]);
  });

  test("late postcondition after acknowledged click prevents duplicate input", async () => {
    const f = fixture({
      initialState: "satisfied",
      verifyPlaywright: async () => { throw timeoutError(); },
    });
    expect(await f.click()).toBe("already-satisfied");
    expect(f.calls).toEqual(["playwright"]);
  });

  test("ambiguous state after postcondition timeout refuses CDP recovery", async () => {
    const f = fixture({
      initialState: "unsafe",
      verifyPlaywright: async () => { throw timeoutError(); },
    });
    await expect(f.click()).rejects.toThrow("Playwright click postcondition timed out");
    expect(f.calls).toEqual(["playwright"]);
  });

  test("non-timeout postcondition failure propagates without CDP input", async () => {
    const f = fixture({
      verifyPlaywright: async () => { throw new Error("Target closed"); },
    });
    await expect(f.click()).rejects.toThrow("Target closed");
    expect(f.calls).toEqual(["playwright"]);
  });

  test("timeout after successful UI action never dispatches a second click", async () => {
    const f = fixture({ clickError: timeoutError(), initialState: "satisfied" });
    expect(await f.click()).toBe("already-satisfied");
    expect(f.calls).toEqual(["playwright"]);
  });

  test("recovers timeout with exactly one verified CDP click", async () => {
    const f = fixture({
      clickError: timeoutError(),
      onMouse(type, setState) {
        if (type === "mouseReleased") setState("satisfied");
      },
    });
    expect(await f.click()).toBe("cdp");
    expect(f.calls).toEqual([
      "playwright", "attach", "handle", "hit-test", "mouseMoved",
      "hit-test", "mousePressed", "mouseReleased", "dispose", "detach",
    ]);
  });

  test("ambiguous post-timeout state refuses fallback", async () => {
    const f = fixture({ clickError: timeoutError(), initialState: "unsafe" });
    await expect(f.click()).rejects.toThrow("Action state is ambiguous");
    expect(f.calls).toEqual(["playwright"]);
  });

  test("non-timeout errors propagate without CDP input", async () => {
    const f = fixture({ clickError: new Error("Target closed") });
    await expect(f.click()).rejects.toThrow("Target closed");
    expect(f.calls).toEqual(["playwright"]);
  });

  test("obstructed target does not receive any mouse input", async () => {
    const f = fixture({ clickError: timeoutError(), points: [null] });
    await expect(f.click()).rejects.toThrow("Target is not safely clickable");
    expect(f.calls).toEqual(["playwright", "attach", "handle", "hit-test", "dispose", "detach"]);
  });

  test("target movement after mouse move prevents mouse press", async () => {
    const f = fixture({
      clickError: timeoutError(),
      points: [{ x: 100, y: 80 }, { x: 140, y: 80 }],
    });
    await expect(f.click()).rejects.toThrow("Target moved or became obstructed");
    expect(f.calls).not.toContain("mousePressed");
    expect(f.calls.slice(-2)).toEqual(["dispose", "detach"]);
  });

  test("late completion during mouse move does not click the toggle again", async () => {
    const f = fixture({
      clickError: timeoutError(),
      onMouse(type, setState) {
        if (type === "mouseMoved") setState("satisfied");
      },
    });
    expect(await f.click()).toBe("already-satisfied");
    expect(f.calls).not.toContain("mousePressed");
    expect(f.calls.slice(-2)).toEqual(["dispose", "detach"]);
  });

  test("state change after move blocks fallback", async () => {
    const f = fixture({
      clickError: timeoutError(),
      onMouse(type, setState) {
        if (type === "mouseMoved") setState("unsafe");
      },
    });
    await expect(f.click()).rejects.toThrow("Action state changed after mouse move");
    expect(f.calls).not.toContain("mousePressed");
  });

  test("failure to confirm the postcondition never repeats mousePressed", async () => {
    const f = fixture({ clickError: timeoutError() });
    await expect(f.click(undefined, 150)).rejects.toThrow("CDP fallback failed");
    expect(f.calls.filter(call => call === "mousePressed")).toHaveLength(1);
    expect(f.calls.filter(call => call === "mouseReleased")).toHaveLength(1);
    expect(f.calls.slice(-2)).toEqual(["dispose", "detach"]);
  });

  test("aborted signal prevents any interaction", async () => {
    const controller = new AbortController();
    controller.abort();
    const f = fixture({ clickError: timeoutError() });
    await expect(f.click(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(f.calls).toEqual([]);
  });

  test("abort after mouse press still releases mouse and detaches session", async () => {
    const controller = new AbortController();
    const f = fixture({
      clickError: timeoutError(),
      onMouse(type) {
        if (type === "mousePressed") controller.abort();
      },
    });
    await expect(f.click(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(f.calls.filter(call => call === "mousePressed")).toHaveLength(1);
    expect(f.calls.filter(call => call === "mouseReleased")).toHaveLength(1);
    expect(f.calls.slice(-2)).toEqual(["dispose", "detach"]);
  });

  test("CDP connection failure does not retry input", async () => {
    const f = fixture({
      clickError: timeoutError(),
      sessionError: new Error("CDP disconnected"),
    });
    await expect(f.click()).rejects.toThrow("CDP disconnected");
    expect(f.calls).toEqual(["playwright", "attach"]);
  });
});
