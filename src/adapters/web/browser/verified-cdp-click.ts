import type { CDPSession, Locator, Page } from "playwright-core";

export type VerifiedClickState = "satisfied" | "ready" | "unsafe";
export type VerifiedClickResult = "playwright" | "already-satisfied" | "cdp";

export interface VerifiedCdpClickOptions {
  readonly timeoutMs: number;
  readonly fallbackTimeoutMs?: number;
  readonly signal?: AbortSignal;
  /**
   * Optional provider-owned verification after Playwright acknowledges input.
   * A TimeoutError here enters the same guarded recovery path as click timeout.
   * Resolving this callback must mean the intended UI postcondition is satisfied.
   */
  readonly verifyPlaywright?: () => Promise<void>;
  /**
   * Provider-owned postcondition. "ready" must mean that repeating the
   * action is safe; unknown or ambiguous state must return "unsafe".
   */
  readonly readState: () => Promise<VerifiedClickState>;
}

interface ClickPoint {
  x: number;
  y: number;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Browser click aborted", "AbortError");
  }
}

async function bounded<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("CDP click fallback deadline exceeded")),
          Math.max(1, timeoutMs),
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Shared opt-in fallback for a reversible UI action with an observable
 * postcondition. Never retries non-timeout failures or an ambiguous action.
 * Uses only the caller's Page; does not activate another tab, bypass an
 * overlay, synthesize DOM clicks, or change browser focus.
 *
 * Do not use for sending prompts or other non-idempotent actions without
 * a provider-specific proof that a second dispatch is safe.
 */
export async function clickWithVerifiedCdpFallback(
  page: Page,
  locator: Locator,
  options: VerifiedCdpClickOptions,
): Promise<VerifiedClickResult> {
  assertNotAborted(options.signal);
  let inputAcknowledged = false;
  try {
    await locator.click({ timeout: options.timeoutMs });
    assertNotAborted(options.signal);
    inputAcknowledged = true;
    await options.verifyPlaywright?.();
    assertNotAborted(options.signal);
    return "playwright";
  } catch (error) {
    assertNotAborted(options.signal);
    if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;

    const deadline = Date.now() + (options.fallbackTimeoutMs ?? 4_000);
    const remaining = () => Math.max(0, deadline - Date.now());
    const step = async <T>(task: () => Promise<T>): Promise<T> => {
      assertNotAborted(options.signal);
      if (remaining() <= 0) throw new Error("CDP click fallback deadline exceeded");
      const result = await bounded(task(), remaining());
      assertNotAborted(options.signal);
      return result;
    };

    let session: CDPSession | undefined;
    let handle: Awaited<ReturnType<Locator["elementHandle"]>> | undefined;
    let pressed = false;
    let released = false;
    let point: ClickPoint | null = null;
    const dispose = (task: Promise<unknown>) => bounded(task, 500).catch(() => {});

    try {
      const initialState = await step(options.readState);
      if (initialState === "satisfied") return "already-satisfied";
      if (initialState !== "ready") throw new Error("Action state is ambiguous");

      const context = page.context();
      if (typeof context.newCDPSession !== "function") {
        throw new Error("CDP is unavailable for this browser");
      }

      // Dispose sessions/handles that arrive after the fallback deadline.
      const pendingSession = context.newCDPSession(page);
      try {
        session = await step(() => pendingSession);
      } catch (cause) {
        void pendingSession.then(value => dispose(value.detach()), () => {});
        throw cause;
      }
      const pendingHandle = locator.elementHandle({ timeout: Math.max(1, remaining()) });
      try {
        handle = await step(() => pendingHandle);
      } catch (cause) {
        void pendingHandle.then(value => dispose(value.dispose()), () => {});
        throw cause;
      }
      const element = handle;
      const readPoint = () => element.evaluate((el): ClickPoint | null => {
        // CDP mouse coordinates are relative to the main frame viewport.
        if (!el.isConnected || window !== window.top) return null;
        if (el.closest(':disabled, [aria-disabled="true"], [inert]')) return null;
        const style = getComputedStyle(el);
        if (style.visibility !== "visible" || style.display === "none" ||
            style.pointerEvents === "none") return null;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        if (!Number.isFinite(x) || !Number.isFinite(y) ||
            x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
          return null;
        }
        const hit = document.elementFromPoint(x, y);
        if (!hit || (hit !== el && !el.contains(hit))) return null;
        return { x, y };
      });

      const beforeMove = await step(options.readState);
      if (beforeMove === "satisfied") return "already-satisfied";
      if (beforeMove !== "ready") throw new Error("Action state changed");
      point = await step(readPoint);
      if (!point) throw new Error("Target is not safely clickable");
      const cdp = session;
      const coordinates = point;
      await step(() => cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        ...coordinates,
        button: "none",
        buttons: 0,
      }));

      // A late Playwright action or hover may have opened the menu already.
      const afterMove = await step(options.readState);
      if (afterMove === "satisfied") return "already-satisfied";
      if (afterMove !== "ready") throw new Error("Action state changed after mouse move");
      const currentPoint = await step(readPoint);
      if (!currentPoint || Math.abs(currentPoint.x - coordinates.x) > 1 ||
          Math.abs(currentPoint.y - coordinates.y) > 1) {
        throw new Error("Target moved or became obstructed");
      }
      assertNotAborted(options.signal);
      pressed = true;
      await step(() => cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        ...coordinates,
        button: "left",
        buttons: 1,
        clickCount: 1,
      }));
      // Release even if the action took effect on pointerdown.
      await step(() => cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...coordinates,
        button: "left",
        buttons: 0,
        clickCount: 1,
      }));
      released = true;

      while (remaining() > 0) {
        const state = await step(options.readState);
        if (state === "satisfied") return "cdp";
        await step(() => new Promise<void>(resolve => setTimeout(resolve, 75)));
      }
      throw new Error("CDP click postcondition was not confirmed");
    } catch (cause) {
      assertNotAborted(options.signal);
      // Preserve the original Playwright failure and provide fallback context.
      throw new Error(
        `${inputAcknowledged ? "Playwright click postcondition timed out" : "Playwright click timed out"}; CDP fallback failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause: error },
      );
    } finally {
      // Never leave a pressed mouse button behind on timeout or cancellation.
      // No second mousePressed is issued under any circumstance.
      if (session && pressed && !released && point) {
        await dispose(session.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          ...point,
          button: "left",
          buttons: 0,
          clickCount: 1,
        }));
      }
      if (handle) await dispose(handle.dispose());
      if (session) await dispose(session.detach());
    }
  }
}
