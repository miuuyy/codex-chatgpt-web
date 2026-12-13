import type { Page, Response } from "playwright-core";
import { ChatGptWebAdapterError } from "./adapter-error";

/** Explicit evidence from the current top-level ChatGPT navigation, never transcript text or a generic 403. */
export function challengeNavigation(response: Pick<Response, "url" | "headers"> | null): boolean {
  try {
    return !!response && new URL(response.url()).origin === "https://chatgpt.com"
      && response.headers()["cf-mitigated"]?.toLowerCase() === "challenge";
  } catch { return false; }
}

export async function challengeInterstitial(page: Page): Promise<boolean> {
  try {
    if (new URL(page.url()).origin !== "https://chatgpt.com") return false;
    if (!/^just a moment(?:\.{3}|…)?$/i.test((await page.title()).trim())) return false;
    // Require a real visible interstitial control in addition to the precise document title.
    return await page.locator("form#challenge-form, #cf-challenge-running, #challenge-stage").first().isVisible();
  } catch { return false; }
}

export function securityCheckError(held = false): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(held
    ? "ChatGPT requires human verification. Open the private operator console and inspect the held CamoFox tab. Close that tab when finished. Nothing will be resent; check for prior actions before starting a new request."
    : "ChatGPT requires human verification. Use the private operator console if enabled, or complete the check in the signed-in browser. Nothing will be resent; check for prior actions before starting a new request.",
  { status: 403, errorType: "permission_error", code: "chatgpt_security_check", retryable: false });
}

type HeldPage = Pick<Page, "isClosed" | "once" | "bringToFront">;

/** In console mode the whole display is one operator trust boundary. Never queue a request for later. */
export class OperatorHandoff {
  private busy = false;
  private held?: HeldPage;

  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.held && !this.held.isClosed()) throw securityCheckError(true);
    if (this.busy) throw new ChatGptWebAdapterError(
      "The operator console is reserved by another browser operation. This request was not queued or sent.",
      { status: 409, errorType: "invalid_request_error", code: "operator_console_busy", retryable: false },
    );
    this.busy = true;
    try { return await operation(); }
    finally { this.busy = false; }
  }

  async retain(page: HeldPage): Promise<boolean> {
    if (page.isClosed() || this.held && !this.held.isClosed()) return false;
    this.held = page;
    page.once("close", () => { if (this.held === page) this.held = undefined; });
    // Only the operator interacts with the check. On close, future explicit requests may start;
    // there is deliberately no timer, reload, response to the widget or continuation of this turn.
    await page.bringToFront().catch(() => {});
    return !page.isClosed();
  }
}

export const operatorHandoff = new OperatorHandoff();
