import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { observeChatGptAttachmentUploads } from "./attachment-upload";
import { chatGptResponseStructureLogEntries, chatGptResponseStructures } from "./browser-response-structure";
import { chatGptInteractionState } from "./browser-interaction-state";
import { BrowserDiagnosticHistory } from "./browser-diagnostic-history";
import { ChatGptStreamDiagnostics } from "./stream-diagnostics";
import { readChatGptUserMessage } from "./browser-user-message";
import { validateSkillFiles } from "./skill-attachments";
import { detectChatGptLimitsPlan, readChatGptUsageAccount, readChatGptUsageModel, supportsChatGptUsageTracking, type ChatGptUsageModel } from "./limits";
import { chromium, type Browser, type BrowserContext, type JSHandle, type Locator, type Page, type Request, type Response } from "playwright-core";
import {
  atomicWriteFile,
  CHATGPT_CONNECTOR_NAME,
  defaultChromeExecutable,
  DEV_CHATGPT_CONNECTOR_NAME,
  expandUserPath,
  getConfigDir,
  isLegacyChatGptConnectorName,
  legacyChatGptConnectorMigrationMessage,
  LEGACY_CHATGPT_CONNECTOR_NAMES,
} from "../../config";
import { CHATGPT_STOPPED_THINKING_LABELS } from "./ui-labels";
import type { CodexProviderConfig } from "../../types";
import { parseDataUrl } from "../image";
import {
  ChatGptMarkdownBuffer,
  ChatGptMarkdownConsistencyError,
  type ChatGptMarkdownSegment,
} from "./markdown";
import {
  CHATGPT_WEB_LUNA_MODEL_ID,
  CHATGPT_WEB_MODEL_ID,
  resolveChatGptWebModelMode,
  type ChatGptWebCapabilities,
  type ChatGptWebModelMode,
} from "./model";
import {
  CHATGPT_MAX_INPUT_IMAGES,
  type CompiledChatGptWebPrompt,
  type ChatGptWebPromptImage,
  type ChatGptWebMultipartStage,
} from "./prompt";
import {
  assertAuthenticatedChatGptPage,
  assertNewChatPage,
  chatGptNewChatUrl,
  detectChatGptAccountCapabilities,
  readChatGptEffortCapabilities,
  waitForChatGptEffortControl,
} from "../../chatgpt-session";
import {
  chatGptAssistantTurnSelector,
  chatGptTurnContainerSelector,
  CHATGPT_ASSISTANT_TURN_SELECTOR,
  CHATGPT_COMPLETION_ACTION_SELECTOR,
  CHATGPT_USER_TURN_SELECTOR,
} from "../../chatgpt-ui/turns";
import {
  chatGptAttachmentPreview,
  chatGptStopButton,
  chatGptThinkButtons,
  CHATGPT_THINK_BUTTON_SELECTOR,
  CHATGPT_COMPOSER_SELECTOR,
  CHATGPT_STOP_BUTTON_SELECTOR,
  CHATGPT_SEND_BUTTON_SELECTOR,
} from "../../chatgpt-ui/composer";
import {
  CHATGPT_UI_VARIANT_SELECTORS,
  chatGptUiVariantCounts,
  validateChatGptUiVariantCounts,
} from "../../chatgpt-ui/observations";
import {
  CHATGPT_EFFORT_CONTROL_SELECTOR,
  CHATGPT_EFFORT_ITEM_SELECTOR,
  chatGptLockedEffortMessage,
  chatGptModelOption,
  disabledRowTooltip,
  chatGptLockedEffortPanel,
  waitForChatGptEffortRange,
  CHATGPT_EFFORT_SLIDER_CONTAINER_SELECTOR,
  activateChatGptEffortMenu,
  CHATGPT_ACTIVE_EFFORT_SLIDER_SELECTOR,
  readChatGptEffortSnapshot,
} from "../../chatgpt-ui/model-picker";
import { loginVerificationMarkerPath } from "../../browser-login";
import {
  connectLauncherBrowserHost,
  LauncherBrowserTurnCancelledError,
  LauncherRetainedConversationUnavailableError,
  LauncherBrowserTurnOwnerLostError,
  LAUNCHER_TURN_HEARTBEAT_INTERVAL_MS,
  LAUNCHER_TURN_HEARTBEAT_TIMEOUT_MS,
  notifyLauncherTurn,
} from "../../launcher-browser-host";
import { checkChatGptWebTransport } from "./transport-budget";
import { LauncherBrowserHelperClient } from "./launcher-helper-client";
import { openCamofoxBrowser } from "./camofox-page-shim";
import { assertChatGptModelFamily, chatGptModelFamilyMatches, hasConfirmedLockedInstant, selectChatGptModelFamily } from "./model-selection";
import { MAX_CHATGPT_BROWSER_TABS } from "./concurrency";
import {
  ChatGptCompactionHandoffAccepted,
  ChatGptWebAdapterError,
  chatGptBrowserTabClosedError,
  chatGptRetainedConversationUnavailableError,
  chatGptStoppedThinkingError,
  chatGptResponseIncompleteError,
  chatGptToolApprovalRequiredError,
} from "./adapter-error";
import {
  ChatGptLunaCheckpointStream,
  type CapturedChatGptLunaCheckpoint,
} from "./rolling-checkpoint";
import {
  chatGptExternalProgressIsLive,
  chatGptExternalToolCallsAreInFlight,
} from "./turn-progress";
import type {
  ChatGptExternalTurnProgressSnapshot,
  ChatGptTurnProgressReader,
} from "./turn-progress";

export { MAX_CHATGPT_BROWSER_TABS } from "./concurrency";

const workers = new Map<string, ChatGptBrowserWorker>();

export async function closeChatGptBrowserWorkers(): Promise<void> {
  const active = [...workers.values()];
  workers.clear();
  const results = await Promise.allSettled(active.map(worker => worker.close()));
  const failures = results
    .filter((result): result is PromiseRejectedResult => result.status === "rejected")
    .map(result => result.reason);
  if (failures.length > 0) {
    throw new AggregateError(failures, `${failures.length} ChatGPT browser worker(s) failed to close`);
  }
}

export const CHATGPT_RESPONSE_DOM_GRACE_MS = 60_000;
/**
 * How long a staged Bigger Context part may take to produce its assistant turn. A staged part is two
 * orders of magnitude larger than an ordinary prompt and ChatGPT reads all of it before answering.
 * No MCP activity exists while that inert part is being ingested, so the response grace matches
 * the bounded staged-send budget.
 */
export const CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS = 180_000;
export const CHATGPT_EMPTY_RESPONSE_GRACE_MS = 10_000;
// #885 includes a final arriving 125 seconds after Stop and other progress disappeared.
// Absence of those controls is an uncertain idle state, not a completed or failed response.
// Use the same bounded inactivity window as stalled MCP work; explicit errors, empty
// completed responses and vanished DOM retain their own shorter checks.
export const CHATGPT_COMPLETION_ACTION_GRACE_MS = 10 * 60_000;
export const CHATGPT_COMPLETION_SETTLE_MS = 2_000;
export const CHATGPT_TOOL_CONFIRMATION_TIMEOUT_MS = 60_000;
export const MAX_CHATGPT_CONNECTOR_TRIGGER_ATTEMPTS = 3;
const CHATGPT_CONNECTOR_MENTION_QUERY = "@codex";
const CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS = 10_000;
const CHATGPT_SMOKE_TEXT = "Reply with exactly: CODEX WEB GPT READY";
const CHATGPT_SMOKE_EXPECTED = "CODEX WEB GPT READY";
/**
 * ChatGPT applies composer state asynchronously, and a fast host can reach the next step before the
 * editor has taken the previous one. This is headroom for that, not a readiness check.
 */
export const CHATGPT_UI_SETTLE_MS = 250;
export const CHATGPT_SEND_ENABLE_GRACE_MS = 5_000;

const CHATGPT_DOM_REVISION_ATTRIBUTES = [
  "aria-hidden",
  "aria-label",
  "aria-busy",
  "aria-disabled",
  "aria-expanded",
  "class",
  "data-item-anchor",
  "data-is-last-node",
  "data-language",
  "data-message-author-role",
  "data-state",
  "data-streaming-response-status",
  "data-testid",
  "data-turn",
  "data-turn-id",
  "data-turn-id-container",
  "data-turn-key",
  "data-conversation-role",
  "data-chatgpt-agent-turn-start",
  "data-content-search-unit-key",
  "data-user-message-bubble",
  "data-markdown-text-style",
  "data-markdown-text-tone",
  "disabled",
  "hidden",
  "inert",
  "open",
  "role",
  "start",
  "style",
] as const;

const settleChatGptUi = (): Promise<void> => (
  new Promise(resolveSettle => setTimeout(resolveSettle, CHATGPT_UI_SETTLE_MS))
);

// Bounded recovery for a Cloudflare "Just a moment..." interstitial served instead of the
// ChatGPT app during new-chat preparation. Reload-and-retry only while pre-submission: this
// code path never runs after Send, so a recovery reload cannot discard submitted work. The
// desktop launcher uses the same reload-on-challenge idea (but refuses mid-turn).
const CHATGPT_CF_RECOVERY_DELAY_MS = 1_500;
const CHATGPT_CF_RECOVERY_MAX_ATTEMPTS = 3;

async function isCloudflareChallengePage(page: Page): Promise<boolean> {
  try {
    if (/just a moment/i.test(await page.title())) return true;
    const markers = page.locator('iframe[src*="challenges.cloudflare.com"], #challenge-form, #cf-challenge-running');
    return (await markers.count()) > 0;
  } catch {
    return false;
  }
}

// Headless Chromium is flagged as automation, which is what triggers the Cloudflare
// interstitial. Disguise the highest-signal automation flags so a managed challenge can
// auto-solve instead of hard-blocking. Runs in every page of the context via addInitScript.
export function cloudflareStealthInit(): void {
  try { Object.defineProperty(navigator, "webdriver", { get: () => false, configurable: true }); } catch {}
  try { Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en"], configurable: true }); } catch {}
  try { Object.defineProperty(navigator, "plugins", { get: () => [{ length: 5 }], configurable: true }); } catch {}
  try {
    const query = navigator.permissions.query.bind(navigator.permissions);
    // @ts-ignore
    navigator.permissions.query = (descriptor: PermissionDescriptor) =>
      descriptor && descriptor.name === "notifications" ? Promise.resolve("granted" as PermissionState) : query(descriptor);
  } catch {}
  try { if (typeof window !== "undefined" && !(window as any).chrome) (window as any).chrome = { runtime: {} }; } catch {}
}

const CHATGPT_CF_AUTOSOLVE_TIMEOUT_MS = 10_000;
const CHATGPT_CF_AUTOSOLVE_POLL_MS = 500;

// Wait for a Cloudflare challenge to clear on its own (managed challenges often auto-solve)
// so a reload doesn't reset a solvable challenge. Returns false if it is still challenged.
export async function waitForCloudflareChallengeToClear(
  page: Page,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (abortSignal?.aborted) throw new DOMException("ChatGPT turn aborted", "AbortError");
    if (!(await isCloudflareChallengePage(page))) return true;
    await new Promise(resolve => setTimeout(resolve, CHATGPT_CF_AUTOSOLVE_POLL_MS));
  }
  return !(await isCloudflareChallengePage(page));
}

class ChatGptConnectorCatalogStaleError extends Error {
  constructor(
    readonly appName: string,
    readonly triggerAttempts: number,
  ) {
    super(`ChatGPT connector catalog is missing ${JSON.stringify(appName)}`);
    this.name = "ChatGptConnectorCatalogStaleError";
  }
}

interface ChatGptConnectorAttemptBudget {
  triggerAttempts: number;
}

function chatGptConnectorUnavailableError(message: string): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(message, {
    status: 424,
    errorType: "connector_error",
    code: "connector_not_found",
    retryable: false,
  });
}

const CHATGPT_MODEL_CONTROL_UNAVAILABLE_MESSAGE = "ChatGPT model controls are unavailable. Reload ChatGPT and retry the task.";

function chatGptModelControlUnavailableError(diagnostic: string): Error {
  return new Error(CHATGPT_MODEL_CONTROL_UNAVAILABLE_MESSAGE, { cause: new Error(diagnostic) });
}

function unconfirmedLockedInstantError(): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    "ChatGPT could not confirm GPT-6 Instant in the model picker. The message was not sent.",
    { status: 400, errorType: "invalid_request_error", code: "model_version_unavailable", retryable: false },
  );
}

function chatGptModelControlUnavailableAdapterError(diagnostic: string, detail?: string): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    detail ? `${CHATGPT_MODEL_CONTROL_UNAVAILABLE_MESSAGE} ChatGPT: ${detail}` : CHATGPT_MODEL_CONTROL_UNAVAILABLE_MESSAGE,
    {
      status: 502,
      errorType: "server_error",
      code: "upstream_server_error",
      retryable: false,
      cause: new Error(diagnostic),
    },
  );
}

export async function chatGptUnavailableProDetail(menu: Locator): Promise<string | undefined> {
  // Pro is the product label in the picker. Its linked tooltip supplies the site's own
  // localized explanation/date; do not search the conversation or infer a reset time.
  return disabledRowTooltip(menu.getByRole("menuitemradio", { name: "Pro", exact: true }).filter({ visible: true }));
}

const CHATGPT_CONNECTOR_CLEANUP_TIMEOUT_MS = 5_000;

class ChatGptConnectorDeadlineError extends Error {
  constructor() {
    super("ChatGPT connector cleanup exceeded its readiness deadline");
    this.name = "ChatGptConnectorDeadlineError";
  }
}

class ChatGptPersistentBrowserStateError extends AggregateError {
  constructor(errors: Iterable<unknown>, message: string) {
    super(errors, message);
    this.name = "ChatGptPersistentBrowserStateError";
  }
}

function remainingChatGptConnectorMs(deadline: number, signal?: AbortSignal): number {
  if (signal?.aborted) throw new DOMException("ChatGPT connector cleanup aborted", "AbortError");
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new ChatGptConnectorDeadlineError();
  return remaining;
}

async function waitForChatGptConnectorPoll(
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    await new Promise(resolve => setTimeout(resolve, timeoutMs));
    return;
  }
  if (signal.aborted) throw new DOMException("ChatGPT connector cleanup aborted", "AbortError");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new DOMException("ChatGPT connector cleanup aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function runChatGptConnectorCleanup<T>(
  operation: (deadline: number, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + CHATGPT_CONNECTOR_CLEANUP_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
  timer.unref?.();
  try {
    return await operation(deadline, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function pressChatGptConnectorEscape(
  page: Page,
  deadline: number,
  signal: AbortSignal,
): Promise<void> {
  const remainingMs = remainingChatGptConnectorMs(deadline, signal);
  if (remainingMs <= 0) throw new Error("ChatGPT connector cleanup timed out");
  await withBrowserTurnAbort(page.keyboard.press("Escape"), signal);
}

export class ChatGptPromptAttachmentIntegrityError extends ChatGptWebAdapterError {
  constructor(message: string, cause?: unknown) {
    super(message, {
      status: 502,
      errorType: "server_error",
      code: "prompt_attachment_integrity",
      retryable: false,
      cause,
    });
    this.name = "ChatGptPromptAttachmentIntegrityError";
  }
}

const chatGptRateLimitDialog = (page: Page): Locator => page.locator('[role="dialog"]')
  .filter({ hasText: /Too many requests|太多要求|太多请求|リクエストが多すぎます|요청이 너무 많습니다|요청을 너무 빠르게|너무 많은 요청/i })
  .filter({ hasText: /making requests too quickly|過於頻繁|过于频繁|リクエストの頻度が高すぎます|요청을 너무 빠르게|요청이 너무 많습니다|너무 많은 요청/i })
  .last();

export async function throwIfChatGptRateLimitDialog(page: Page): Promise<void> {
  const dialog = chatGptRateLimitDialog(page);
  if (!await dialog.isVisible().catch(() => false)) return;

  const acknowledge = dialog.getByRole("button", { name: /^(Got it|知道了|了解|알겠습니다|확인)$/ }).last();
  if (await acknowledge.isVisible().catch(() => false)) {
    try {
      await acknowledge.press("Enter");
    } catch (error) {
      throw new ChatGptWebAdapterError(
        `ChatGPT rate limit: too many requests, and the dialog could not be dismissed (${error instanceof Error ? error.message : String(error)}). Try again in a few minutes.`,
        { status: 429, errorType: "rate_limit_error", code: "rate_limit_exceeded", retryable: false },
      );
    }
  }
  // Dismissing the modal does not prove the account cooldown has cleared. Keep this failure
  // replayable in the adapter so native reconnects cannot start more browser submissions.
  throw new ChatGptWebAdapterError(
    "ChatGPT rate limit: too many requests. Try again in a few minutes.",
    { status: 429, errorType: "rate_limit_error", code: "rate_limit_exceeded", retryable: false },
  );
}

type ChatGptTextScope = Pick<Locator, "getByText" | "getByTestId">;

const chatGptSubscriptionFailureAlert = (page: Page): Locator => page
  .locator('[role="alert"]')
  .filter({ hasText: /Failed to load subscription/i })
  .last();

const chatGptExpiredSessionAlert = (page: Page): Locator => page
  .locator('[role="alert"], [role="dialog"]')
  .filter({ hasText: /Your session has expired|你的工作階段已過期|您的工作階段已過期|你的会话已过期|您的会话已过期/i })
  .last();

export async function throwIfChatGptSessionFailureAlert(page: Page): Promise<void> {
  if (await chatGptExpiredSessionAlert(page).isVisible().catch(() => false)) {
    throw new ChatGptWebAdapterError(
      "The ChatGPT session has expired. Sign in again in Codex Web GPT.",
      { status: 401, errorType: "authentication_error", code: "chatgpt_session_expired", retryable: false },
    );
  }
  if (!await chatGptSubscriptionFailureAlert(page).isVisible().catch(() => false)) return;
  throw new ChatGptWebAdapterError(
    "ChatGPT could not load the account subscription. Reload ChatGPT inside the launcher and retry; sign out only if the error persists.",
    { status: 503, errorType: "server_error", code: "chatgpt_subscription_unavailable", retryable: true },
  );
}

const chatGptTerminalErrorAlert = (scope: ChatGptTextScope): Locator => scope
  .getByText(/Something went wrong[\s\S]*help\.openai\.com/i)
  .last();

// ChatGPT can reject an input with either HTTP 413 or a terminal error event inside HTTP 200 SSE.
// Observe only browser-issued submissions from this owned page after Send is activated;
// an old response, another tab, or a background endpoint cannot classify this turn.
export class ChatGptSubmissionRejectionObserver {
  private page?: Page;
  private generation = 0;
  private readonly requests = new Set<Request>();
  private readonly streams = new Map<Request, Response>();
  private checks: Array<Promise<ChatGptWebAdapterError | undefined>> = [];
  private alertBaselineCaptured = false;
  private sawOwnedRequest = false;
  private alertFailure?: ChatGptWebAdapterError;

  constructor(private readonly onRejected?: (error: ChatGptWebAdapterError) => void) {}

  private readonly onRequest = (request: Request): void => {
    if (!this.page || request.method() !== "POST"
      || request.url() !== "https://chatgpt.com/backend-api/f/conversation"
      || request.frame() !== this.page.mainFrame()) return;
    this.requests.add(request);
    this.sawOwnedRequest = true;
  };

  private readonly onResponse = (response: Response): void => {
    if (!this.requests.delete(response.request())) return;
    const contentType = response.headers()["content-type"];
    if (response.status() === 429) {
      // This is the current owned conversation POST, not telemetry or another tab.
      // No response body is necessary, and the bridge must not resend the prompt.
      const error = new ChatGptWebAdapterError(
        "ChatGPT rate limit: too many requests. Wait before sending another request.",
        { status: 429, errorType: "rate_limit_error", code: "rate_limit_exceeded", retryable: false },
      );
      this.checks.push(Promise.resolve(error));
      this.onRejected?.(error);
      return;
    }
    if (response.status() === 403 && response.headers()["cf-mitigated"]?.toLowerCase() === "challenge") {
      const error = new ChatGptWebAdapterError(
        "ChatGPT blocked this request with a browser security check. Open ChatGPT in the launcher, complete any check shown there, then retry.",
        { status: 403, errorType: "permission_error", code: "chatgpt_security_check", retryable: false },
      );
      this.checks.push(Promise.resolve(error));
      this.onRejected?.(error);
      return;
    }
    if (response.status() === 200 && contentType?.includes("text/event-stream")) {
      this.streams.set(response.request(), response);
      return;
    }
    if (response.status() !== 413 || !contentType?.includes("application/json")) return;
    this.observeRejection(response.json().then(body => body?.detail?.code === "message_length_exceeds_limit"));
  };

  private readonly onRequestFinished = (request: Request): void => {
    const response = this.streams.get(request);
    this.streams.delete(request);
    this.requests.delete(request);
    if (!response) return;
    // Read only after the stream ends. A long-running successful response must not hold up
    // failure() or run into a response-body timeout while it is still generating.
    this.observeRejection(response.text().then(body => body.split(/\r?\n\r?\n/).some(block => {
      const data = block.split(/\r?\n/)
        .filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data || data === "[DONE]") return false;
      try {
        const event = JSON.parse(data);
        // These are top-level service fields, not model text or a localized error message.
        return event?.error_code === "input_too_large" && event?.error_reason === "last_user_message"
          && typeof event?.error === "string" && event.error.length > 0;
      } catch {
        return false;
      }
    })));
  };

  private readonly onRequestFailed = (request: Request): void => {
    this.requests.delete(request);
    this.streams.delete(request);
  };

  private observeRejection(check: Promise<boolean>): void {
    const generation = this.generation;
    this.checks.push(withChatGptBrowserObservationTimeout(check, 3_000)
      .then(rejected => {
        if (generation !== this.generation || !rejected) return undefined;
        const error = this.sizeError();
        this.onRejected?.(error);
        return error;
      })
      // Unreadable or unfamiliar responses do not establish a size rejection. The normal
      // bound-response DOM error remains authoritative in that case.
      .catch(() => undefined));
  }

  private sizeError(): ChatGptWebAdapterError {
    return new ChatGptWebAdapterError(
      "ChatGPT rejected this message because it exceeds the selected mode's input-size limit. Reduce the context or compact with another model before retrying.",
      { status: 400, errorType: "invalid_request_error", code: "context_length_exceeded", retryable: false },
    );
  }

  /** #1037: the stream projection read a size rejection from a stream ChatGPT then cancelled. */
  observeStreamSizeRejection(): void {
    if (!this.page || !this.sawOwnedRequest) return;
    this.observeRejection(Promise.resolve(true));
  }

  /** Capture before Send. Product alerts can replace every turn, outside the bound response. */
  async captureAlertBaseline(): Promise<void> {
    if (!this.page) throw new Error("Cannot capture submission alerts before observing its page");
    const generation = this.generation;
    try {
      await this.page.evaluate(() => {
        const name = "__chatGptSizeBaseline__";
        const errors = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[role="alert"]')]
          .filter(element => !element.closest('.markdown, [data-turn-key], [data-turn-id-container], [data-message-author-role], [data-user-message-bubble], [contenteditable="true"]')
            && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
            && /^The message you submitted was too long(?:, please edit it and resubmit)?\.$/.test(element.innerText.trim()));
        const initial = new WeakSet(errors());
        (window as any)[name] = { hasNewSizeError: () => errors().some(element => !initial.has(element)) };
      });
    } catch {
      // A mock/unreadable page cannot establish a baseline; the normal DOM size
      // error remains authoritative, and a failed baseline must not abort the turn.
      return;
    }
    if (generation !== this.generation) {
      await this.page.evaluate(() => { delete (window as any)["__chatGptSizeBaseline__"]; }).catch(() => {});
      return;
    }
    this.alertBaselineCaptured = true;
  }

  begin(page: Page): void {
    this.dispose();
    this.checks = [];
    this.page = page;
    page.on("request", this.onRequest);
    page.on("response", this.onResponse);
    page.on("requestfinished", this.onRequestFinished);
    page.on("requestfailed", this.onRequestFailed);
  }

  async failure(): Promise<ChatGptWebAdapterError | undefined> {
    const networkFailure = (await Promise.all(this.checks)).find(error => error !== undefined);
    if (networkFailure) return networkFailure;
    if (!this.alertFailure && this.alertBaselineCaptured && this.sawOwnedRequest && this.page) {
      const generation = this.generation;
      const rejected = await withChatGptBrowserObservationTimeout(
        this.page.evaluate(() => Boolean((window as any)["__chatGptSizeBaseline__"]?.hasNewSizeError())),
      ).catch(() => false);
      // A closed/replaced document or an old stage never establishes a current size rejection.
      if (generation === this.generation && rejected) {
        this.alertFailure = this.sizeError();
        this.onRejected?.(this.alertFailure);
      }
    }
    return this.alertFailure;
  }

  /** An owned successful conversation stream is still open, even if Stop is absent. */
  hasActiveResponse(): boolean {
    return this.streams.size > 0 && this.page !== undefined && !this.page.isClosed();
  }

  dispose(): void {
    this.generation += 1;
    this.page?.off("request", this.onRequest);
    this.page?.off("response", this.onResponse);
    this.page?.off("requestfinished", this.onRequestFinished);
    this.page?.off("requestfailed", this.onRequestFailed);
    void this.page?.evaluate(() => { delete (window as any)["__chatGptSizeBaseline__"]; }).catch(() => {});
    this.page = undefined;
    this.requests.clear();
    this.streams.clear();
    this.alertBaselineCaptured = false;
    this.sawOwnedRequest = false;
    this.alertFailure = undefined;
  }
}

type SelectedChatGptWebModelMode = ChatGptWebModelMode & {
  modelFamily?: "5.6" | "6" | "6.2";
  selection?: { url: string; label: string };
  lockedInstant?: true;
  usageModel?: ChatGptUsageModel;
};

export async function throwIfChatGptTerminalErrorAlert(scope: ChatGptTextScope): Promise<void> {
  if (await scope.getByTestId("regenerate-thread-error-button").last().isVisible().catch(() => false)) {
    throw new ChatGptWebAdapterError(
      "ChatGPT displayed an error for this response. Check the ChatGPT tab for the exact error, then retry the turn.",
      { status: 502, errorType: "server_error", code: "upstream_server_error", retryable: true },
    );
  }
  if (!await chatGptTerminalErrorAlert(scope).isVisible().catch(() => false)) return;
  throw new ChatGptWebAdapterError(
    "ChatGPT ended the turn with 'Something went wrong'. Retry the turn.",
    { status: 502, errorType: "server_error", code: "upstream_server_error", retryable: true },
  );
}

/** #929 (2026-10-29): only an explicit service alert in the bound response is evidence. */
export async function throwIfChatGptDeliveryTimeoutAlert(page: Page, response: Locator): Promise<void> {
  // Playwright's locator.evaluateAll is not reliably supported by the CamoFox
  // page shim (it returns HTTP 500 on the turn container after navigation).
  // The delivery-timeout alert is scoped to the single bound response container;
  // read that element with locator.evaluate instead.
  const visible = await response.evaluate(container => {
    if (!container) return false;
    const users = container.querySelectorAll('[data-user-message-bubble]');
    if (container.hasAttribute('data-turn-key') && users.length !== 1) return false;
    return [...container.querySelectorAll('[role="alert"]')].some(alert => {
      if (alert.closest('[data-turn-key], [data-turn-id]') !== container) return false;
      if (users.length === 1 && !(users[0]!.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
      if (alert.closest('.markdown, [data-user-message-bubble], [data-message-author-role="user"], [contenteditable="true"]')) return false;
      for (let node: Element | null = alert; node; node = node.parentElement) {
        if (node.matches('[hidden], [inert], [aria-hidden="true"]')) return false;
      }
      return alert.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        && /^Message delivery timed out\.\s*Please try again\.$/i.test((alert as HTMLElement).innerText.trim());
    });
  }).catch(() => false);
  if (!visible || await chatGptStopButton(page).isVisible()) return;
  throw new ChatGptWebAdapterError(
    "ChatGPT reported that message delivery timed out. Retry the turn.",
    { status: 503, errorType: "server_error", code: "chatgpt_delivery_timeout", retryable: true },
  );
}

export async function throwIfChatGptToolApprovalRequired(scope: Pick<Locator, "locator">): Promise<void> {
  // The current inline card exposes its question in an alert, without one of the
  // approval wrappers used for automatic clicks. Its displayed plugin name can
  // also differ from the configured mention. Detect the blocker independently of
  // click authority; never use this broader observation to grant permission.
  const question = scope
    .locator('[role="alert"]:not(.markdown, .markdown *, [data-message-author-role="user"] *, [data-user-message-bubble], [data-user-message-bubble] *)')
    .getByText(/^Allow ChatGPT to use .+\?$/, { exact: true })
    .filter({ visible: true });
  if (await question.count() > 0) throw chatGptToolApprovalRequiredError();
}

export async function resolveChatGptToolConfirmation(
  page: Page,
  appName: string,
  autoApprove: boolean,
  signal?: AbortSignal,
  timeoutMs = CHATGPT_TOOL_CONFIRMATION_TIMEOUT_MS,
  onVisible?: () => Promise<void>,
  onApprovalPending?: (pending: boolean) => Promise<void>,
): Promise<boolean> {
  const dialogs = page.locator('[role="dialog"], [data-testid="tool-approval-card"], [data-codex-approval-surface="true"]')
    .filter({ has: page.getByText(`Allow ChatGPT to use ${appName}?`, { exact: true }) })
    .filter({ visible: true });
  const dialogCount = await dialogs.count();
  if (dialogCount === 0) return false;
  if (dialogCount !== 1) throw new Error("ChatGPT exposed multiple approvals for the selected connector");
  const dialog = dialogs.first();
  await onVisible?.();
  if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");

  if (autoApprove) {
    // ChatGPT exposes either "Allow once" or the shorter "Allow" for the
    // current one-shot approval. Keep the matcher anchored so persistent
    // actions such as "Always allow" cannot match.
    const allowCurrentAction = dialog
      .getByRole("button", { name: /^Allow(?: once)?$/ })
      .filter({ visible: true });
    const deny = dialog.getByRole("button", { name: "Deny", exact: true }).filter({ visible: true });
    await allowCurrentAction.waitFor({ state: "visible", timeout: 10_000, signal });
    await deny.waitFor({ state: "visible", timeout: 10_000, signal });
    if (await allowCurrentAction.count() !== 1 || await deny.count() !== 1) {
      throw new Error("ChatGPT approval does not expose a unique one-time Allow and Deny action");
    }
    // Saved chats can mount the approval before the requesting message finishes
    // streaming. Submitting it while Stop is present can produce "Invalid conversation body".
    const readyDeadline = Date.now() + timeoutMs;
    while (await chatGptStopButton(page).isVisible()) {
      if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      if (!await dialog.isVisible()) return true;
      if (Date.now() >= readyDeadline) {
        throw new Error("ChatGPT is still preparing the tool request; automatic approval was not sent. Wait for Stop to disappear, then approve the request in ChatGPT.");
      }
      await withBrowserTurnAbort(new Promise(resolveSleep => setTimeout(resolveSleep, 50)), signal);
    }
    if (!await dialog.isVisible()) return true;
    if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    await allowCurrentAction.click({ timeout: 10_000, signal });
    await dialog.waitFor({ state: "hidden", timeout: 10_000, signal });
    return true;
  }

  let approvalError: unknown;
  try {
    await onApprovalPending?.(true);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      if (!await dialog.isVisible().catch(() => false)) return true;
      await new Promise(resolveSleep => setTimeout(resolveSleep, Math.min(100, Math.max(1, deadline - Date.now()))));
    }

    if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    if (!await dialog.isVisible().catch(() => false)) return true;
    throw chatGptToolApprovalRequiredError();
  } catch (error) {
    approvalError = error;
    throw error;
  } finally {
    try {
      await onApprovalPending?.(false);
    } catch (error) {
      if (approvalError === undefined) throw error;
      // A closed tab can reject the final update. Preserve the original failure;
      // releasing the turn also removes its pending-approval state.
      console.warn(`[chatgpt-web] could not clear tool approval status: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export const browserStageTimeouts = {
  browserPage: 60_000,
  newChatPreparation: 150_000,
  effortSelection: 120_000,
  promptAttachment: 60_000,
  fileAttachment: 120_000,
  // Inline prompts can be as large as Bigger Context stages. Both need the same bounded
  // acceptance budget; transport selection must not cut off an already submitted large prompt.
  send: 180_000,
  // Staging asks for one transaction-bound acknowledgement, not an open-ended model answer.
  multipartStageAcknowledgement: CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS,
} as const;

/**
 * Detects that this process was suspended (system sleep) by watching for gaps in a steady tick.
 * On Apple Silicon the monotonic clock keeps advancing through sleep, so elapsed time alone cannot
 * distinguish "the stage really took 15 minutes" from "the machine slept for 14 of them" — and a
 * stage budget charged for slept time cancels turns that never got their budget awake.
 */
export class ChatGptSuspensionClock {
  private suspendedTotalMs = 0;
  private lastTickAt: number;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly tickIntervalMs = 1_000,
    private readonly gapThresholdMs = 5_000,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.lastTickAt = this.now();
  }

  start(): void {
    if (this.timer) return;
    this.lastTickAt = this.now();
    this.timer = setInterval(() => this.tick(this.now()), this.tickIntervalMs);
    this.timer.unref?.();
  }

  /** Exposed for tests; production ticks come from the interval above. */
  tick(now: number): void {
    const gap = now - this.lastTickAt;
    this.lastTickAt = now;
    if (gap >= this.gapThresholdMs) this.suspendedTotalMs += gap - this.tickIntervalMs;
  }

  suspendedMs(): number {
    // An expired deadline can run before the interval's first tick after resume.
    // Observe that gap here, using the same monotonic clock as the stage budgets.
    this.tick(this.now());
    return this.suspendedTotalMs;
  }
}

export const chatGptSuspensionClock = new ChatGptSuspensionClock();

/**
 * How much of a stage budget remains once slept time is refunded. Zero means the stage really
 * consumed its budget while awake and the timeout stands.
 */
export function remainingStageBudgetMs(
  timeoutMs: number,
  elapsedMs: number,
  suspendedMs: number,
): number {
  const awakeMs = elapsedMs - suspendedMs;
  if (awakeMs >= timeoutMs) return 0;
  return Math.max(250, timeoutMs - awakeMs);
}

export const CHATGPT_BROWSER_OBSERVATION_PROBE_TIMEOUT_MS = 5_000;
export const MAX_CHATGPT_BROWSER_PAGE_REBINDS = 2;

export class ChatGptBrowserObservationTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`ChatGPT browser DOM observation did not respond within ${timeoutMs}ms`);
    this.name = "ChatGptBrowserObservationTimeoutError";
  }
}

export async function withChatGptBrowserObservationTimeout<T>(
  operation: Promise<T>,
  timeoutMs = CHATGPT_BROWSER_OBSERVATION_PROBE_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ChatGptBrowserObservationTimeoutError(timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function connectAfterClosingBrowserConnection<T>(
  previousConnection: Pick<Browser, "close"> | undefined,
  connect: () => Promise<T>,
): Promise<T> {
  if (previousConnection) await previousConnection.close();
  return connect();
}

export const CHATGPT_MIN_OPERATIONAL_VIEWPORT = Object.freeze({ width: 320, height: 240 });

async function waitForOperationalChatGptViewport(page: Page, signal?: AbortSignal): Promise<void> {
  try {
    await withBrowserTurnAbort(page.waitForFunction(
      ({ width, height }) => innerWidth >= width && innerHeight >= height,
      CHATGPT_MIN_OPERATIONAL_VIEWPORT,
      { polling: 50, timeout: 10_000 },
    ), signal);
  } catch (error) {
    if (signal?.aborted) throw new DOMException("ChatGPT browser page acquisition aborted", "AbortError");
    throw new Error(
      `ChatGPT browser surface did not expose an operational viewport: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export const CHATGPT_COMPOSER_DOCUMENT_END_KEY = process.platform === "darwin"
  ? "Meta+ArrowDown"
  : "Control+End";
export const CHATGPT_COMPOSER_SELECT_ALL_KEY = process.platform === "darwin"
  ? "Meta+A"
  : "Control+A";

function throwIfPromptAttachmentAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("ChatGPT prompt attachment aborted", "AbortError");
}

function withBrowserTurnAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // The caller already started this operation. Own its eventual rejection even
    // when cancellation wins before we attach the normal settlement handlers.
    void promise.catch(() => {});
    return Promise.reject(new DOMException("ChatGPT web turn aborted", "AbortError"));
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(new DOMException("ChatGPT web turn aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolvePromise, rejectPromise).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

export interface BrowserTurn {
  traceId: string;
  modelId: string;
  reasoning?: string;
  modelFamily?: "5.6" | "6" | "6.2";
  capabilities: ChatGptWebCapabilities;
  prepare: (transactionId?: string) => Promise<CompiledChatGptWebPrompt & { release: () => void }>;
  prepareResume?: (transactionId?: string) => Promise<CompiledChatGptWebPrompt & { release: () => void }>;
  /** Select the Codex Native connector without advertising the ordinary turn tool environment. */
  nativeConnector?: boolean;
  retainConversation?: boolean;
  requireRetainedConversation?: boolean;
  conversationKey?: string;
  onPreparedSelected?: (reused: boolean, transactionId?: string) => void | Promise<void>;
  abortSignal?: AbortSignal;
  onHeartbeat?: () => void;
  /** Positive generation evidence, distinct from an idle helper heartbeat. */
  onGenerationProgress?: () => void;
  /** Send activation is the ambiguity boundary after which a fresh surface must not replay this prompt. */
  onSendActivated?: () => void | Promise<void>;
  /** Semantic submission evidence proved that ChatGPT accepted the prompt. */
  onSubmitted?: () => void | Promise<void>;
  /** One inert Bigger Context stage completed its exact acknowledgement boundary. */
  onMultipartStageAcknowledged?: (stageIndex: number) => void | Promise<void>;
  /** Visible ChatGPT reasoning-summary step titles only; never hidden chain-of-thought. */
  onReasoningSummary?: (text: string, continuation?: boolean) => void;
  /** Stable visible ChatGPT prose between status/tool rows. */
  onCommentary?: (text: string, continuation?: boolean) => void;
  /** Read structured compatibility replies as literal browser text, not Markdown. */
  literalClientToolReply?: boolean;
  /** Only the managed-browser Chat Completions route may recover a complete public reply from its stream. */
  allowStreamReplyRecovery?: boolean;
  /** Append-only, structurally stable final-answer chunks. */
  onTextDelta: (delta: string) => void;
  /** Proven current-turn MCP activity; never response content or completion. */
  externalProgress?: ChatGptTurnProgressReader;
  /** Atomically fences browser completion against concurrent MCP claims in the turn broker. */
  completionFence?: {
    begin(): Promise<number | undefined>;
    commit(revision: number): Promise<boolean>;
  };
  /** Allow one clean pre-submit composer retry for isolated history compaction only. */
  compaction?: boolean;
  /** Require and remove the private Luna checkpoint tail from the visible Markdown stream. */
  captureLunaCheckpoint?: boolean;
  onLunaCheckpoint?: (captured: CapturedChatGptLunaCheckpoint) => void;
}

export function isRecoverableChatGptCompatibilityAnswer(text: string, literalToolReply?: boolean): boolean {
  if (!literalToolReply) return true;
  // Missing DOM is not permission to release a tool call. Allow only a final
  // answer, and leave it as literal JSON for the usual schema validator.
  try {
    const value = JSON.parse(text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1"));
    return value !== null && typeof value === "object"
      && typeof value.answer === "string" && Array.isArray(value.calls) && value.calls.length === 0;
  } catch { return false; }
}

export function chatGptFinalAnswerBuffer(turn: Pick<BrowserTurn, "compaction" | "literalClientToolReply">): ChatGptMarkdownBuffer {
  return new ChatGptMarkdownBuffer(undefined, undefined, turn.compaction ? "complete" : "stream",
    turn.literalClientToolReply ? "literal" : "markdown");
}

interface ChatGptAcknowledgedMultipartStage {
  text: string;
  acknowledgement: string;
  identities: string[];
}

interface ChatGptSubmissionBaseline {
  userTurns: Locator;
  responseTurns: Locator;
  initialTurnIdentities: readonly string[];
  domCache: ChatGptSubmissionDomCache;
  submittedText?: string;
  turnToken?: string;
  acceptedUserIdentity?: string;
  acknowledgedStages?: readonly ChatGptAcknowledgedMultipartStage[];
}

interface ChatGptSubmissionObservationRecovery {
  page: Page;
  baseline: ChatGptSubmissionBaseline;
}

type ChatGptObservationRecovery = (
  attempt: number,
  cause: ChatGptBrowserObservationTimeoutError,
  baseline: ChatGptSubmissionBaseline,
  abortSignal?: AbortSignal,
) => Promise<ChatGptSubmissionObservationRecovery>;

interface ChatGptAssistantTurnBinding {
  identity: string;
  locator: Locator;
  acceptedTurnIdentities: readonly string[];
}

interface ChatGptSubmissionDomState {
  userTurnCount: number;
  assistantTurnCount: number;
  visibleStopButtonCount: number;
  turnIdentities: string[];
  userIdentities: string[];
  responseIdentities: string[];
  observedTurnIdentities: string[];
}

interface ChatGptSubmissionDomCache {
  key?: string;
  snapshot?: ChatGptSubmissionDomState;
  fullScans?: number;
  cacheHits?: number;
}

export interface ResolvedBrowserConfig {
  appName: string;
  browserHost: "managed-chrome" | "launcher" | "camofox";
  browserHostDescriptorPath?: string;
  browserHelperScriptPath?: string;
  browserDiagnosticsPath?: string;
  storageStatePath: string;
  chromeExecutablePath: string;
  camofoxUrl?: string;
  camofoxApiKey?: string;
  camofoxUserId?: string;
  camofoxSessionKey?: string;
  camofoxSeedStorageState?: boolean;
  turnTimeoutMs?: number;
  headed: boolean;
  autoApproveToolCalls: boolean;
  useTemporaryChats: boolean;
}

export function chatGptTurnIsComplete(state: {
  responsePresent: boolean;
  running: boolean;
  currentText: string;
  currentHtml?: string;
  completionActionVisible: boolean;
}): boolean {
  return state.responsePresent
    && !state.running
    && state.currentText.length > 0
    && state.completionActionVisible;
}

export type ChatGptSubmissionEvidence = "user_turn" | "assistant_turn" | "generation_running" | "mcp_tool_call";

export function chatGptSubmissionEvidence(state: {
  initialTurnIdentities: readonly string[];
  userIdentities: readonly string[];
  responseIdentities: readonly string[];
  generationRunning: boolean;
}): ChatGptSubmissionEvidence | undefined {
  if (chatGptNewTurnIdentity(state.initialTurnIdentities, state.userIdentities)) return "user_turn";
  if (chatGptNewTurnIdentity(state.initialTurnIdentities, state.responseIdentities)) return "assistant_turn";
  if (state.generationRunning) return "generation_running";
  return undefined;
}

export async function setChatGptThinkMode(
  composer: Locator,
  enabled: boolean,
  captureDiagnostic?: (checkpoint: string) => Promise<void>,
  abortSignal?: AbortSignal,
): Promise<void> {
  throwIfPromptAttachmentAborted(abortSignal);
  const controls = chatGptThinkButtons(composer);
  let count = await controls.count();
  if (count === 0) {
    // The editor can mount before its controls. Wait for the actual button;
    // typing /think here can become a literal prompt or remove the plugin pill.
    try {
      await controls.first().waitFor({ state: "visible", timeout: 5_000, signal: abortSignal });
    } catch (error) {
      throwIfPromptAttachmentAborted(abortSignal);
      if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
      throw new ChatGptWebAdapterError(
        "ChatGPT's Luna/Think control could not be verified. Run setup again in the launcher, then restart Codex.",
        { status: 409, errorType: "invalid_request_error", code: "chatgpt_model_controls_unavailable", retryable: false, cause: error },
      );
    }
    count = await controls.count();
  }
  if (count === 0) throw new Error("ChatGPT did not expose a visible Think button");
  if (count > 1) throw new Error(`ChatGPT exposed ${count} visible Think controls`);
  const control = controls.first();
  const actionOptions = { signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS };
  let pressed = await control.getAttribute("aria-pressed", actionOptions);
  if (pressed !== "true" && pressed !== "false") {
    throw new Error("ChatGPT Think control has no semantic pressed state");
  }
  const target = enabled ? "true" : "false";
  if (pressed !== target) {
    const composerState = () => composer.evaluate(element => {
      const copy = element.cloneNode(true) as HTMLElement;
      const pills = [...copy.querySelectorAll(
        '[data-id^="plugin:"][data-keyword], [app-mention-path^="app://"][app-mention-display-name][contenteditable="false"]',
      )];
      const connectors = pills.map(pill => (
        pill.getAttribute("data-id") ?? pill.getAttribute("app-mention-path")
      )).sort();
      for (const pill of pills) pill.remove();
      const text = element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
        ? element.value : copy.textContent ?? "";
      return { text: text.trim(), connectors };
    }, undefined, actionOptions);
    const before = await composerState();
    if (before.text) throw new Error("ChatGPT Think selection requires an empty prompt draft");
    await control.click(actionOptions);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      throwIfPromptAttachmentAborted(abortSignal);
      const currentCount = await controls.count();
      if (currentCount > 1) throw new Error(`ChatGPT exposed ${currentCount} visible Think controls`);
      pressed = currentCount === 1 ? await control.getAttribute("aria-pressed", actionOptions) : null;
      if (pressed === target) break;
      if (currentCount === 1 && pressed !== "true" && pressed !== "false") {
        throw new Error("ChatGPT Think control lost its semantic pressed state");
      }
      await withBrowserTurnAbort(new Promise(resolveSleep => setTimeout(resolveSleep, 100)), abortSignal);
    }
    if (pressed !== target) {
      throw new Error(`ChatGPT did not ${enabled ? "enable" : "disable"} Think mode`);
    }
    const after = await composerState();
    if (after.text || JSON.stringify(after.connectors) !== JSON.stringify(before.connectors)) {
      throw new Error("ChatGPT Think selection did not preserve the empty draft and selected connectors");
    }
  }
  await captureDiagnostic?.(enabled ? "think-enabled" : "think-disabled");
}

export function chatGptNewTurnIdentity(
  initial: readonly string[],
  current: readonly string[],
): string | undefined {
  const previous = new Set(initial);
  const added = current.filter(identity => !previous.has(identity));
  if (added.length > 1) {
    throw new Error(`ChatGPT exposed ${added.length} new conversation turns for one submitted message`);
  }
  return added[0];
}

export function chatGptReboundTurnIdentity(
  initial: readonly string[],
  boundIdentity: string,
  current: readonly string[],
): string | undefined {
  if (current.includes(boundIdentity)) return boundIdentity;
  return chatGptNewTurnIdentity(initial, current);
}

export class ChatGptCompletionTracker {
  private candidate?: { signature: string; since: number };
  private lastToolBatchRevision = 0;
  private postToolAnswerBaselineText?: string;
  private missingPostToolAnswerSince?: number;

  constructor(
    private readonly stableMs = CHATGPT_COMPLETION_SETTLE_MS,
    private readonly missingPostToolAnswerMs = CHATGPT_COMPLETION_ACTION_GRACE_MS,
  ) {}

  needsToolBatchObservation(revision: number): boolean {
    if (!Number.isSafeInteger(revision) || revision < this.lastToolBatchRevision) {
      throw new Error("ChatGPT completion received an invalid tool-batch revision");
    }
    return revision > this.lastToolBatchRevision;
  }

  observeToolBatch(revision: number, currentText: string): boolean {
    if (!this.needsToolBatchObservation(revision)) return false;
    // The caller acknowledges the batch only after this projection is captured. The outer Codex
    // harness therefore cannot execute the tool until this exact pre-tool answer boundary exists.
    this.postToolAnswerBaselineText = currentText;
    this.lastToolBatchRevision = revision;
    this.missingPostToolAnswerSince = undefined;
    this.candidate = undefined;
    return true;
  }

  update(
    state: Parameters<typeof chatGptTurnIsComplete>[0] & {
      externalToolCallsInFlight?: boolean;
    },
    now = Date.now(),
  ): boolean {
    const signature = `${state.currentText}\0${state.currentHtml ?? state.currentText}`;
    // An outstanding tool call proves the model has more to say, whatever the rendered message
    // currently looks like. Completing here would return a truncated answer and retire the turn
    // while its own tool calls were still in flight.
    if (state.externalToolCallsInFlight) {
      this.candidate = undefined;
      this.missingPostToolAnswerSince = undefined;
      return false;
    }
    if (this.postToolAnswerBaselineText === state.currentText) {
      this.candidate = undefined;
      if (!chatGptTurnIsComplete(state)) {
        this.missingPostToolAnswerSince = undefined;
        return false;
      }
      this.missingPostToolAnswerSince ??= now;
      if (now - this.missingPostToolAnswerSince >= this.missingPostToolAnswerMs) {
        throw new Error("ChatGPT completed without producing a final answer after its last Codex tool call");
      }
      return false;
    }
    this.missingPostToolAnswerSince = undefined;
    if (!chatGptTurnIsComplete(state)) {
      this.candidate = undefined;
      return false;
    }
    if (this.candidate?.signature !== signature) {
      this.candidate = { signature, since: now };
      return false;
    }
    return now - this.candidate.since >= this.stableMs;
  }
}

export class ChatGptTurnDomHealthTracker {
  private sawResponse = false;
  private missingResponseSince?: number;
  private emptyCompletionSince?: number;
  private missingCompletionAction?: { text: string; activityText?: string; since: number };

  constructor(
    private readonly missingResponseMs = CHATGPT_RESPONSE_DOM_GRACE_MS,
    private readonly emptyCompletionMs = CHATGPT_EMPTY_RESPONSE_GRACE_MS,
    private readonly missingCompletionActionMs = CHATGPT_COMPLETION_ACTION_GRACE_MS,
  ) {}

  /**
   * Suspend health deadlines while external progress proves the turn is alive, preserving
   * `sawResponse`. No grace period may include time spent executing tools.
   */
  suspendForProgress(): void {
    this.missingResponseSince = undefined;
    this.emptyCompletionSince = undefined;
    this.missingCompletionAction = undefined;
  }

  /** A bounded DOM reveal is not new generation or tool progress. */
  restartEmptyCompletionGrace(): void {
    this.emptyCompletionSince = undefined;
  }

  update(state: {
    responsePresent: boolean;
    running: boolean;
    currentText: string;
    completionActionVisible: boolean;
    externalProgressLive?: boolean;
    responseStreamActive?: boolean;
    activityText?: string;
  }, now = Date.now()): string | undefined {
    if (state.responsePresent) this.sawResponse = true;
    if (state.externalProgressLive || state.running || state.responseStreamActive) {
      // Every conclusion below asserts that ChatGPT stopped producing this turn. A tool call that
      // is still completing or a visible Stop control disproves that, whatever response content
      // the renderer currently exposes. Start a fresh grace period once generation stops.
      this.suspendForProgress();
      return undefined;
    }
    if (state.responsePresent) {
      this.missingResponseSince = undefined;
    } else {
      this.missingResponseSince ??= now;
      if (now - this.missingResponseSince >= this.missingResponseMs) {
        return this.sawResponse
          ? "ChatGPT response DOM disappeared while the browser turn was active"
          : "ChatGPT did not create a response DOM after the message was sent";
      }
    }

    const emptyCompletion = state.responsePresent
      && !state.running
      && state.currentText.length === 0
      && state.completionActionVisible;
    if (!emptyCompletion) {
      this.emptyCompletionSince = undefined;
    } else {
      this.emptyCompletionSince ??= now;
      if (now - this.emptyCompletionSince >= this.emptyCompletionMs) {
        return "ChatGPT browser turn completed without a final answer";
      }
    }

    const missingCompletionAction = state.responsePresent
      && !state.running
      && !state.completionActionVisible;
    if (!missingCompletionAction) {
      this.missingCompletionAction = undefined;
    } else if (this.missingCompletionAction?.text !== state.currentText
      || this.missingCompletionAction?.activityText !== state.activityText) {
      this.missingCompletionAction = { text: state.currentText, activityText: state.activityText, since: now };
    } else if (now - this.missingCompletionAction.since >= this.missingCompletionActionMs) {
      return `ChatGPT has shown no new response activity for ${this.missingCompletionActionMs / 1_000} seconds without a final answer. Check the ChatGPT tab before retrying.`;
    }
    return undefined;
  }
}

/**
 * Consecutive internal observation faults tolerated before a turn is abandoned.
 *
 * An internal observation fault is not evidence that the upstream turn failed. The loop
 * re-observes within a consecutive budget; any successful observation resets that budget, and
 * exhausting it fails closed with the original fault as the cause.
 */
export const MAX_CHATGPT_INTERNAL_OBSERVATION_FAULTS = 40;

/**
 * How stale recorded MCP progress may be and still suppress DOM health checks.
 *
 * An outstanding tool call reports liveness regardless of age, so a call that never returns would
 * otherwise hold a turn open forever — turns carry no deadline unless a caller supplies one. This
 * bounds the silence since the last recorded activity rather than the turn's total duration, so a
 * long turn that keeps calling tools is never penalised for taking a long time.
 */
export const CHATGPT_EXTERNAL_PROGRESS_STALL_CEILING_MS = CHATGPT_COMPLETION_ACTION_GRACE_MS;

/** Tolerated clock difference between the recording daemon and the observing helper process. */
export const CHATGPT_EXTERNAL_PROGRESS_CLOCK_SKEW_MS = 5_000;

/** Proven MCP activity, additionally required to be recent enough to still be evidence. */
export function chatGptExternalProgressSuppressesDomHealth(
  snapshot: ChatGptExternalTurnProgressSnapshot | undefined,
  now: number,
): boolean {
  if (!chatGptExternalProgressIsLive(snapshot, now, CHATGPT_RESPONSE_DOM_GRACE_MS)) return false;
  const lastProgressAt = snapshot?.lastProgressAt;
  if (lastProgressAt === undefined) return false;
  const age = now - lastProgressAt;
  // A timestamp from the future would keep `age` below the ceiling forever. Recorded activity can
  // only precede the observation, so anything meaningfully ahead of now is not evidence at all.
  return age >= -CHATGPT_EXTERNAL_PROGRESS_CLOCK_SKEW_MS
    && age < CHATGPT_EXTERNAL_PROGRESS_STALL_CEILING_MS;
}

export interface ChatGptVisibleTraceBlock {
  kind: "answer" | "commentary" | "status";
  text: string;
  key?: string;
  complete?: boolean;
  uiControl?: boolean;
}

export interface ChatGptVisibleTraceEvent {
  kind: "reasoning" | "commentary";
  text: string;
  continuation?: boolean;
}

interface ChatGptResponseDomSnapshot {
  responsePresent: boolean;
  visibleText: string;
  fullHtml: string;
  markdownSegments: ChatGptMarkdownSegment[];
  completionActionVisible: boolean;
  stoppedThinkingVisible: boolean;
  traceBlocks: ChatGptVisibleTraceBlock[];
}

interface ChatGptResponseDomCache {
  key?: string;
  snapshot?: ChatGptResponseDomSnapshot;
  fullScans?: number;
  cacheHits?: number;
}

const absentResponseDomSnapshot = (): ChatGptResponseDomSnapshot => ({
  responsePresent: false,
  visibleText: "",
  fullHtml: "",
  markdownSegments: [],
  completionActionVisible: false,
  stoppedThinkingVisible: false,
  traceBlocks: [],
});

/** Convert the public ChatGPT turn DOM into append-only Codex reasoning summaries. */
export class ChatGptVisibleTraceTracker {
  private readonly emittedTrace = new Map<string, string>();
  private readonly traceCandidates = new Map<string, { text: string; changedAt: number }>();

  constructor(private readonly traceStabilityMs = 250) {}

  observe(blocks: ChatGptVisibleTraceBlock[], completionActionVisible: boolean, now = Date.now()): ChatGptVisibleTraceEvent[] {
    const output: ChatGptVisibleTraceEvent[] = [];
    let statusSlot = 0;
    let commentarySlot = 0;
    for (const block of blocks) {
      // Final-answer roots are carried by ChatGptMarkdownBuffer. Commentary roots are identified
      // structurally by responseDomSnapshot before they reach this tracker.
      if (block.kind === "answer") continue;
      const index = block.kind === "status" ? statusSlot++ : commentarySlot++;
      const slot = block.key ? `${block.kind}:${block.key}` : `${block.kind}:${index}`;
      const stripped = block.text
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map(line => line.replace(/[\t ]+/g, " ").trim())
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      const text = block.kind === "status" ? stripped.replace(/\s+/g, " ") : stripped;
      if (!text) continue;
      let candidate = this.traceCandidates.get(slot);
      if (!candidate || candidate.text !== text) {
        candidate = { text, changedAt: now };
        this.traceCandidates.set(slot, candidate);
        if (!completionActionVisible && this.traceStabilityMs > 0) continue;
      }
      // A commentary Markdown root remains mutable until ChatGPT appends the next reasoning item.
      // Emitting it earlier lets a tool-status boundary split one semantic paragraph into multiple
      // Codex messages. The next anchored item (or final completion evidence) is the stable boundary.
      if (block.kind === "commentary" && block.complete === false && !completionActionVisible) continue;
      if (!completionActionVisible && now - candidate.changedAt < this.traceStabilityMs) continue;

      const previous = this.emittedTrace.get(slot);
      if (previous === text) continue;
      this.emittedTrace.set(slot, text);
      const kind = block.kind === "commentary" ? "commentary" : "reasoning";

      if (previous && text.startsWith(previous)) {
        output.push({ kind, text: text.slice(previous.length), continuation: true });
      } else {
        output.push({ kind, text });
      }
    }
    return output;
  }
}

export function isChatGptTraceControl(block: ChatGptVisibleTraceBlock): boolean {
  if (block.kind !== "status") return false;
  const text = block.text.replace(/\s+/g, " ").trim();
  return block.uiControl === true || text === "Answer now" || text === "Thinking";
}

export function stripChatGptTraceControlSuffix(block: ChatGptVisibleTraceBlock): ChatGptVisibleTraceBlock {
  if (block.kind !== "status") return block;
  const text = block.text.replace(/(?:^|\s)Answer now\s*$/, "").trimEnd();
  return text === block.text ? block : { ...block, text };
}

export function redactChatGptUiDiagnostic(value: string): string {
  return value
    .replace(/<codex_context_json>[\s\S]*?<\/codex_context_json>/gi, "<codex_context_json>[redacted]</codex_context_json>")
    .replace(/\b(turn|binding|call)_[A-Za-z0-9_-]{12,}\b/g, "$1_[redacted]");
}

const CHATGPT_DIAGNOSTIC_SAFE_STRING_KEYS = new Set([
  "tag",
  "role",
  "ariaExpanded",
  "ariaChecked",
  "dataState",
  "dataHighlighted",
  "origin",
]);

/** Defense in depth: persisted browser traces contain structure, never rendered UI text. */
export function sanitizeChatGptBrowserDiagnosticState(value: unknown): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map(sanitizeChatGptBrowserDiagnosticState);
  if (!value || typeof value !== "object") return undefined;
  return Object.fromEntries(Object.entries(value).flatMap(([key, candidate]) => {
    if (typeof candidate === "string") {
      return CHATGPT_DIAGNOSTIC_SAFE_STRING_KEYS.has(key) && candidate.length <= 200
        ? [[key, candidate]]
        : [];
    }
    const sanitized = sanitizeChatGptBrowserDiagnosticState(candidate);
    return sanitized === undefined ? [] : [[key, sanitized]];
  }));
}

export function browserDiagnosticCheckpoint(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return safe || "checkpoint";
}

class ChatGptBrowserDiagnostics {
  private readonly directory: string;
  private readonly history: BrowserDiagnosticHistory;
  private sequence = 0;

  constructor(
    private readonly traceId: string,
    private readonly root: string,
    private readonly appName: string,
  ) {
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(traceId)) {
      throw new Error("ChatGPT browser diagnostic trace id is invalid");
    }
    this.directory = join(this.root, `${traceId}-${randomUUID().slice(0, 8)}`);
    this.history = new BrowserDiagnosticHistory(this.root, this.directory);
  }

  finish(status: "completed" | "failed"): void {
    try { this.history.finish(status); }
    catch (error) {
      console.warn(`[chatgpt-web] browser diagnostic retention failed trace=${this.traceId}: ${String(error)}`);
    }
  }

  async capture(page: Page, checkpoint: string, error?: unknown): Promise<void> {
    try {
      this.history.start();
      const sequence = String(++this.sequence).padStart(2, "0");
      const stem = `${sequence}-${browserDiagnosticCheckpoint(checkpoint)}`;
      const includeScreenshot = process.env.CODEX_CHATGPT_WEB_BROWSER_DIAGNOSTICS === "1";
      const failed = /turn-failed|response-stalled|capability-inspection-failed/.test(checkpoint);
      const [screenshotResult, stateResult, structureResult, interactionResult, variantsResult] = await Promise.allSettled([
        includeScreenshot
          ? page.screenshot({ animations: "disabled", caret: "hide", timeout: 5_000, type: "png" })
          : Promise.resolve(undefined),
        withChatGptBrowserObservationTimeout(page.evaluate(({
          composerSelector,
          effortControlSelector,
          effortItemSelector,
          effortSliderContainerSelector,
          assistantTurnSelector,
          userTurnSelector,
          stopButtonSelector,
          completionActionSelector,
          appName,
        }) => {
          const rendered = (element: Element): boolean => {
            const candidate = element as HTMLElement;
            const style = getComputedStyle(candidate);
            return candidate.isConnected
              && style.display !== "none"
              && style.visibility !== "hidden"
              && style.opacity !== "0";
          };

          const rows = (selector: string, limit = 40) => [...document.querySelectorAll(selector)]
            .filter(rendered)
            .slice(-limit)
            .map(element => {
              const rect = element.getBoundingClientRect();
              return {
                tag: element.tagName.toLowerCase(),
                role: element.getAttribute("role"),
                ariaExpanded: element.getAttribute("aria-expanded"),
                ariaChecked: element.getAttribute("aria-checked"),
                dataState: element.getAttribute("data-state"),
                dataHighlighted: element.getAttribute("data-highlighted"),
                rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                textChars: (element.textContent ?? "").length,
              };
            });
          const exactText = (element: Element, expected: string): boolean => (
            [element, ...element.querySelectorAll("*")].some(candidate => (
              candidate.children.length === 0
              && (candidate.textContent ?? "").replace(/\s+/g, " ").trim() === expected
            ))
          );
          const composers = [...document.querySelectorAll(composerSelector)].filter(rendered);
          const assistantTurns = [...document.querySelectorAll(assistantTurnSelector)].filter(rendered);
          const selectedConnectors = composers.flatMap(composer => (
            [...composer.querySelectorAll('[data-id^="plugin:"][data-keyword], [app-mention-path^="app://"][app-mention-display-name][contenteditable="false"]')]
          ))
            .filter(rendered);
          const exactConnectorRows = [...document.querySelectorAll('.__menu-item[tabindex="0"], [data-mention-list-scroll-area] button[data-list-navigation-item="true"]')]
            .filter(element => rendered(element) && exactText(element, appName));
          const currentUrl = new URL(location.href);
          const integerAttribute = (element: Element, name: string): number | null => {
            const raw = element.getAttribute(name);
            return raw !== null && /^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw))
              ? Number(raw) : null;
          };
          return {
            location: {
              origin: currentUrl.origin,
              pathSegments: currentUrl.pathname.split("/").filter(Boolean).length,
              temporaryChat: currentUrl.searchParams.has("temporary-chat"),
            },
            titleChars: document.title.length,
            documentComplete: document.readyState === "complete",
            viewport: { width: innerWidth, height: innerHeight },
            surfaceBound: typeof (globalThis as typeof globalThis & { __CODEX_WEB_GPT_SURFACE_ID__?: unknown })
              .__CODEX_WEB_GPT_SURFACE_ID__ === "string",
            // textContent avoids the synchronous layout forced by innerText on huge prompts.
            bodyTextChars: document.body?.textContent?.length ?? 0,
            composer: {
              visibleCount: composers.length,
              textChars: composers.map(element => (
                element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
                  ? element.value : element.textContent ?? ""
              ).length),
              editors: composers.map(element => ({
                tag: element.tagName.toLowerCase(),
                contentEditable: (element as HTMLElement).isContentEditable,
                focused: element === document.activeElement,
              })),
              // When recognition fails, retain structure of the unmatched controls,
              // never their values, labels, HTML or other conversation contents.
              unrecognizedEditors: composers.length === 0
                ? [...document.querySelectorAll('textarea, [contenteditable="true"]')]
                  .filter(rendered).slice(0, 10).map(element => ({
                    tag: element.tagName.toLowerCase(),
                    role: element.getAttribute("role"),
                    attributes: Object.fromEntries([
                      "id", "data-testid", "data-lexical-editor", "data-composer-markdown",
                      "contenteditable", "placeholder", "autofocus", "disabled", "readonly",
                    ].map(name => [name, element.hasAttribute(name)])),
                    inForm: Boolean(element.closest("form")),
                    inComposerForm: Boolean(element.closest("form[data-chatgpt-composer]")),
                    focused: element === document.activeElement,
                  }))
                : [],
              selectedConnectorCount: selectedConnectors.length,
              exactSelectedConnectorCount: selectedConnectors.filter(
                element => (element.getAttribute("data-keyword") ?? element.getAttribute("app-mention-display-name")) === appName,
              ).length,
            },
            focus: {
              tag: document.activeElement?.tagName.toLowerCase() ?? null,
              role: document.activeElement?.getAttribute("role") ?? null,
              documentFocused: document.hasFocus(),
            },
            effortControls: rows(effortControlSelector, 10),
            effortItems: rows(effortItemSelector, 20),
            effortSliders: [...document.querySelectorAll(effortSliderContainerSelector)]
              .filter(rendered).slice(-10)
              .flatMap(container => [...container.querySelectorAll('[role="slider"]')].map(element => ({
                min: integerAttribute(element, "aria-valuemin"),
                max: integerAttribute(element, "aria-valuemax"),
                value: integerAttribute(element, "aria-valuenow"),
                power: container.hasAttribute("data-model-picker-power-slider"),
                enabled: Boolean(container.querySelector('[data-orientation="horizontal"][aria-disabled="false"]')),
                ticks: [...container.querySelectorAll("[data-selected]")].slice(0, 10).map(tick => ({
                  locked: tick.getAttribute("data-locked") === "true" ? true
                    : tick.getAttribute("data-locked") === "false" ? false : null,
                })),
              }))),
            menus: rows('[role="menu"], [role="listbox"], [data-testid="composer-intelligence-picker-content"]', 20),
            connectorRows: exactConnectorRows.slice(-20).map(element => {
              const rect = element.getBoundingClientRect();
              return {
                tag: element.tagName.toLowerCase(),
                role: element.getAttribute("role"),
                dataState: element.getAttribute("data-state"),
                dataHighlighted: element.getAttribute("data-highlighted"),
                rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                textChars: (element.textContent ?? "").length,
              };
            }),
            overlays: rows('[role="dialog"], [role="alert"], [role="status"]', 30),
            turns: {
              user: document.querySelectorAll(userTurnSelector).length,
              stopButtonCount: [...document.querySelectorAll(stopButtonSelector)].filter(rendered).length,
              assistant: assistantTurns.map(element => ({
                textChars: (element.textContent ?? "").length,
                htmlChars: (element as HTMLElement).innerHTML.length,
                markdownCount: element.querySelectorAll('.markdown, [data-markdown-text-style="assistant-message"]').length,
                streamingStatusCount: element.querySelectorAll("[data-streaming-response-status]").length,
                completionActionCount: element.querySelectorAll(completionActionSelector).length,
                renderedCompletionActionCount: [...element.querySelectorAll(completionActionSelector)]
                  .filter(rendered).length,
              })),
            },
          };
        }, {
          composerSelector: CHATGPT_COMPOSER_SELECTOR,
          effortControlSelector: CHATGPT_EFFORT_CONTROL_SELECTOR,
          effortItemSelector: CHATGPT_EFFORT_ITEM_SELECTOR,
          effortSliderContainerSelector: CHATGPT_EFFORT_SLIDER_CONTAINER_SELECTOR,
          assistantTurnSelector: CHATGPT_ASSISTANT_TURN_SELECTOR,
          userTurnSelector: CHATGPT_USER_TURN_SELECTOR,
          stopButtonSelector: CHATGPT_STOP_BUTTON_SELECTOR,
          completionActionSelector: CHATGPT_COMPLETION_ACTION_SELECTOR,
          appName: this.appName,
        })),
        withChatGptBrowserObservationTimeout(
          Promise.resolve().then(() => page.locator(
            '[data-turn-key], [data-testid^="conversation-turn-"]:not([data-turn-key] *)',
          ).evaluateAll(chatGptResponseStructures)),
        ),
        withChatGptBrowserObservationTimeout(page.evaluate(chatGptInteractionState, {
          selector: CHATGPT_EFFORT_CONTROL_SELECTOR,
          sampleFrames: failed,
        })),
        withChatGptBrowserObservationTimeout(page.evaluate(chatGptUiVariantCounts, CHATGPT_UI_VARIANT_SELECTORS))
          .then(validateChatGptUiVariantCounts),
      ]);
      const capturedAt = new Date().toISOString();
      if (screenshotResult.status === "fulfilled" && screenshotResult.value) {
        atomicWriteFile(join(this.directory, `${stem}.png`), screenshotResult.value);
      }
      const captureErrors = Object.fromEntries([
        ...(structureResult.status === "rejected" ? [["responseStructure", "unavailable"]] : []),
        ...(interactionResult.status === "rejected" ? [["interaction", "unavailable"]] : []),
        ...(variantsResult.status === "rejected" ? [["uiVariants", "unavailable"]] : []),
        ...(screenshotResult.status === "rejected" ? [[
          "screenshot",
          redactChatGptUiDiagnostic(
            screenshotResult.reason instanceof Error ? screenshotResult.reason.message : String(screenshotResult.reason),
          ),
        ]] : []),
        ...(stateResult.status === "rejected" ? [[
          "state",
          redactChatGptUiDiagnostic(
            stateResult.reason instanceof Error ? stateResult.reason.message : String(stateResult.reason),
          ),
        ]] : []),
      ]);
      atomicWriteFile(join(this.directory, `${stem}.json`), `${JSON.stringify({
        version: 2,
        capturedAt,
        traceId: this.traceId,
        checkpoint,
        ...(error !== undefined ? {
          error: redactChatGptUiDiagnostic(error instanceof Error ? error.message : String(error)),
        } : {}),
        ...(stateResult.status === "fulfilled"
          ? { state: sanitizeChatGptBrowserDiagnosticState(stateResult.value) }
          : {}),
        ...(structureResult.status === "fulfilled"
          ? { responseStructure: sanitizeChatGptBrowserDiagnosticState(structureResult.value) }
          : {}),
        ...(interactionResult.status === "fulfilled"
          ? { interaction: sanitizeChatGptBrowserDiagnosticState(interactionResult.value) }
          : {}),
        ...(variantsResult.status === "fulfilled" ? { uiVariants: variantsResult.value } : {}),
        ...(Object.keys(captureErrors).length > 0 ? { captureErrors } : {}),
      }, null, 2)}\n`);
      if (failed) {
        if (variantsResult.status === "fulfilled") {
          // Keep this small record separate from page_state so safe-log truncation
          // of a large page snapshot cannot erase evidence of retained UI shapes.
          console.info(`[chatgpt-web] ui_variants ${JSON.stringify({
            traceId: this.traceId, checkpoint: stem, variants: variantsResult.value,
          })}`);
        }
        console.info(`[chatgpt-web] page_state ${JSON.stringify({
          traceId: this.traceId, checkpoint: stem,
          ...(stateResult.status === "fulfilled"
            ? { state: sanitizeChatGptBrowserDiagnosticState(stateResult.value) }
            : { unavailable: true }),
        })}`);
        console.info(`[chatgpt-web] interaction_state ${JSON.stringify({
          traceId: this.traceId, checkpoint: stem,
          ...(interactionResult.status === "fulfilled"
            ? { state: sanitizeChatGptBrowserDiagnosticState(interactionResult.value) }
            : { unavailable: true }),
        })}`);
      }
      if (structureResult.status === "fulfilled" && failed) {
        // Carry the bounded, content-free tree into Activity → Export safe log as well. The
        // failing renderer may have been replaced by the time the reporter opens its tab.
        for (const entry of chatGptResponseStructureLogEntries(this.traceId, stem, structureResult.value)) {
          console.info(entry);
        }
      }
      if (Object.keys(captureErrors).length > 0) {
        console.warn(
          `[chatgpt-web] browser diagnostic partial capture trace=${this.traceId}`
          + ` checkpoint=${stem} failures=${Object.keys(captureErrors).join(",")}`,
        );
      }
      console.info(`[chatgpt-web] browser diagnostic trace=${this.traceId} checkpoint=${stem} path=${this.directory}`);
    } catch (captureError) {
      console.warn(
        `[chatgpt-web] browser diagnostic capture failed trace=${this.traceId}`
        + ` checkpoint=${browserDiagnosticCheckpoint(checkpoint)}:`
        + ` ${captureError instanceof Error ? captureError.message : String(captureError)}`,
      );
    }
  }
}

export function resolveBrowserConfig(provider: CodexProviderConfig): ResolvedBrowserConfig {
  const configured = provider.chatgptWeb ?? {};
  const appName = configured.appName?.trim() || CHATGPT_CONNECTOR_NAME;
  const configuredHost = configured.browserHost;
  const envHostValue = process.env.CHATGPT_WEB_BROWSER_HOST?.trim();
  const envHost = envHostValue === "managed-chrome" || envHostValue === "launcher" || envHostValue === "camofox"
    ? envHostValue
    : undefined;
  // The Docker image sets camofox in the environment; an explicit launcher
  // config still wins so desktop installs keep their owned Electron surface.
  const browserHost: ResolvedBrowserConfig["browserHost"] = configuredHost === "launcher"
    ? "launcher"
    : (envHost ?? configuredHost ?? "managed-chrome");
  const camofoxUrl = configured.camofoxUrl?.trim() || process.env.CAMOFOX_URL?.trim();
  const camofoxApiKey = configured.camofoxApiKey?.trim() || process.env.CAMOFOX_API_KEY?.trim();
  const camofoxUserId = configured.camofoxUserId?.trim() || process.env.CAMOFOX_USER_ID?.trim() || "chatgpt-login";
  const camofoxSessionKey = configured.camofoxSessionKey?.trim() || process.env.CAMOFOX_SESSION_KEY?.trim() || "codex-chatgpt-web";
  const camofoxSeedStorageState = configured.camofoxSeedStorageState
    ?? process.env.CAMOFOX_SEED_STORAGE_STATE !== "0";
  if (browserHost === "camofox" && !camofoxUrl) {
    throw new Error("Camoufox browser host requires chatgptWeb.camofoxUrl or CAMOFOX_URL");
  }
  const browserHostDescriptorPath = configured.browserHostDescriptorPath?.trim();
  const browserHelperScriptPath = configured.browserHelperScriptPath?.trim();
  const browserDiagnosticsPath = resolve(expandUserPath(
    configured.browserDiagnosticsPath?.trim() || join(getConfigDir(), "diagnostics", "browser-turns"),
  ));
  const turnTimeoutMs = configured.turnTimeoutMs;
  if (browserHost === "launcher" && !browserHostDescriptorPath) {
    throw new Error("Launcher browser host requires chatgptWeb.browserHostDescriptorPath");
  }
  if (browserHelperScriptPath && browserHost !== "launcher") {
    throw new Error("Explicit browser helper script requires a launcher host");
  }
  const resolvedBrowserHelperScriptPath = browserHelperScriptPath
    ? resolve(expandUserPath(browserHelperScriptPath))
    : undefined;
  if (resolvedBrowserHelperScriptPath && !existsSync(resolvedBrowserHelperScriptPath)) {
    throw new Error(`Explicit browser helper script does not exist: ${resolvedBrowserHelperScriptPath}`);
  }
  if (turnTimeoutMs !== undefined
    && (!Number.isFinite(turnTimeoutMs) || turnTimeoutMs <= 0)) {
    throw new Error("ChatGPT Web turnTimeoutMs must be a positive finite number");
  }
  if (isLegacyChatGptConnectorName(appName)) {
    throw new Error(legacyChatGptConnectorMigrationMessage(appName));
  }
  return {
    appName,
    browserHost,
    ...(browserHostDescriptorPath ? { browserHostDescriptorPath: resolve(expandUserPath(browserHostDescriptorPath)) } : {}),
    ...(resolvedBrowserHelperScriptPath ? { browserHelperScriptPath: resolvedBrowserHelperScriptPath } : {}),
    browserDiagnosticsPath,
    storageStatePath: resolve(expandUserPath(configured.storageStatePath?.trim() || join(getConfigDir(), "browser", "storage-state.json"))),
    chromeExecutablePath: resolve(expandUserPath(configured.chromeExecutablePath?.trim() || defaultChromeExecutable())),
    camofoxUrl,
    camofoxApiKey,
    camofoxUserId,
    camofoxSessionKey,
    camofoxSeedStorageState,
    ...(turnTimeoutMs !== undefined ? { turnTimeoutMs } : {}),
    headed: configured.headed !== false,
    autoApproveToolCalls: configured.autoApproveToolCalls === true,
    useTemporaryChats: configured.useTemporaryChats !== false,
  };
}

const imageExtensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
]);

export function chatGptImageFilePayloads(images: ChatGptWebPromptImage[]): Array<{ name: string; mimeType: string; buffer: Buffer }> {
  if (images.length > CHATGPT_MAX_INPUT_IMAGES) {
    throw new Error(`ChatGPT web accepts at most ${CHATGPT_MAX_INPUT_IMAGES} input images per Codex turn`);
  }
  let totalBytes = 0;
  return images.map(image => {
    const parsed = parseDataUrl(image.imageUrl);
    if (!parsed) throw new Error(`ChatGPT web input image ${image.ref} must be an inline base64 data URL`);
    const extension = imageExtensions.get(parsed.mediaType.toLowerCase());
    if (!extension) throw new Error(`ChatGPT web input image ${image.ref} has unsupported media type: ${parsed.mediaType}`);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(parsed.base64) || parsed.base64.length % 4 !== 0) {
      throw new Error(`ChatGPT web input image ${image.ref} contains invalid base64 data`);
    }
    const buffer = Buffer.from(parsed.base64, "base64");
    if (buffer.length === 0) throw new Error(`ChatGPT web input image ${image.ref} is empty`);
    if (buffer.length > 20_000_000) throw new Error(`ChatGPT web input image ${image.ref} exceeds 20 MB`);
    totalBytes += buffer.length;
    if (totalBytes > 50_000_000) throw new Error("ChatGPT web input images exceed the 50 MB per-turn limit");
    return { name: `${image.ref}.${extension}`, mimeType: parsed.mediaType.toLowerCase(), buffer };
  });
}

function assertChatGptPromptAttachments(prompt: CompiledChatGptWebPrompt): void {
  if (prompt.images.length + (prompt.skillFiles?.length ?? 0) > CHATGPT_MAX_INPUT_IMAGES) {
    throw new ChatGptWebAdapterError(
      "Selected skills and images exceed ChatGPT's 10 attachments per message; disable Skills as files or reduce attachments.",
      { status: 400, errorType: "invalid_request_error", code: "too_many_attachments", retryable: false },
    );
  }
  validateSkillFiles(prompt.skillFiles);
}

export function chatGptPromptFilePayloads(
  prompt: CompiledChatGptWebPrompt,
): Array<{ name: string; mimeType: string; buffer: Buffer }> {
  assertChatGptPromptAttachments(prompt);
  const files = [...chatGptImageFilePayloads(prompt.images), ...(prompt.skillFiles ?? []).map(file => ({
    name: file.name, mimeType: "text/plain", buffer: Buffer.from(file.text, "utf8"),
  }))];
  if (files.reduce((sum, file) => sum + file.buffer.length, 0) > 50_000_000) {
    throw new Error("ChatGPT web attachments exceed the 50 MB per-turn limit");
  }
  return files;
}

/**
 * Insert `value` at the caret of an already-resolved ChatGPT composer, returning whether the edit
 * was applied. Runs inside the page, so it may reference only globals and its two arguments.
 *
 * Effort selection closes a menu immediately before a staged part is attached, and focus is still
 * settling when this runs: the composer can be the active element while the caret has not yet been
 * placed inside it, or focus can still be on the menu that just closed. Reading that as a rejected
 * edit failed whole turns roughly a tenth of a second after the effort menu closed, so the caret is
 * placed explicitly instead of assumed. An existing collapsed caret inside the composer is left
 * exactly where the user put it; only a missing or foreign one is replaced, and always with a
 * position inside this composer, so an insert can never land in another element.
 */
export function insertPlainTextIntoComposer(element: HTMLElement, value: string): boolean {
  if (document.activeElement !== element) element.focus();
  if (document.activeElement !== element) return false;
  const selection = window.getSelection();
  if (!selection) return false;
  const alreadyPlaced = selection.isCollapsed
    && selection.anchorNode !== null
    && element.contains(selection.anchorNode);
  if (!alreadyPlaced) {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  if (
    !selection.isCollapsed
    || !selection.anchorNode
    || !element.contains(selection.anchorNode)
  ) {
    return false;
  }
  const run = (command: string, text?: string): boolean => {
    try {
      const result = text === undefined
        ? document.execCommand(command, false)
        : document.execCommand(command, false, text);
      if (!result) (document as unknown as { __lastInsertError?: string }).__lastInsertError = `${command} returned false`;
      return result;
    } catch (error) {
      (document as unknown as { __lastInsertError?: string }).__lastInsertError = `${command} threw ${error instanceof Error ? error.message : String(error)}`;
      return false;
    }
  };
  const lines = value.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (index > 0) {
      let separated = run("insertParagraph");
      if (!separated) separated = run("insertLineBreak");
      if (!separated) return false;
    }
    if (lines[index] !== "" && !run("insertText", lines[index])) return false;
  }
  return true;
}

/**
 * Plain browser turns and Bigger Context stage parts own the whole composer rather than appending
 * after a connector pill (#977). Select the complete editor contents in the same synchronous page
 * step so a draft restored by ChatGPT after `fill("")` is replaced instead of prepended.
 */
export function replacePlainTextInComposer(element: HTMLElement, value: string): boolean {
  if (document.activeElement !== element) element.focus();
  if (document.activeElement !== element) return false;
  const selection = window.getSelection();
  if (!selection) return false;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
  if (
    !selection.anchorNode
    || !element.contains(selection.anchorNode)
    || (selection.focusNode != null && !element.contains(selection.focusNode))
  ) {
    return false;
  }
  const run = (command: string, text?: string): boolean => {
    try {
      const result = text === undefined
        ? document.execCommand(command, false)
        : document.execCommand(command, false, text);
      if (!result) (document as unknown as { __lastInsertError?: string }).__lastInsertError = `${command} returned false`;
      return result;
    } catch (error) {
      (document as unknown as { __lastInsertError?: string }).__lastInsertError = `${command} threw ${error instanceof Error ? error.message : String(error)}`;
      return false;
    }
  };
  const lines = value.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (index > 0) {
      let separated = run("insertParagraph");
      if (!separated) separated = run("insertLineBreak");
      if (!separated) return false;
    }
    if (lines[index] !== "" && !run("insertText", lines[index])) return false;
  }
  return true;
}

export class ChatGptBrowserWorker {
  static forProvider(provider: CodexProviderConfig): ChatGptBrowserWorker {
    const config = resolveBrowserConfig(provider);
    const key = JSON.stringify(config);
    let worker = workers.get(key);
    if (!worker) {
      worker = new ChatGptBrowserWorker(config);
      workers.set(key, worker);
    }
    return worker;
  }

  private browser?: Browser;
  private context?: BrowserContext;
  private page?: Page;
  private managedBrowserReady?: Promise<{ browser: Browser; context: BrowserContext }>;
  private launcherHelper?: LauncherBrowserHelperClient;
  private maintenanceTail: Promise<void> = Promise.resolve();
  private readonly activeRuns = new Map<string, Promise<string>>();

  private constructor(private readonly config: ResolvedBrowserConfig) {}

  get appName(): string {
    return this.config.appName;
  }

  /**
   * Lexical/contenteditable may preserve runs of ASCII spaces by exposing some of them as NBSP
   * through DOM textContent. Treat that DOM-only representation as equivalent only when the
   * expected U+0020 belongs to a multi-space run. Single spaces, tabs, newlines, intentional
   * expected NBSP characters, and every other mutation remain exact and fail closed.
   */
  private promptCodeUnitEquivalent(
    expected: string,
    observed: string,
    index: number,
  ): boolean {
    const expectedUnit = expected[index];
    const observedUnit = observed[index];

    if (expectedUnit === observedUnit) return true;
    if (expectedUnit !== " " || observedUnit !== "\u00A0") return false;

    return expected[index - 1] === " " || expected[index + 1] === " ";
  }

  private promptTextEquivalent(
    expected: string,
    observed: string,
  ): boolean {
    if (expected.length !== observed.length) return false;

    for (let index = 0; index < expected.length; index += 1) {
      if (!this.promptCodeUnitEquivalent(expected, observed, index)) {
        return false;
      }
    }

    return true;
  }

  private promptEquivalentPrefixLength(
    expected: string,
    observed: string,
  ): number {
    const length = Math.min(expected.length, observed.length);

    let index = 0;
    while (
      index < length
      && this.promptCodeUnitEquivalent(expected, observed, index)
    ) {
      index += 1;
    }

    return index;
  }

  run(turn: BrowserTurn): Promise<string> {
    if (this.activeRuns.has(turn.traceId)) {
      return Promise.reject(new Error(`Duplicate ChatGPT web browser turn: ${turn.traceId}`));
    }
    if (this.activeRuns.size >= MAX_CHATGPT_BROWSER_TABS) {
      return Promise.reject(new Error(
        `ChatGPT Web supports at most ${MAX_CHATGPT_BROWSER_TABS} simultaneous browser turns; close or finish a browser tab before starting another`,
      ));
    }
    const useHelper = this.config.browserHost === "launcher" && process.env.CODEX_CHATGPT_WEB_BROWSER_HELPER_PROCESS !== "1";
    if (useHelper) {
      this.launcherHelper ??= new LauncherBrowserHelperClient(this.config);
    }
    const run = Promise.resolve().then(() => useHelper ? this.launcherHelper!.run(turn) : this.runExclusive(turn));
    this.activeRuns.set(turn.traceId, run);
    void run.finally(() => {
      if (this.activeRuns.get(turn.traceId) === run) this.activeRuns.delete(turn.traceId);
    }).catch(() => {});
    return run;
  }

  verifyConnector(traceId = `verify_${randomUUID().replaceAll("-", "")}`): Promise<string> {
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(traceId)) {
      return Promise.reject(new Error("ChatGPT connector verification trace id is invalid"));
    }
    return this.enqueueMaintenance("connector verification", () => this.verifyConnectorExclusive(traceId));
  }

  inspectSession(detectCapabilities: boolean, traceId?: string): Promise<{
    authenticated: true;
    newChat: true;
    url: string;
    solAvailable?: boolean;
    extraHighAvailable?: boolean;
    proAvailable?: boolean;
  }> {
    if (traceId !== undefined && !/^[A-Za-z0-9_-]{6,128}$/.test(traceId)) {
      return Promise.reject(new Error("ChatGPT session inspection trace id is invalid"));
    }
    return this.enqueueMaintenance("session inspection", () => this.inspectSessionExclusive(detectCapabilities, traceId));
  }

  smokeTest(abortSignal?: AbortSignal): Promise<{ effort: string; response: string }> {
    return this.enqueueMaintenance("smoke test", () => this.smokeTestExclusive(abortSignal));
  }

  inspectLimitsPlan() {
    return this.enqueueMaintenance("Limits setup", async () => {
      const page = await this.ensurePage();
      await this.prepareChatSurface(page);
      return detectChatGptLimitsPlan(page);
    });
  }

  private enqueueMaintenance<T>(name: string, action: () => Promise<T>): Promise<T> {
    const operation = this.maintenanceTail.then(() => {
      if (this.activeRuns.size > 0) {
        throw new Error(`ChatGPT ${name} requires all browser turns to finish`);
      }
      return action();
    });
    this.maintenanceTail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async close(): Promise<void> {
    if (this.launcherHelper) {
      const helper = this.launcherHelper;
      this.launcherHelper = undefined;
      await helper.close();
    }
    await Promise.allSettled([...this.activeRuns.values()]);
    await this.maintenanceTail;
    const browser = this.browser;
    this.browser = undefined;
    this.context = undefined;
    this.page = undefined;
    this.managedBrowserReady = undefined;
    // For connectOverCDP, Playwright implements Browser.close as a transport disconnect; it does
    // not close the launcher-owned Electron process. Always release that connection and its
    // artifact directory instead of leaking one per timeout/helper lifecycle.
    if (browser) await browser.close();
  }

  private async runStage<T>(
    traceId: string,
    stage: string,
    timeoutMs: number,
    action: (abortSignal: AbortSignal) => Promise<T>,
    suspensionClock: Pick<ChatGptSuspensionClock, "suspendedMs"> = chatGptSuspensionClock,
    awaitAbortedActionSettlement = false,
  ): Promise<T> {
    chatGptSuspensionClock.start();
    const startedAt = performance.now();
    const suspendedAtStart = suspensionClock.suspendedMs();
    console.info(`[chatgpt-web] browser turn ${traceId} stage=${stage} started`);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stageTimedOut = false;
    let actionPromise: Promise<T> | undefined;
    try {
      const timeout = new Promise<never>((_, rejectTimeout) => {
        const fireOrRearm = () => {
          // A stage that spans a system sleep has not consumed its budget: the browser was as
          // frozen as this process, so slept time is refunded before the timer is re-armed.
          const suspendedMs = suspensionClock.suspendedMs() - suspendedAtStart;
          const remaining = remainingStageBudgetMs(timeoutMs, performance.now() - startedAt, suspendedMs);
          if (remaining > 0) {
            console.info(`[chatgpt-web] browser_stage_budget_renewed ${JSON.stringify({
              traceId, stage, timeoutMs, remainingMs: Math.round(remaining),
              elapsedMs: Math.round(performance.now() - startedAt), suspendedMs: Math.round(suspendedMs),
            })}`);
            timer = setTimeout(fireOrRearm, remaining);
            return;
          }
          stageTimedOut = true;
          controller.abort();
          rejectTimeout(new Error(`ChatGPT browser stage timed out: ${stage}`));
        };
        timer = setTimeout(fireOrRearm, timeoutMs);
      });
      actionPromise = action(controller.signal);
      const value = await Promise.race([actionPromise, timeout]);
      console.info(`[chatgpt-web] browser turn ${traceId} stage=${stage} completed durationMs=${Math.round(performance.now() - startedAt)}`);
      return value;
    } catch (error) {
      let surfacedError = error;
      if (stageTimedOut && awaitAbortedActionSettlement && actionPromise) {
        try {
          await actionPromise;
        } catch (settlementError) {
          if (settlementError instanceof ChatGptPersistentBrowserStateError) {
            surfacedError = settlementError;
          }
        }
      }
      console.error(`[chatgpt-web] browser turn ${traceId} stage=${stage} failed durationMs=${Math.round(performance.now() - startedAt)} suspendedMs=${Math.round(suspensionClock.suspendedMs() - suspendedAtStart)}: ${surfacedError instanceof Error ? surfacedError.message : String(surfacedError)}`);
      throw surfacedError;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async ensurePage(): Promise<Page> {
    if (this.page && !this.page.isClosed()) return this.page;
    if (this.config.browserHost === "launcher") {
      const connection = await connectLauncherBrowserHost(this.config.browserHostDescriptorPath!);
      this.browser = connection.browser;
      this.context = connection.context;
      this.page = connection.page;
      return this.page;
    }
    if (this.config.browserHost === "camofox") {
      const { context } = await this.ensureManagedBrowser();
      this.page = (await context.newPage()) as unknown as Page;
      return this.page;
    }
    if (!existsSync(this.config.storageStatePath) || !existsSync(loginVerificationMarkerPath(this.config.storageStatePath))) {
      throw new Error(`ChatGPT web login state is missing: ${this.config.storageStatePath}`);
    }
    if (!existsSync(this.config.chromeExecutablePath)) {
      throw new Error(`Configured Chrome executable does not exist: ${this.config.chromeExecutablePath}`);
    }
    this.browser = await chromium.launch({
      executablePath: this.config.chromeExecutablePath,
      headless: !this.config.headed,
      args: ["--disable-blink-features=AutomationControlled"],
    });
    this.context = await this.browser.newContext({ storageState: this.config.storageStatePath });
    await this.context.addInitScript(cloudflareStealthInit);
    this.page = await this.context.newPage();
    return this.page;
  }

  private async ensureManagedBrowser(): Promise<{ browser: Browser; context: BrowserContext }> {
    if (this.managedBrowserReady) return this.managedBrowserReady;
    const opening = (async () => {
      // Camoufox owns its persistent profile; the Playwright checkpoint is only for managed-chrome.
      if (this.config.browserHost !== "camofox" && (!existsSync(this.config.storageStatePath) || !existsSync(loginVerificationMarkerPath(this.config.storageStatePath)))) {
        throw new Error(`ChatGPT web login state is missing: ${this.config.storageStatePath}`);
      }
      if (this.config.browserHost === "camofox") {
        const opened = await openCamofoxBrowser({
          camofoxUrl: this.config.camofoxUrl!,
          camofoxApiKey: this.config.camofoxApiKey,
          camofoxUserId: this.config.camofoxUserId!,
          camofoxSessionKey: this.config.camofoxSessionKey!,
          camofoxSeedStorageState: this.config.camofoxSeedStorageState ?? true,
          storageStatePath: this.config.storageStatePath,
          headed: this.config.headed,
        });
        this.browser = opened.browser as unknown as Browser;
        this.context = opened.context as unknown as BrowserContext;
        return { browser: opened.browser as unknown as Browser, context: opened.context as unknown as BrowserContext };
      }
      if (!existsSync(this.config.chromeExecutablePath)) {
        throw new Error(`Configured Chrome executable does not exist: ${this.config.chromeExecutablePath}`);
      }
      const browser = await chromium.launch({
        executablePath: this.config.chromeExecutablePath,
        headless: !this.config.headed,
        args: ["--disable-blink-features=AutomationControlled"],
      });
      const context = await browser.newContext({ storageState: this.config.storageStatePath });
      await context.addInitScript(cloudflareStealthInit);
      this.browser = browser;
      this.context = context;
      return { browser, context };
    })();
    this.managedBrowserReady = opening;
    try {
      return await opening;
    } catch (error) {
      if (this.managedBrowserReady === opening) this.managedBrowserReady = undefined;
      throw error;
    }
  }

  /**
   * A Codex turn owns one isolated browser conversation. Reusing the same
   * ChatGPT SPA page can retain the previous transcript and autocomplete DOM,
   * so an @app lookup may select stale UI from the preceding turn.
   */
  private async pageForNewTurn(): Promise<Page> {
    if (this.config.browserHost === "launcher") {
      throw new Error("Launcher turns require an explicitly leased browser surface");
    }
    const { context } = await this.ensureManagedBrowser();
    return await context.newPage();
  }

  private async selectModelAndEffort(
    page: Page,
    modelId: string,
    reasoning: string | undefined,
    capabilities: ChatGptWebCapabilities,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
    trackUsage = false,
    modelFamily?: "5.6" | "6" | "6.2",
  ): Promise<SelectedChatGptWebModelMode> {
    const mode = resolveChatGptWebModelMode(modelId, reasoning, capabilities);
    const composer = await this.activeComposer(page);
    const composerForm = composer.locator("xpath=ancestor::form[1]");
    const uiEffortIndex = mode.uiEffortIndex;
    if (uiEffortIndex === null) {
      await settleChatGptUi();
      await throwIfChatGptRateLimitDialog(page);
      const visibleControls = composerForm.locator(CHATGPT_EFFORT_CONTROL_SELECTOR).filter({ visible: true });
      if (await visibleControls.count() > 0) {
        throw new ChatGptWebAdapterError(
          "The ChatGPT account exposes a model picker, but the installed Web models only include Luna. Run setup again in the launcher, then restart Codex.",
          { status: 409, errorType: "invalid_request_error", code: "chatgpt_capabilities_stale", retryable: false },
        );
      }
      // Enable Think during prompt attachment, before fresh connector selection. Ordinary Luna
      // still clears a previous Think selection here; retained Think is checked on every attach.
      if (!mode.thinkEnabled) await setChatGptThinkMode(composer, false, captureDiagnostic);
      return mode;
    }
    const currentEffort = composerForm.locator(CHATGPT_EFFORT_CONTROL_SELECTOR).filter({ visible: true });
    let ready: "effort" | "rate-limit" | "session-expired" | undefined;
    try {
      const deadline = Date.now() + 70_000;
      while (Date.now() < deadline) {
        if (await currentEffort.isVisible().catch(() => false)) { ready = "effort"; break; }
        if (await chatGptRateLimitDialog(page).isVisible().catch(() => false)) { ready = "rate-limit"; break; }
        if (await chatGptExpiredSessionAlert(page).isVisible().catch(() => false)) { ready = "session-expired"; break; }
        await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
      }
      if (!ready) {
        throw chatGptModelControlUnavailableError(
          "ChatGPT rendered the composer but its model/effort control did not become ready",
        );
      }
      if (ready === "rate-limit") await throwIfChatGptRateLimitDialog(page);
      if (ready === "session-expired") await throwIfChatGptSessionFailureAlert(page);
    } catch (error) {
      if (error instanceof ChatGptWebAdapterError) throw error;
      await throwIfChatGptRateLimitDialog(page);
      await throwIfChatGptSessionFailureAlert(page);
      throw chatGptModelControlUnavailableError(
        "ChatGPT rendered the composer but its model/effort control did not become ready",
      );
    }
    await settleChatGptUi();
    await throwIfChatGptRateLimitDialog(page);
    await captureDiagnostic?.("effort-control-ready");
    await throwIfChatGptRateLimitDialog(page);
    let activation = await activateChatGptEffortMenu(page, currentEffort);
    if (modelFamily) activation = await selectChatGptModelFamily(
      activation, modelFamily, () => activateChatGptEffortMenu(page, currentEffort), mode.effort,
    );
    if (activation.method === "pointerdown") {
      await captureDiagnostic?.("effort-menu-pointerdown-fallback");
    }
    await captureDiagnostic?.("effort-menu-open-requested");
    const effortSlider = activation.slider;
    const sliderContainer = activation.sliderContainer;
    const waitAbort = new AbortController();
    try {
      const ready = await waitForChatGptEffortRange(activation, 70_000, waitAbort.signal);
      if (ready === "locked") {
        await throwIfChatGptRateLimitDialog(page);
        await throwIfChatGptSessionFailureAlert(page);
        const panel = chatGptLockedEffortPanel(activation.menu);
        if ((modelFamily !== "6" && modelFamily !== "6.2") || mode.effort !== "low") {
          throw new ChatGptWebAdapterError(await chatGptLockedEffortMessage(panel, mode.displayLabel), {
            status: 400, errorType: "invalid_request_error", code: "chatgpt_effort_locked", retryable: false,
          });
        }
        const url = page.url();
        if (!await hasConfirmedLockedInstant(activation, modelFamily)) {
          const lockedOption = await chatGptModelOption(panel, { version: modelFamily, name: "sol" });
          await lockedOption.click({ timeout: 5_000 });
        }
        if (await currentEffort.getAttribute("aria-expanded") === "true") await page.keyboard.press("Escape");
        await settleChatGptUi();
        const label = (await currentEffort.innerText()).trim();
        if (!chatGptModelFamilyMatches([label], modelFamily, "low")) {
          throw unconfirmedLockedInstantError();
        }
        const selected: SelectedChatGptWebModelMode = {
          ...mode, modelFamily, selection: { url, label }, lockedInstant: true,
          ...(trackUsage ? { usageModel: "other" as const } : {}),
        };
        await this.assertSelectedEffort(page, selected);
        return selected;
      }
      await throwIfChatGptRateLimitDialog(page);
      await throwIfChatGptSessionFailureAlert(page);
      await captureDiagnostic?.("effort-slider-visible");
    } catch (error) {
      console.error("[selectModelAndEffort] effort failed", {
        message: error instanceof Error ? error.message : String(error),
        cause: error instanceof Error ? (error as Error).cause : undefined,
        uiEffortIndex,
      });
      if (error instanceof ChatGptWebAdapterError) throw error;
      await throwIfChatGptRateLimitDialog(page);
      await throwIfChatGptSessionFailureAlert(page);
      throw chatGptModelControlUnavailableAdapterError(
        `ChatGPT effort slider did not become ready for item index ${uiEffortIndex}`,
      );
    } finally {
      waitAbort.abort();
    }
    try {
    const selectionUrl = page.url();
    const readAvailableEffort = async (container: Locator, menu: Locator) => {
      const state = await readChatGptEffortSnapshot(container, 1_000, page)
        .catch(error => { throw chatGptModelControlUnavailableAdapterError(String(error)); });
      if (uiEffortIndex > state.max - state.min) {
        const detail = uiEffortIndex === 4 ? await chatGptUnavailableProDetail(menu) : undefined;
        throw chatGptModelControlUnavailableAdapterError(
          `ChatGPT effort slider does not expose item index ${uiEffortIndex} (min=${state.min}; max=${state.max})`
          + (uiEffortIndex === 4 ? " ChatGPT may have temporarily hidden Pro because you reached its usage limit." : ""),
          detail,
        );
      }
      if (!state.available[uiEffortIndex]) {
        throw new ChatGptWebAdapterError(
          `ChatGPT locks the browser option requested for ${mode.displayLabel} behind an upgrade. `
          + "The message was not sent. Choose an available effort and run Repair Codex setup to refresh the model list.",
          { status: 400, errorType: "invalid_request_error", code: "chatgpt_effort_locked", retryable: false },
        );
      }
      return state;
    };
    let sliderState = await readAvailableEffort(sliderContainer, activation.menu);
    const initialMin = sliderState.min;
    const targetValue = initialMin + uiEffortIndex;
    const sliderControl = effortSlider.locator("xpath=ancestor::*[@role='menuitem'][1]");
    while (sliderState.value !== targetValue) {
      await throwIfChatGptRateLimitDialog(page);
      const direction = targetValue > sliderState.value ? 1 : -1;
      const key = direction > 0 ? "ArrowRight" : "ArrowLeft";
      const previousValue = sliderState.value;
      await sliderControl.press(key);
      const changeDeadline = Date.now() + 5_000;
      do {
        sliderState = await readAvailableEffort(sliderContainer, activation.menu);
        if (sliderState.min !== initialMin) {
          throw chatGptModelControlUnavailableError("ChatGPT changed its effort range origin during selection");
        }
        if (sliderState.value !== previousValue) break;
        await new Promise(resolveSleep => setTimeout(resolveSleep, 50));
      } while (Date.now() < changeDeadline);
      if (sliderState.value !== previousValue + direction) {
        throw chatGptModelControlUnavailableError(
          `ChatGPT effort slider did not move exactly one step with ${key}`
          + ` (before=${previousValue}; after=${sliderState.value})`,
        );
      }
    }
    await settleChatGptUi();
    const selectedState = await readAvailableEffort(sliderContainer, activation.menu);
    if (selectedState.min !== initialMin || selectedState.value !== targetValue) {
      throw chatGptModelControlUnavailableAdapterError("ChatGPT changed its effort range or selection before the menu closed");
    }
    await captureDiagnostic?.("effort-selected");
    await page.keyboard.press("Escape");
    await settleChatGptUi();
    // While open, the trigger reads "Thinking effort", not the selected value. Read its
    // closed label and reopen the menu once to prove the selection survived the commit.
    const selectedMode: SelectedChatGptWebModelMode = {
      ...mode,
      ...(modelFamily ? { modelFamily } : {}),
      selection: { url: selectionUrl, label: (await currentEffort.innerText()).trim() },
    };
    console.log("[post08] first assertSelectedEffort");
    await this.assertSelectedEffort(page, selectedMode, false);
    console.log("[post08] confirmation menu");
    const confirmation = await activateChatGptEffortMenu(page, currentEffort);
    const confirmationDeadline = Date.now() + 5_000;
    while (Date.now() < confirmationDeadline) {
      if ((await confirmation.slider.count().catch(() => 0)) > 0) break;
      await new Promise(resolveSleep => setTimeout(resolveSleep, 50));
    }
    if ((await confirmation.slider.count().catch(() => 0)) === 0) {
      throw chatGptModelControlUnavailableAdapterError("ChatGPT did not reopen its effort slider for confirmation");
    }
    console.log("[post08] confirmed state");
    const confirmedState = await readAvailableEffort(confirmation.sliderContainer, confirmation.menu);
    if (confirmedState.min !== initialMin || confirmedState.value !== targetValue) {
      throw chatGptModelControlUnavailableAdapterError("ChatGPT did not persist the requested effort after closing its menu");
    }
    console.log("[post08] assert model family", { modelFamily, uiEffortIndex });
    if (modelFamily) await assertChatGptModelFamily(confirmation, modelFamily, mode.effort, uiEffortIndex, 1_000);
    console.log("[post08] usage model read");
    // A bare 'Pro' trigger does not identify the family selected by ChatGPT's Latest option.
    // Unknown evidence remains visible as unclassified Pro usage in Limits.
    if (trackUsage) {
      selectedMode.usageModel = await readChatGptUsageModel(
        confirmation.slider,
        mode.effort === "max",
        confirmation.page,
        CHATGPT_ACTIVE_EFFORT_SLIDER_SELECTOR,
      )
        .catch(() => mode.effort === "max" ? "pro-unknown" as const : "other" as const);
    }
    await page.keyboard.press("Escape");
    await settleChatGptUi();
    console.log("[post08] final assertSelectedEffort");
    await this.assertSelectedEffort(page, selectedMode, false);
    console.log("[post08] confirmed");
    await captureDiagnostic?.("effort-selection-confirmed");
    return selectedMode;
    } catch (error) {
      console.error("[selectModelAndEffort] post-slider failed", {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      throw error;
    }
  }

  private async assertSelectedEffort(page: Page, mode: SelectedChatGptWebModelMode, verifyFamily = true): Promise<void> {
    if (!mode.selection) return;
    const composer = await this.activeComposer(page);
    const controls = composer.locator("xpath=ancestor::form[1]")
      .locator(CHATGPT_EFFORT_CONTROL_SELECTOR).filter({ visible: true });
    if (page.url() !== mode.selection.url || !mode.selection.label || await controls.count() !== 1) {
      throw chatGptModelControlUnavailableAdapterError("ChatGPT changed the selected model's browser surface before submission");
    }
    const control = controls.first();
    if ((await control.innerText()).trim() !== mode.selection.label
      || await control.getAttribute("aria-expanded") !== "false"
      || !await composer.isEditable()) {
      throw chatGptModelControlUnavailableAdapterError(
        "ChatGPT did not retain the selected effort in its ready composer; the message was not submitted",
      );
    }
    if (verifyFamily && mode.modelFamily && mode.uiEffortIndex !== null) {
      const menu = await activateChatGptEffortMenu(page, control);
      try {
        if (mode.lockedInstant) {
          if ((mode.modelFamily !== "6" && mode.modelFamily !== "6.2")
            || !await hasConfirmedLockedInstant(menu, mode.modelFamily)) {
            throw unconfirmedLockedInstantError();
          }
        } else {
          await assertChatGptModelFamily(menu, mode.modelFamily, mode.effort, mode.uiEffortIndex);
        }
      } finally {
        await page.keyboard.press("Escape");
      }
      if (page.url() !== mode.selection.url || (await control.innerText()).trim() !== mode.selection.label
        || await control.getAttribute("aria-expanded") !== "false" || !await composer.isEditable()) {
        throw chatGptModelControlUnavailableAdapterError("ChatGPT changed the model while checking its family before submission");
      }
    }
  }

  private async activeComposer(
    page: Page,
    timeoutMs = 30_000,
    abortSignal?: AbortSignal,
  ): Promise<Locator> {
    const composers = page.locator(CHATGPT_COMPOSER_SELECTOR).filter({ visible: true });
    const deadline = Date.now() + timeoutMs;
    let count = 0;
    while (Date.now() < deadline) {
      throwIfPromptAttachmentAborted(abortSignal);
      count = await withBrowserTurnAbort(
        withChatGptBrowserObservationTimeout(
          composers.count(),
          Math.max(1, Math.min(CHATGPT_BROWSER_OBSERVATION_PROBE_TIMEOUT_MS, deadline - Date.now())),
        ),
        abortSignal,
      );
      if (count === 1) return composers.first();
      await withBrowserTurnAbort(
        new Promise(resolveSleep => setTimeout(resolveSleep, 50)),
        abortSignal,
      );
    }
    throw new Error(
      "ChatGPT composer is unavailable. Reload ChatGPT and retry the task.",
      { cause: new Error(`Visible ChatGPT composer count was ${count}`) },
    );
  }

  private async focusComposer(page: Page, signal?: AbortSignal): Promise<void> {
    await withBrowserTurnAbort(page.evaluate((selector) => {
      const composer = Array.from(document.querySelectorAll(selector)).find((el): el is HTMLElement => {
        if (!el.isConnected) return false;
        const style = getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
      });
      if (!composer) throw new Error("ChatGPT composer is unavailable");
      composer.focus({ preventScroll: true });
    }, CHATGPT_COMPOSER_SELECTOR), signal);
  }

  private async clearComposerViaKeyboard(page: Page, signal?: AbortSignal): Promise<void> {
    await withBrowserTurnAbort(page.evaluate((selector) => {
      const composer = Array.from(document.querySelectorAll(selector)).find((el): el is HTMLElement => {
        if (!el.isConnected) return false;
        const style = getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
      });
      if (!composer) throw new Error("ChatGPT composer is unavailable");
      composer.focus({ preventScroll: true });
      const range = document.createRange();
      range.selectNodeContents(composer);
      const selection = window.getSelection();
      if (!selection) throw new Error("ChatGPT selection unavailable");
      selection.removeAllRanges();
      selection.addRange(range);
      document.execCommand("delete");
    }, CHATGPT_COMPOSER_SELECTOR), signal);
  }

  /** Prepare and verify the explicitly selected new-chat surface. */
  private async prepareChatSurface(
    page: Page,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
    abortSignal?: AbortSignal,
  ): Promise<Locator> {
    throwIfPromptAttachmentAborted(abortSignal);
    // Launcher verification refreshes its owned page before attaching Playwright so a newly added
    // connector is present in the catalog. Navigating again here destroys that freshly hydrated
    // document and made the first verification race a second SPA bootstrap. A leased turn starts on
    // about:blank and therefore still performs exactly one navigation through this same method.
    const targetUrl = chatGptNewChatUrl(this.config.useTemporaryChats);
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= CHATGPT_CF_RECOVERY_MAX_ATTEMPTS; attempt++) {
      if (page.url() !== targetUrl) {
        await withBrowserTurnAbort(page.goto(targetUrl, {
          waitUntil: "domcontentloaded",
          timeout: 60_000,
        }), abortSignal);
      } else if (attempt > 1) {
        await withBrowserTurnAbort(page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 }), abortSignal);
      }
      await captureDiagnostic?.("new-chat-navigation-complete");
      // Recover from a Cloudflare "Just a moment..." interstitial before spending the full
      // composer timeout, and only while pre-submission. Give a managed challenge time to
      // auto-solve first so a reload doesn't reset a solvable one; reload only if it persists.
      // A failed page read is not evidence of an expired login; the authenticated-session
      // check below still owns login failures.
      if (attempt < CHATGPT_CF_RECOVERY_MAX_ATTEMPTS && await isCloudflareChallengePage(page)) {
        if (!(await waitForCloudflareChallengeToClear(page, CHATGPT_CF_AUTOSOLVE_TIMEOUT_MS, abortSignal))) {
          await withBrowserTurnAbort(new Promise(resolve => setTimeout(resolve, CHATGPT_CF_RECOVERY_DELAY_MS)), abortSignal);
          await captureDiagnostic?.("cloudflare-challenge-reloaded");
          continue;
        }
        await captureDiagnostic?.("cloudflare-challenge-autosolved");
      }
      try {
        const composer = await this.activeComposer(page, 30_000, abortSignal);
        throwIfPromptAttachmentAborted(abortSignal);
        await captureDiagnostic?.("composer-ready");
        await throwIfChatGptSessionFailureAlert(page);
        await assertAuthenticatedChatGptPage(page);
        await assertNewChatPage(page, this.config.useTemporaryChats);
        await captureDiagnostic?.("session-verified");
        return composer;
      } catch (error) {
        lastError = error;
        // Retry only when the page still looks like a Cloudflare challenge; otherwise rethrow
        // the original error unchanged (no behavior change on healthy or non-challenge failures).
        if (attempt >= CHATGPT_CF_RECOVERY_MAX_ATTEMPTS || !(await isCloudflareChallengePage(page))) throw error;
        await withBrowserTurnAbort(new Promise(resolve => setTimeout(resolve, CHATGPT_CF_RECOVERY_DELAY_MS)), abortSignal);
        await captureDiagnostic?.("cloudflare-challenge-reloaded");
      }
    }
    throw lastError instanceof Error ? lastError : new Error("ChatGPT composer is unavailable after Cloudflare challenge retries");
  }

  private async waitForTurnDomMutation(page: Page, timeoutMs = 50): Promise<void> {
    await page.evaluate(({ timeout, attributeFilter }) => new Promise<void>(resolveMutation => {
      let settled = false;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        clearTimeout(timeoutTimer);
        if (settleTimer) clearTimeout(settleTimer);
        resolveMutation();
      };
      const observer = new MutationObserver(() => {
        if (settleTimer) return;
        // Let one React mutation batch finish before the next compact state read.
        settleTimer = setTimeout(finish, 16);
      });
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter,
      });
      const timeoutTimer = setTimeout(finish, timeout);
    }), { timeout: timeoutMs, attributeFilter: [...CHATGPT_DOM_REVISION_ATTRIBUTES] });
  }

  private async waitForTurnDomOrExternalProgress(
    page: Page,
    afterProgressRevision: number,
    externalProgress?: ChatGptTurnProgressReader,
    signal?: AbortSignal,
  ): Promise<void> {
    const domMutation = this.waitForTurnDomMutation(page);
    if (!externalProgress) {
      await withBrowserTurnAbort(domMutation, signal);
      return;
    }
    const progressWaitAbort = new AbortController();
    const progressSignal = signal
      ? AbortSignal.any([progressWaitAbort.signal, signal])
      : progressWaitAbort.signal;
    try {
      await withBrowserTurnAbort(Promise.race([
        domMutation,
        externalProgress.waitForChange(afterProgressRevision, progressSignal).then(() => undefined),
      ]), signal);
    } finally {
      progressWaitAbort.abort();
    }
  }

  private async waitForSubmissionAccepted(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    signal?: AbortSignal,
    externalProgress?: ChatGptTurnProgressReader,
    initialToolBatchRevision = externalProgress?.snapshot().lastToolBatchRevision ?? 0,
    completionTracker?: ChatGptCompletionTracker,
  ): Promise<ChatGptSubmissionEvidence> {
    if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    for (;;) {
      if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      const progress = externalProgress?.snapshot();
      // Acceptance does not require a responsive renderer once this exact turn has called MCP.
      // waitForNewAssistantTurn still captures and acknowledges the pre-tool answer boundary
      // before the broker may dispatch those tools.
      if (progress && progress.lastToolBatchRevision > initialToolBatchRevision) return "mcp_tool_call";
      // Until the new response is bound, last() can still be a historical failed answer.
      // Response errors are checked against the bound current turn in the observation loops.
      const observeDom = async (): Promise<ChatGptSubmissionEvidence | undefined> => {
        await throwIfChatGptSessionFailureAlert(page);
        await throwIfChatGptRateLimitDialog(page);
        return this.currentSubmissionEvidence(page, baseline, signal);
      };
      let evidence: ChatGptSubmissionEvidence | undefined;
      if (externalProgress) {
        const progressWaitAbort = new AbortController();
        const progressSignal = signal
          ? AbortSignal.any([progressWaitAbort.signal, signal])
          : progressWaitAbort.signal;
        try {
          const observed = await withBrowserTurnAbort(Promise.race([
            observeDom().then(value => ({ kind: "dom" as const, value })),
            externalProgress.waitForChange(progress?.revision ?? 0, progressSignal)
              .then(() => ({ kind: "external" as const })),
          ]), signal);
          if (observed.kind === "external") continue;
          evidence = observed.value;
        } finally {
          progressWaitAbort.abort();
        }
      } else {
        evidence = await observeDom();
      }
      if (evidence) return evidence;
      await this.waitForTurnDomOrExternalProgress(
        page,
        progress?.revision ?? 0,
        externalProgress,
        signal,
      );
    }
  }

  private async submissionDomState(
    page: Page,
    cache?: ChatGptSubmissionDomCache,
    signal?: AbortSignal,
  ): Promise<ChatGptSubmissionDomState> {
    throwIfPromptAttachmentAborted(signal);
    const observed = await withChatGptBrowserObservationTimeout(withBrowserTurnAbort(page.evaluate(options => {
      type ObserverState = { id: string; revision: number; observer: MutationObserver; turnHistory?: Set<string> };
      const scope = globalThis as typeof globalThis & {
        __CODEX_WEB_GPT_TURN_OBSERVER__?: ObserverState;
      };
      const observerState = scope.__CODEX_WEB_GPT_TURN_OBSERVER__ ??= (() => {
        const state: ObserverState = {
          id: `${performance.timeOrigin}:${Math.random().toString(36).slice(2)}`,
          revision: 0,
          observer: undefined as unknown as MutationObserver,
        };
        state.observer = new MutationObserver(() => {
          state.revision += 1;
        });
        state.observer.observe(document.documentElement, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: options.attributeFilter,
        });
        return state;
      })();
      const observerKey = `${observerState.id}:${observerState.revision}`;
      if (options.knownKey === observerKey) return { key: observerKey };
      const identities = (elements: Element[], attribute: string): string[] => {
        const values = elements.map(element => element.getAttribute(attribute));
        if (values.some(value => typeof value !== "string" || value.trim().length === 0)) {
          throw new Error(`ChatGPT conversation turn has no stable ${attribute} identity`);
        }
        const typed = values as string[];
        if (new Set(typed).size !== typed.length) {
          throw new Error("ChatGPT exposed duplicate conversation turn identities");
        }
        return typed;
      };
      const visible = (element: Element): boolean => {
        const candidate = element as HTMLElement;
        const style = getComputedStyle(candidate);
        const bounds = candidate.getBoundingClientRect();
        return candidate.isConnected
          && style.visibility !== "hidden"
          && (bounds.width > 0 || bounds.height > 0);
      };
      // data-testid contains a display index: ChatGPT can renumber it while the same turn lives.
      // Virtualization removes a turn's section, but retains its outer identity container.
      const containers = [...document.querySelectorAll("[data-turn-id-container]")].filter(element =>
        !element.closest("[data-turn-key]")
        && element.parentElement?.closest("[data-turn-id-container]")?.getAttribute("data-turn-id-container")
          !== element.getAttribute("data-turn-id-container"));
      const turnIdentities = identities(containers, "data-turn-id-container");
      const legacyTurns = (selector: string) => [...document.querySelectorAll(selector)]
        .filter(element => element.getAttribute("data-turn-key") == null);
      const userIdentities = identities(legacyTurns(options.userTurnSelector), "data-turn-id");
      const responseIdentities = identities(legacyTurns(options.assistantTurnSelector), "data-turn-id");
      const knownTurns = new Set(turnIdentities);
      if ([...userIdentities, ...responseIdentities].some(identity => !knownTurns.has(identity))) {
        throw new Error("ChatGPT conversation turn has no matching identity container");
      }
      const groups = [...document.querySelectorAll("[data-turn-key]")];
      const groupKeys = identities(groups, "data-turn-key");
      groups.forEach((group, index) => {
        const user = `group:user:${groupKeys[index]}`;
        const assistant = `group:assistant:${groupKeys[index]}`;
        // Keep both logical roles in the baseline even when virtualization unmounts their
        // contents. Remounting an old answer must never acknowledge a new submission.
        turnIdentities.push(user, assistant);
        if (group.querySelector("[data-user-message-bubble]")) userIdentities.push(user);
        if (group.querySelector('[data-conversation-role="assistant"], [data-chatgpt-agent-turn-start]')) responseIdentities.push(assistant);
      });
      // #948, observed 2026-11-08: scrolling can unmount the whole group. Retained
      // documents outlive browser helpers, so remember actually observed identities
      // with the document observer. Never infer identities from message text.
      const turnHistory = observerState.turnHistory ??= new Set<string>();
      for (const identity of turnIdentities) turnHistory.add(identity);
      return {
        key: observerKey,
        snapshot: {
          userTurnCount: userIdentities.length,
          assistantTurnCount: responseIdentities.length,
          visibleStopButtonCount: [...document.querySelectorAll(options.stopButtonSelector)].filter(visible).length,
          turnIdentities,
          userIdentities,
          responseIdentities,
          observedTurnIdentities: [...turnHistory],
        },
      };
    }, {
      userTurnSelector: CHATGPT_USER_TURN_SELECTOR,
      assistantTurnSelector: CHATGPT_ASSISTANT_TURN_SELECTOR,
      stopButtonSelector: CHATGPT_STOP_BUTTON_SELECTOR,
      knownKey: cache?.key,
      attributeFilter: [...CHATGPT_DOM_REVISION_ATTRIBUTES],
    }), signal));
    const snapshot = observed.snapshot ?? cache?.snapshot;
    if (!snapshot) throw new Error("ChatGPT turn DOM revision cache has no baseline snapshot");
    if (observed.snapshot && cache) {
      cache.key = observed.key;
      cache.snapshot = observed.snapshot;
      cache.fullScans = (cache.fullScans ?? 0) + 1;
    } else if (!observed.snapshot && cache?.snapshot) {
      cache.cacheHits = (cache.cacheHits ?? 0) + 1;
    }
    return snapshot;
  }

  private async currentSubmissionEvidence(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    signal?: AbortSignal,
  ): Promise<ChatGptSubmissionEvidence | undefined> {
    const state = await this.submissionDomState(page, baseline.domCache, signal);
    await this.reconcileMultipartHistory(page, baseline, state, signal);
    const evidence = chatGptSubmissionEvidence({
      initialTurnIdentities: baseline.initialTurnIdentities,
      userIdentities: state.userIdentities,
      responseIdentities: state.responseIdentities,
      generationRunning: state.visibleStopButtonCount > 0,
    });
    if (evidence === "user_turn") {
      // Activity can temporarily replace this group before the assistant is mounted.
      // Preserve the identity that acknowledged Send, independently of rendered text.
      const identity = chatGptNewTurnIdentity(baseline.initialTurnIdentities, state.userIdentities)!;
      if (baseline.acceptedUserIdentity && baseline.acceptedUserIdentity !== identity) {
        throw new Error("ChatGPT changed the user turn that acknowledged the submission");
      }
      baseline.acceptedUserIdentity = identity;
    }
    return evidence;
  }

  private async reconcileMultipartHistory(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    state: ChatGptSubmissionDomState,
    signal?: AbortSignal,
  ): Promise<void> {
    const stages = baseline.acknowledgedStages;
    if (!stages?.length) return;
    for (const stage of stages) {
      if (stage.identities.filter(identity => state.turnIdentities.includes(identity)).length > 1) {
        throw new Error("ChatGPT duplicated an acknowledged Bigger Context exchange");
      }
    }
    const known = new Set(baseline.initialTurnIdentities);
    const candidates = state.turnIdentities.filter(identity => identity.startsWith("group:assistant:")
      && !known.has(identity));
    for (const identity of candidates) {
      const previousStage = stages.find(stage => stage.identities.includes(identity));
      if (previousStage) {
        known.add(identity);
        known.add(`group:user:${identity.slice("group:assistant:".length)}`);
        continue;
      }
      // A newly submitted group already has a user bubble while its assistant area may
      // not exist yet. Inspect the existing group; waiting for an assistant here turns
      // normal response startup into repeated DOM observation timeouts.
      const locator = page.locator(`[data-turn-key=${JSON.stringify(identity.slice("group:assistant:".length))}]`);
      const snapshot = await this.responseDomSnapshot(locator, {});
      const ackStage = stages.find(candidate => candidate.acknowledgement === snapshot.visibleText.trim());
      // An unfinished group without a stage acknowledgement cannot prove a history
      // rebind, including when virtualization has unmounted earlier stages. Its
      // bubble can disappear into Activity after Send; expanding it blocks acceptance
      // on a control that ChatGPT has already removed. Completed exchanges and
      // previous acknowledgements still undergo the full duplicate/content checks.
      if (!snapshot.completionActionVisible && !ackStage) {
        continue;
      }
      const observed = await this.withExpandedUserMessage(locator, content =>
        withChatGptBrowserObservationTimeout(withBrowserTurnAbort(content.evaluate(readChatGptUserMessage), signal)), signal);
      const text = observed?.text.replace(/\r\n?/g, "\n");
      // Only this transaction's already completed stages may acquire a new identity. A
      // matching acknowledgement alone cannot prove that the uploaded context survived.
      const verifiedSnapshot = await this.responseDomSnapshot(locator, {});
      const stage = stages.find(candidate => candidate.text.replace(/\r\n?/g, "\n") === text);
      const verifiedAckStage = stages.find(candidate => candidate.acknowledgement === verifiedSnapshot.visibleText.trim());
      if (!stage && !verifiedAckStage) continue;
      if (!stage || stage !== verifiedAckStage || !verifiedSnapshot.completionActionVisible) {
        throw new Error("ChatGPT changed an acknowledged Bigger Context exchange");
      }
      // Expanding the message yields to the page. A concurrent new/duplicated turn
      // must not disappear from the caller's earlier submission snapshot.
      const current = await this.submissionDomState(page, baseline.domCache, signal);
      if (current.turnIdentities.length !== state.turnIdentities.length
        || current.turnIdentities.some(turn => !state.turnIdentities.includes(turn))) {
        throw new Error("ChatGPT changed conversation turns while verifying an acknowledged Bigger Context exchange");
      }
      if (stage.identities.some(previous => state.turnIdentities.includes(previous))) {
        throw new Error("ChatGPT duplicated an acknowledged Bigger Context exchange");
      }
      stage.identities.push(identity);
      known.add(identity);
      known.add(`group:user:${identity.slice("group:assistant:".length)}`);
    }
    baseline.initialTurnIdentities = [...known];
  }

  private async captureSubmissionBaseline(
    page: Page,
    submittedText?: string,
    acknowledgedStages: readonly ChatGptAcknowledgedMultipartStage[] = [],
    turnToken?: string,
  ): Promise<ChatGptSubmissionBaseline> {
    if (turnToken !== undefined && (!/^turn_[A-Za-z0-9_-]{32}$/.test(turnToken) || !submittedText?.includes(turnToken))) {
      throw new Error("ChatGPT submission identity does not match its prepared prompt");
    }
    const userTurns = page.locator(CHATGPT_USER_TURN_SELECTOR);
    const responseTurns = page.locator(CHATGPT_ASSISTANT_TURN_SELECTOR);
    const domCache: ChatGptSubmissionDomCache = {};
    const state = await this.submissionDomState(page, domCache);
    const baseline: ChatGptSubmissionBaseline = {
      userTurns,
      responseTurns,
      initialTurnIdentities: [],
      domCache,
      submittedText,
      turnToken,
      acknowledgedStages: [...acknowledgedStages],
    };
    // A stage can persist under its new key before the next baseline is captured.
    await this.reconcileMultipartHistory(page, baseline, state);
    // A completed stage can be entirely unmounted at this point. Remember its
    // verified identities so remounting it cannot acknowledge this next Send.
    baseline.initialTurnIdentities = [...new Set([
      // Copy history before Send; later observations must not enroll a competing turn.
      ...state.observedTurnIdentities,
      ...acknowledgedStages.flatMap(stage => stage.identities.flatMap(identity => identity.startsWith("group:assistant:")
        ? [identity, `group:user:${identity.slice("group:assistant:".length)}`] : [identity])),
    ])];
    return baseline;
  }

  private async waitForNewAssistantTurn(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    deadline: number | undefined,
    signal?: AbortSignal,
    externalProgress?: ChatGptTurnProgressReader,
    graceMs: number = CHATGPT_RESPONSE_DOM_GRACE_MS,
    completionTracker?: ChatGptCompletionTracker,
    recoverObservation?: ChatGptObservationRecovery,
    generation?: { active(): boolean; progress(): void; checkFailure?(): Promise<void>; checkMissingAnswer?(): void },
  ): Promise<ChatGptAssistantTurnBinding> {
    let observationPage = page;
    let observationBaseline = baseline;
    let recoveryAttempts = 0;
    let responseDeadline = Math.min(
      deadline ?? Number.POSITIVE_INFINITY,
      Date.now() + graceMs,
    );
    for (;;) {
      if (signal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      if (await observationPage.isClosed()) throw chatGptBrowserTabClosedError();
      let progress = externalProgress?.snapshot();
      if (progress?.lastProgressAt !== undefined) {
        responseDeadline = Math.min(
          deadline ?? Number.POSITIVE_INFINITY,
          Math.max(responseDeadline, progress.lastProgressAt + graceMs),
        );
      }
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new Error("ChatGPT web turn timed out");
      }
      await throwIfChatGptSessionFailureAlert(observationPage);
      await throwIfChatGptRateLimitDialog(observationPage);
      await generation?.checkFailure?.();
      let state: ChatGptSubmissionDomState;
      try {
        state = await this.submissionDomState(
          observationPage,
          observationBaseline.domCache,
          signal,
        );
        await this.reconcileMultipartHistory(observationPage, observationBaseline, state, signal);
      } catch (error) {
        const latestProgress = externalProgress?.snapshot();
        if (error instanceof ChatGptBrowserObservationTimeoutError && recoverObservation) {
          recoveryAttempts += 1;
          if (recoveryAttempts > MAX_CHATGPT_BROWSER_PAGE_REBINDS) {
            throw new Error(
              `ChatGPT accepted the message, but its DOM remained unresponsive after ${MAX_CHATGPT_BROWSER_PAGE_REBINDS} same-page rebinds`,
              { cause: error },
            );
          }
          const recovered = await recoverObservation(
            recoveryAttempts,
            error,
            observationBaseline,
            signal,
          );
          observationPage = recovered.page;
          observationBaseline = recovered.baseline;
          continue;
        }
        if (!chatGptExternalProgressIsLive(latestProgress, Date.now(), graceMs)) throw error;
        await this.waitForTurnDomOrExternalProgress(
          observationPage,
          latestProgress?.revision ?? 0,
          externalProgress,
          signal,
        );
        continue;
      }
      recoveryAttempts = 0;
      // A tool batch can arrive while the DOM probe is in flight. Read progress again before
      // acknowledging its boundary; the pre-probe snapshot can otherwise leave the broker waiting
      // despite this exact iteration having successfully observed the page.
      progress = externalProgress?.snapshot();
      const identity = chatGptNewTurnIdentity(
        observationBaseline.initialTurnIdentities,
        state.responseIdentities,
      );
      if (progress
        && externalProgress
        && completionTracker?.needsToolBatchObservation(progress.lastToolBatchRevision)) {
        const boundaryText = identity
          ? (await this.responseDomSnapshot(
            observationPage.locator(chatGptAssistantTurnSelector(identity)),
            {},
          )).visibleText
          : "";
        completionTracker.observeToolBatch(progress.lastToolBatchRevision, boundaryText);
        await externalProgress.acknowledgeToolBatch(progress.lastToolBatchRevision);
      }
      if (identity) return {
        identity,
        locator: observationPage.locator(chatGptAssistantTurnSelector(identity)),
        acceptedTurnIdentities: state.turnIdentities,
      };
      if (!chatGptExternalProgressSuppressesDomHealth(progress, Date.now())) {
        generation?.checkMissingAnswer?.();
      }
      // The power UI can expose Stop for a long reasoning phase before mounting any assistant
      // node. Fresh generation evidence extends only DOM grace, never the caller's deadline.
      if (state.visibleStopButtonCount > 0 || generation?.active()) {
        responseDeadline = Math.min(deadline ?? Number.POSITIVE_INFINITY, Date.now() + graceMs);
        generation?.progress();
      }
      // A delayed renderer wake can cross the grace while the assistant appears. Only a fresh
      // observation can prove it is still missing; the explicit turn deadline remains above.
      if (Date.now() >= responseDeadline
        && !chatGptExternalProgressSuppressesDomHealth(progress, Date.now())) {
        throw new Error("ChatGPT accepted the message but did not expose its assistant turn in the DOM");
      }
      await this.waitForTurnDomOrExternalProgress(
        observationPage,
        progress?.revision ?? 0,
        externalProgress,
        signal,
      );
    }
  }

  private async reconcileAssistantTurnBinding(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    binding: ChatGptAssistantTurnBinding,
    signal?: AbortSignal,
  ): Promise<ChatGptAssistantTurnBinding> {
    const boundCount = await withChatGptBrowserObservationTimeout(
      withBrowserTurnAbort(binding.locator.count(), signal),
    );
    if (boundCount === 1) return binding;
    if (boundCount > 1) {
      throw new Error(`ChatGPT exposed ${boundCount} DOM nodes for the bound assistant turn`);
    }
    const state = await this.submissionDomState(page, baseline.domCache, signal);
    await this.reconcileMultipartHistory(page, baseline, state, signal);
    const acceptedTurns = new Set([...binding.acceptedTurnIdentities, ...baseline.initialTurnIdentities]);
    const identity = chatGptReboundTurnIdentity(
      baseline.initialTurnIdentities,
      binding.identity,
      state.responseIdentities,
    );
    const newUsers = state.userIdentities.filter(identity => !acceptedTurns.has(identity));
    if (newUsers.length > 0) {
      // Activity can unmount the accepted user group while it renders a temporary
      // assistant group. Its return must match the ID that acknowledged Send. If no
      // user ID was observed then, verify this turn's broker token or the complete
      // submitted text for browser-only messages. A
      // surviving old group or any competing new turn remains foreign.
      const user = newUsers[0]!;
      const replacement = identity && newUsers.length === 1
        && binding.identity.startsWith("group:assistant:")
        && user.startsWith("group:user:")
        && identity === `group:assistant:${user.slice("group:user:".length)}`
        && !state.turnIdentities.includes(binding.identity)
        && state.turnIdentities.every(turn => acceptedTurns.has(turn) || turn === user || turn === identity);
      let matches = false;
      if (replacement) {
        const locator = page.locator(chatGptAssistantTurnSelector(identity!));
        matches = baseline.acceptedUserIdentity
          ? user === baseline.acceptedUserIdentity
          : Boolean(baseline.submittedText) && await this.userMessageMatchesSubmission(locator, baseline.submittedText!, signal, baseline.turnToken);
        // The accepted user identity, broker token or exact text establishes ownership.
        // Activity can replace its temporary group while still generating; requiring
        // a completed answer here mistakes that same unfinished turn for a foreign one.
      }
      if (!matches) throw new Error("ChatGPT opened another user turn while the bound assistant response was detached");
      // Expanding a truncated bubble can yield to another DOM update. Keep the
      // no-competing-turn check valid after that action, not just before it.
      const current = await this.submissionDomState(page, baseline.domCache, signal);
      if (!current.userIdentities.includes(user) || !current.responseIdentities.includes(identity!)
        || current.turnIdentities.includes(binding.identity)
        || current.turnIdentities.some(turn => !acceptedTurns.has(turn) && turn !== user && turn !== identity)) {
        throw new Error("ChatGPT changed conversation turns while verifying the submitted message");
      }
    }
    if (!identity || identity === binding.identity) return binding;
    return {
      identity,
      locator: page.locator(chatGptAssistantTurnSelector(identity)),
      acceptedTurnIdentities: state.turnIdentities,
    };
  }

  private async withExpandedUserMessage<T>(
    group: Locator,
    read: (content: Locator) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    const bubble = group.locator("[data-user-message-bubble]");
    if (await bubble.count() !== 1) return undefined;
    // Inline links have their own search targets. Only the outer message target
    // identifies the complete user content.
    const content = bubble.locator("[data-search-result-target]:not([data-search-result-target] [data-search-result-target])");
    if (await content.count() !== 1) return undefined;
    // Captured on 2026-10-15: long messages are truncated in the DOM, not just
    // clipped by CSS. Expand the message using its semantic control in any locale.
    const expand = bubble.locator('button[type="button"][aria-expanded][data-thread-find-skip="true"][data-markdown-copy="exclude"]');
    const count = await expand.count();
    if (count > 1) return undefined;
    if (count !== 1 || await expand.getAttribute("aria-expanded") !== "false") return read(content);
    // Expanding a large historical message can move the viewport far enough to
    // unmount the active answer. Read it temporarily, then restore the same view.
    const view = await group.evaluateHandle(element => {
      const scroll: { node: Element; top: number; left: number; bottom: boolean }[] = [];
      for (let node: Element | null = element.parentElement; node; node = node.parentElement) {
        if (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth) {
          scroll.push({ node, top: node.scrollTop, left: node.scrollLeft,
            bottom: node.scrollHeight - node.clientHeight - node.scrollTop <= 1 });
        }
      }
      return { scroll, focus: document.activeElement };
    });
    try {
      await expand.evaluate(node => (node as HTMLElement).focus({ preventScroll: true }));
      await expand.press("Enter", { signal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS });
      await expand.locator('xpath=self::*[@aria-expanded="true"]').waitFor({
        state: "attached", signal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
      });
      return await read(content);
    } finally {
      // Cleanup owns a separate bounded window even when the read was cancelled.
      try {
        if (await expand.count() !== 1) throw new Error("ChatGPT removed the message expansion control during verification");
        if (await expand.getAttribute("aria-expanded") === "true") {
          await expand.evaluate(node => (node as HTMLElement).focus({ preventScroll: true }));
          await expand.press("Enter", { timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS });
          await expand.locator('xpath=self::*[@aria-expanded="false"]').waitFor({
            state: "attached", timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
          });
        }
      } finally {
        try {
          await withChatGptBrowserObservationTimeout(view.evaluate(async saved => {
            if (saved.focus instanceof HTMLElement && saved.focus.isConnected) saved.focus.focus({ preventScroll: true });
            for (const { node, top, left, bottom } of saved.scroll) {
              if (node.isConnected) node.scrollTo({ left, top: bottom ? node.scrollHeight - node.clientHeight : top, behavior: "instant" });
            }
            await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          }));
        } finally { await view.dispose(); }
      }
    }
  }

  private async userMessageMatchesSubmission(group: Locator, submitted: string, signal?: AbortSignal, turnToken?: string): Promise<boolean> {
    return (await this.withExpandedUserMessage(group, async content => {
      if (turnToken !== undefined) {
        // The composer was already checked byte-for-byte before Send. ChatGPT's
        // rich-text renderer can rewrite JSON/link labels afterwards, so use the
        // exact broker identity for this turn, never a shared prompt prefix or a
        // token inferred from the rendered message. Expand first to expose its tail.
        return withChatGptBrowserObservationTimeout(withBrowserTurnAbort(content.evaluate((element, token) => {
          // textContent concatenates BR/block boundaries with the next word.
          // Read rendered boundaries, but inspect all source text for ambiguity.
          const raw = element.textContent ?? "";
          const candidates = [...raw.matchAll(/turn_[A-Za-z0-9_-]{32}/g)];
          const tokens = (element as HTMLElement).innerText
            .match(/(?<![A-Za-z0-9_-])turn_[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/g) ?? [];
          if (tokens.length !== 1 || tokens[0] !== token
            || candidates.length !== 1 || candidates[0]![0] !== token) return false;
          // innerText includes transparent text and falls back to textContent
          // for hidden roots. Every source character of the identity must render.
          const start = candidates[0]!.index!;
          const end = start + token.length;
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          let offset = 0;
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const next = offset + (node.textContent?.length ?? 0);
            if (next > start && offset < end) {
              for (let parent = node.parentElement; parent; parent = parent.parentElement) {
                const style = getComputedStyle(parent);
                if (parent.hidden || style.display === "none"
                  || style.visibility === "hidden" || style.opacity === "0") return false;
              }
            }
            offset = next;
            if (offset >= end) break;
          }
          return element.isConnected;
        }, turnToken), signal));
      }
      const observed = await withChatGptBrowserObservationTimeout(withBrowserTurnAbort(
        content.evaluate(readChatGptUserMessage, this.config?.appName), signal,
      ));
      return observed !== undefined && this.promptTextEquivalent(
        submitted.replace(/\r\n?/g, "\n"), observed.text.replace(/\r\n?/g, "\n"),
      );
    }, signal)) ?? false;
  }

  private async attachedPromptText(page: Page, abortSignal?: AbortSignal): Promise<string> {
    const composer = await this.activeComposer(page, 30_000, abortSignal);
    return composer.evaluate(element => {
      const clone = element.cloneNode(true) as HTMLElement;
      clone.querySelectorAll(
        // Read message content, not icon titles, embedded CSS or scripts. Literal
        // markup stays as text, and arbitrary non-editable content is still checked.
        'svg, style, script, [data-id^="plugin:"][data-keyword], [data-inline-selection-pill-cursor-target], [app-mention-path^="app://"][app-mention-display-name][contenteditable="false"]',
      )
        .forEach(part => part.remove());
      return [...clone.childNodes]
        .map(child => child.textContent ?? "")
        .join("\n")
        .trimStart();
    }, undefined, { timeout: 20_000, signal: abortSignal });
  }

  private async attachedPromptInnerText(page: Page, abortSignal?: AbortSignal): Promise<string> {
    const composer = await this.activeComposer(page, 30_000, abortSignal);
    return composer.evaluate(element => (element as HTMLElement).innerText.trimStart(), undefined, {
      timeout: 20_000,
      signal: abortSignal,
    });
  }

  private async assertPromptAttached(
    page: Page,
    prompt: string,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + 10_000;
    let observed = "";
    while (Date.now() < deadline) {
      throwIfPromptAttachmentAborted(abortSignal);
      observed = await this.attachedPromptText(page, abortSignal);
      throwIfPromptAttachmentAborted(abortSignal);
      if (this.promptTextEquivalent(prompt, observed)) return;
      // Block-based editors can keep line breaks in <br>/child blocks that textContent
      // flattens. innerText preserves them; it is only a fallback for the mismatch.
      const innerObserved = await this.attachedPromptInnerText(page, abortSignal);
      throwIfPromptAttachmentAborted(abortSignal);
      if (this.promptTextEquivalent(prompt, innerObserved)) return;
      observed = innerObserved;
      await withBrowserTurnAbort(
        new Promise(resolveSleep => setTimeout(resolveSleep, 50)),
        abortSignal,
      );
    }
    throwIfPromptAttachmentAborted(abortSignal);
    const commonPrefix = this.promptEquivalentPrefixLength(prompt, observed);
    throw new ChatGptPromptAttachmentIntegrityError(
      `ChatGPT composer did not preserve the complete prompt (expectedChars=${prompt.length}, actualChars=${observed.length}, commonPrefixChars=${commonPrefix})`,
    );
  }

  private selectedConnectorControl(composer: Locator): Locator {
    return composer
      .locator([
        `[data-id^="plugin:"][data-keyword=${JSON.stringify(this.config.appName)}]`,
        `[app-mention-path^="app://"][app-mention-display-name=${JSON.stringify(this.config.appName)}][contenteditable="false"]`,
      ].join(", "))
      .filter({ visible: true });
  }

  private async connectorIsSelected(composer: Locator, abortSignal?: AbortSignal): Promise<boolean> {
    const selected = this.selectedConnectorControl(composer);
    const keywords = await withBrowserTurnAbort(
      withChatGptBrowserObservationTimeout(selected.evaluateAll(elements => (
        elements.map(element => element.getAttribute("data-keyword") ?? element.getAttribute("app-mention-display-name"))
      ))),
      abortSignal,
    );
    const exactMatches = keywords.filter(keyword => keyword === this.config.appName).length;
    if (exactMatches > 1) {
      throw new Error(`ChatGPT composer exposed duplicate ${JSON.stringify(this.config.appName)} connector selections`);
    }
    return exactMatches === 1;
  }

  private async connectorMentionRowTitles(
    menuRows: Locator,
    abortSignal?: AbortSignal,
  ): Promise<string[]> {
    let texts: string[];
    try {
      texts = await withBrowserTurnAbort(
        withChatGptBrowserObservationTimeout(menuRows.filter({ visible: true }).allInnerTexts()),
        abortSignal,
      );
    } catch (error) {
      if (abortSignal?.aborted) throw error;
      texts = [];
    }
    return texts
      .map(text => (text.split("\n")[0] ?? "").replace(/\s+/g, " ").trim())
      .filter(title => title.length > 0);
  }

  private async connectorMentionFailure(
    menuRows: Locator,
    triggerAttempts: number,
    abortSignal?: AbortSignal,
  ): Promise<string> {
    const titles = await this.connectorMentionRowTitles(menuRows, abortSignal);
    const temporaryChatHint = this.config.useTemporaryChats
      ? "; if this connector is unavailable in Temporary Chat, turn off Settings → Temporary Chat in the launcher and retry"
      : "";
    if (titles.length === 0) {
      return `ChatGPT connector menu did not open after ${triggerAttempts} complete mention trigger attempt(s)` + temporaryChatHint;
    }
    if (this.config.appName === CHATGPT_CONNECTOR_NAME && titles.includes(DEV_CHATGPT_CONNECTOR_NAME)) {
      return `ChatGPT exposes the isolated DEV connector ${JSON.stringify(DEV_CHATGPT_CONNECTOR_NAME)},`
        + ` but production requires a separate connector named ${JSON.stringify(CHATGPT_CONNECTOR_NAME)};`
        + ` create ${JSON.stringify(CHATGPT_CONNECTOR_NAME)} against the production tunnel and leave the DEV connector unchanged`;
    }
    if (this.config.appName === CHATGPT_CONNECTOR_NAME && !titles.includes(CHATGPT_CONNECTOR_NAME)) {
      const legacyName = LEGACY_CHATGPT_CONNECTOR_NAMES.find(name => titles.includes(name));
      if (legacyName) return legacyChatGptConnectorMigrationMessage(legacyName);
    }
    return `ChatGPT connector menu opened but exposed no row named ${JSON.stringify(this.config.appName)}`
      + ` after ${triggerAttempts} complete mention trigger attempt(s)`
      + `; create a connector with that exact name before retrying` + temporaryChatHint;
  }

  private async clearChatGptComposerState(page: Page): Promise<void> {
    await runChatGptConnectorCleanup(async (deadline, signal) => {
      await pressChatGptConnectorEscape(page, deadline, signal);
      await this.focusComposer(page, signal);
      await withBrowserTurnAbort(page.keyboard.press(CHATGPT_COMPOSER_SELECT_ALL_KEY), signal);
      await withBrowserTurnAbort(page.keyboard.press("Backspace"), signal);
      await waitForChatGptConnectorPoll(CHATGPT_UI_SETTLE_MS, signal);
      const remainingText = await withBrowserTurnAbort(page.evaluate((selector) => {
        const composer = Array.from(document.querySelectorAll(selector)).find((el): el is HTMLElement => {
          if (!el.isConnected) return false;
          const style = getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
        });
        return composer?.textContent?.trim() ?? "";
      }, CHATGPT_COMPOSER_SELECTOR) as Promise<string>, signal);
      if (remainingText.length > 0) {
        throw new Error(
          `ChatGPT connector cleanup did not produce an empty composer`
          + ` (visibleCharacters=${remainingText.length})`,
        );
      }
    });
  }

  private async selectConnector(
    page: Page,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
    catalogRefreshAvailable = false,
    attemptBudget: ChatGptConnectorAttemptBudget = { triggerAttempts: 0 },
    abortSignal?: AbortSignal,
  ): Promise<Locator> {
    const capture = async (checkpoint: string): Promise<void> => {
      throwIfPromptAttachmentAborted(abortSignal);
      await withBrowserTurnAbort(captureDiagnostic?.(checkpoint) ?? Promise.resolve(), abortSignal);
      throwIfPromptAttachmentAborted(abortSignal);
    };
    let composer: Locator;
    const menuRows = page.locator('.__menu-item[tabindex="0"], [data-mention-list-scroll-area] button[data-list-navigation-item="true"]');
    const appResult = menuRows.filter({
      has: page.getByText(this.config.appName, { exact: true }),
    });
    try {
      composer = await this.activeComposer(page, 30_000, abortSignal);
      if (await this.connectorIsSelected(composer, abortSignal)) {
        if ((await this.attachedPromptText(page, abortSignal)).length === 0) {
          await capture("connector-already-selected");
          return composer;
        }
        // A restored draft can include both the connector and an earlier request. Selecting
        // that pill proves the connector, not an empty composer. Reset the owned draft before
        // attaching this request so it cannot be appended to the previous one.
        await this.clearChatGptComposerState(page);
        throwIfPromptAttachmentAborted(abortSignal);
        composer = await this.activeComposer(page, 30_000, abortSignal);
      }
      await this.clearComposerViaKeyboard(page, abortSignal);

      let firstMenuCaptured = false;
      while (attemptBudget.triggerAttempts < MAX_CHATGPT_CONNECTOR_TRIGGER_ATTEMPTS) {
        attemptBudget.triggerAttempts += 1;
        composer = await this.activeComposer(page, 30_000, abortSignal);
        await this.clearComposerViaKeyboard(page, abortSignal);
        await this.focusComposer(page, abortSignal);
        await withBrowserTurnAbort(settleChatGptUi(), abortSignal);
        await composer.pressSequentially(CHATGPT_CONNECTOR_MENTION_QUERY, {
          delay: 25,
          signal: abortSignal,
          timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
        });
        if (!firstMenuCaptured) {
          firstMenuCaptured = true;
          await capture("connector-mention-triggered");
        }
        try {
          await appResult.waitFor({
            state: "visible",
            timeout: 2_500,
            signal: abortSignal,
          });
          await capture("connector-menu-visible");
          break;
        } catch (error) {
          if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
          const visibleRows = await this.connectorMentionRowTitles(menuRows, abortSignal);
          const knownIdentityMismatch = this.config.appName === CHATGPT_CONNECTOR_NAME
            && (
              visibleRows.includes(DEV_CHATGPT_CONNECTOR_NAME)
              || LEGACY_CHATGPT_CONNECTOR_NAMES.some(name => visibleRows.includes(name))
            );
          if (knownIdentityMismatch) {
            await capture("connector-menu-missing");
            throw chatGptConnectorUnavailableError(
              await this.connectorMentionFailure(menuRows, attemptBudget.triggerAttempts, abortSignal),
            );
          }
          if (
            catalogRefreshAvailable
            && visibleRows.length > 0
            && !visibleRows.includes(this.config.appName)
            && attemptBudget.triggerAttempts < MAX_CHATGPT_CONNECTOR_TRIGGER_ATTEMPTS
          ) {
            throw new ChatGptConnectorCatalogStaleError(
              this.config.appName,
              attemptBudget.triggerAttempts,
            );
          }
          if (attemptBudget.triggerAttempts >= MAX_CHATGPT_CONNECTOR_TRIGGER_ATTEMPTS) {
            await capture("connector-menu-missing");
            throw chatGptConnectorUnavailableError(
              await this.connectorMentionFailure(menuRows, attemptBudget.triggerAttempts, abortSignal),
            );
          }
        }
      }
      const exactResultCount = await withBrowserTurnAbort(
        withChatGptBrowserObservationTimeout(appResult.count()),
        abortSignal,
      );
      if (exactResultCount !== 1) {
        throw chatGptConnectorUnavailableError(
          `ChatGPT connector menu did not expose one exact ${JSON.stringify(this.config.appName)} row`
          + ` after ${attemptBudget.triggerAttempts} complete mention trigger attempt(s)`,
        );
      }
      // Hidden launcher maintenance keeps a 1x1 Chromium viewport, so pointer activation cannot
      // reach this menu. Require the exact row to own ChatGPT's keyboard highlight first;
      // otherwise move the menu highlight until it does. Keep
      // focus on the composer, activate through the menu's real keyboard owner, then prove the exact
      // selected connector pill below.
      const rowHighlighted = async () => {
        const options = { signal: abortSignal, timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS };
        return await appResult.getAttribute("data-highlighted", options) !== null
          || await appResult.getAttribute("aria-current", options) === "true";
      };
      if (!await rowHighlighted()) {
        const visibleRowCount = await withBrowserTurnAbort(
          withChatGptBrowserObservationTimeout(menuRows.filter({ visible: true }).count()),
          abortSignal,
        );
        for (let step = 0; step < visibleRowCount && !await rowHighlighted(); step += 1) {
          await composer.press("ArrowDown", {
            signal: abortSignal,
            timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
          });
        }
      }
      if (!await rowHighlighted()) {
        throw new Error(`ChatGPT connector menu could not highlight ${JSON.stringify(this.config.appName)}`);
      }
      await composer.press("Enter", {
        signal: abortSignal,
        timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
      });
      await capture("connector-choice-activated");
      // Selecting a connector replaces the Lexical composer subtree. Resolve the active composer
      // again instead of returning the pre-selection locator, otherwise the real turn can focus a
      // detached/hidden editor even though verification just succeeded.
      const selectedComposer = await this.activeComposer(page, 30_000, abortSignal);
      const selectedConnector = this.selectedConnectorControl(selectedComposer);
      await selectedConnector.waitFor({
        state: "visible",
        timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
        signal: abortSignal,
      });
      if (!await this.connectorIsSelected(selectedComposer, abortSignal)) {
        throw new Error(`ChatGPT composer did not select ${JSON.stringify(this.config.appName)} connector`);
      }
      await capture("connector-selected");
      return selectedComposer;
    } catch (error) {
      try {
        await this.clearChatGptComposerState(page);
      } catch (cleanupError) {
        throw new ChatGptPersistentBrowserStateError(
          [error, cleanupError],
          "ChatGPT connector selection failed and its composer state could not be cleared",
        );
      }
      throw error;
    }
  }

  private async attachPrompt(
    page: Page,
    prompt: string,
    localTools: boolean,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
    abortSignal?: AbortSignal,
    catalogRefreshAvailable = false,
    connectorAttemptBudget?: ChatGptConnectorAttemptBudget,
    requireThink = false,
  ): Promise<void> {
    throwIfPromptAttachmentAborted(abortSignal);
    await throwIfChatGptRateLimitDialog(page);
    throwIfPromptAttachmentAborted(abortSignal);
    let composerMutationStarted = false;
    try {
      if (!localTools) {
        const composer = await this.activeComposer(page, 30_000, abortSignal);
        // Playwright's multiline fill maps through an input action that ChatGPT's Lexical editor can
        // collapse to the first paragraph on the launcher-owned Electron surface. Clear separately,
        // then transport the complete text through the browser's plain-text editing command.
        composerMutationStarted = true;
        await this.clearComposerViaKeyboard(page, abortSignal);
        await this.focusComposer(page, abortSignal);
        if (requireThink) {
          await setChatGptThinkMode(composer, true, captureDiagnostic, abortSignal);
        }
        await this.insertPromptText(page, prompt, abortSignal, true);
        await this.assertPromptAttached(page, prompt, abortSignal);
        return;
      }
      // A retained tab preserves history, but ChatGPT can require the plugin on each new
      // message. Reuse an existing selected pill only when selectConnector verifies it here.
      const selectedComposer = await this.selectConnector(
        page,
        captureDiagnostic,
        catalogRefreshAvailable,
        connectorAttemptBudget,
        abortSignal,
      );
      // selectConnector owns and rolls back every mutation until it returns. From this point the
      // attachment owns the selected pill and prompt text as one transaction.
      composerMutationStarted = true;
      if (requireThink) {
        // Selecting a plugin resets Think on Free accounts. Select it first, then
        // enable Think and verify that the selected plugin survives the toggle.
        await setChatGptThinkMode(selectedComposer, true, captureDiagnostic, abortSignal);
      }
      await this.focusComposer(page, abortSignal);
      await selectedComposer.press(CHATGPT_COMPOSER_DOCUMENT_END_KEY, {
        signal: abortSignal,
        timeout: CHATGPT_CONNECTOR_ACTION_TIMEOUT_MS,
      });
      await this.insertPromptText(page, ` ${prompt}`, abortSignal);
      await this.assertPromptAttached(page, prompt, abortSignal);
    } catch (error) {
      if (!composerMutationStarted || error instanceof ChatGptPersistentBrowserStateError) throw error;
      try {
        await this.clearChatGptComposerState(page);
      } catch (cleanupError) {
        console.error("[prompt-attach] original=", error, "cleanup=", cleanupError);
        throw new ChatGptPersistentBrowserStateError(
          [error, cleanupError],
          "ChatGPT prompt attachment failed and its composer state could not be cleared",
        );
      }
      console.error("[prompt-attach] original=", error);
      throw error;
    }
  }

  private async waitForSubmissionAcceptedWithRecovery(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    abortSignal?: AbortSignal,
    externalProgress?: ChatGptTurnProgressReader,
    initialToolBatchRevision = externalProgress?.snapshot().lastToolBatchRevision ?? 0,
    completionTracker?: ChatGptCompletionTracker,
    recoverObservation?: ChatGptObservationRecovery,
  ): Promise<ChatGptSubmissionEvidence> {
    let observationPage = page;
    let observationBaseline = baseline;
    let recoveryAttempts = 0;
    for (;;) {
      try {
        const evidence = await this.waitForSubmissionAccepted(
          observationPage,
          observationBaseline,
          abortSignal,
          externalProgress,
          initialToolBatchRevision,
          completionTracker,
        );
        return evidence;
      } catch (error) {
        if (!(error instanceof ChatGptBrowserObservationTimeoutError) || !recoverObservation) throw error;
        recoveryAttempts += 1;
        if (recoveryAttempts > MAX_CHATGPT_BROWSER_PAGE_REBINDS) {
          throw new Error(
            `ChatGPT submission DOM remained unresponsive after ${MAX_CHATGPT_BROWSER_PAGE_REBINDS} same-page rebinds`,
            { cause: error },
          );
        }
        const recovered = await recoverObservation(
          recoveryAttempts,
          error,
          observationBaseline,
          abortSignal,
        );
        observationPage = recovered.page;
        observationBaseline = recovered.baseline;
      }
    }
  }

  private async sendAttachedPrompt(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
    abortSignal?: AbortSignal,
    externalProgress?: ChatGptTurnProgressReader,
    submissionLifecycle?: Pick<BrowserTurn, "onSendActivated" | "onSubmitted">,
    completionTracker?: ChatGptCompletionTracker,
    recoverObservation?: ChatGptObservationRecovery,
  ): Promise<ChatGptSubmissionEvidence> {
    const composer = await this.activeComposer(page);
    const sendButton = composer
      .locator("xpath=ancestor::form[1]")
      .locator(CHATGPT_SEND_BUTTON_SELECTOR);
    await settleChatGptUi();
    const sendEnableDeadline = Date.now() + CHATGPT_SEND_ENABLE_GRACE_MS;
    for (;;) {
      if (abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      if (await page.isClosed()) throw chatGptBrowserTabClosedError();
      await throwIfChatGptSessionFailureAlert(page);
      await throwIfChatGptRateLimitDialog(page);
      let enabled = false;
      try {
        enabled = await sendButton.isEnabled();
      } catch {
        // Retry below until the send-enable grace deadline.
      }
      if (enabled) break;
      if (Date.now() >= sendEnableDeadline) {
        await captureDiagnostic?.("send-disabled");
        throw new Error("ChatGPT send button remained disabled after the complete prompt was attached");
      }
      await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
    }
    await captureDiagnostic?.("send-ready");
    const initialToolBatchRevision = externalProgress?.snapshot().lastToolBatchRevision ?? 0;
    await submissionLifecycle?.onSendActivated?.();
    const sendAbort = new AbortController();
    const sendSignal = abortSignal
      ? AbortSignal.any([abortSignal, sendAbort.signal])
      : sendAbort.signal;
    const activationAbort = new AbortController();
    const activationSignal = AbortSignal.any([sendSignal, activationAbort.signal]);
    let activationRetiredForRecovery = false;
    // Enter can already have submitted the prompt while the renderer blocks its command reply.
    // Observe acceptance concurrently; never press again or wait for that reply after proof.
    const activation = withBrowserTurnAbort(
      sendButton.press("Enter", { noWaitAfter: true, signal: activationSignal, timeout: 0 }),
      activationSignal,
    ).catch(error => {
      if (!activationRetiredForRecovery || sendSignal.aborted || !(error instanceof DOMException)
        || error.name !== "AbortError") throw error;
    });
    const acceptance = this.waitForSubmissionAcceptedWithRecovery(
      page, baseline, sendSignal, externalProgress, initialToolBatchRevision, completionTracker,
      recoverObservation ? async (...args) => {
        // Same-page recovery intentionally disconnects the old transport. Retire its pending
        // keypress first, so that disconnect cannot fail the turn while recovery is still running.
        // Only acceptance evidence from the rebound page can establish success; never press again.
        activationRetiredForRecovery = true;
        activationAbort.abort();
        await activation;
        return recoverObservation(...args);
      } : undefined,
    );
    try {
      const evidence = await withBrowserTurnAbort(Promise.race([
        acceptance,
        activation.then(() => acceptance),
      ]), abortSignal);
      await submissionLifecycle?.onSubmitted?.();
      return evidence;
    } finally {
      sendAbort.abort();
    }
  }

  private async waitForMultipartAcknowledgement(
    page: Page,
    initialResponseTurn: ChatGptAssistantTurnBinding,
    submissionBaseline: ChatGptSubmissionBaseline,
    stage: ChatGptWebMultipartStage,
    deadline: number | undefined,
    abortSignal?: AbortSignal,
    externalProgress?: ChatGptTurnProgressReader,
    completionTracker = new ChatGptCompletionTracker(),
    generation?: { active(): boolean; progress(): void; checkFailure?(): Promise<void>; checkMissingAnswer?(): void },
  ): Promise<ChatGptAssistantTurnBinding> {
    // A staged message may briefly create an assistant shell and then replace it while ChatGPT
    // ingests the attached context. The ordinary 60-second missing-response verdict would cut the
    // dedicated multipart acknowledgement budget back down after that transient shell appears.
    // Keep DOM absence bounded by the same per-stage budget that owns this protocol step.
    const domHealthTracker = new ChatGptTurnDomHealthTracker(
      CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS,
    );
    const responseDomCache: ChatGptResponseDomCache = {};
    let responseTurn = initialResponseTurn;
    for (;;) {
      if (await page.isClosed()) throw chatGptBrowserTabClosedError();
      if (abortSignal?.aborted) {
        const stop = chatGptStopButton(page);
        if (await stop.isVisible().catch(() => false)) await stop.press("Enter").catch(() => {});
        throw new DOMException("ChatGPT multipart stage aborted", "AbortError");
      }
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new Error("ChatGPT Bigger Context transaction timed out while awaiting a stage acknowledgement");
      }
      await throwIfChatGptSessionFailureAlert(page);
      await generation?.checkFailure?.();
      // ChatGPT can replace the assistant subtree with an error. Its owning turn
      // remains valid even though the answer-only locator no longer matches.
      await throwIfChatGptTerminalErrorAlert(page.locator(chatGptTurnContainerSelector(responseTurn.identity)));
      await throwIfChatGptDeliveryTimeoutAlert(page, page.locator(chatGptTurnContainerSelector(responseTurn.identity)));
      let snapshot = await this.responseDomSnapshot(responseTurn.locator, responseDomCache);
      if (!snapshot.responsePresent && await responseTurn.locator.count() !== 1) {
        const rebound = await this.reconcileAssistantTurnBinding(
          page,
          submissionBaseline,
          responseTurn,
          abortSignal,
        );
        if (rebound.identity !== responseTurn.identity) {
          responseTurn = rebound;
          responseDomCache.key = undefined;
          responseDomCache.snapshot = undefined;
          snapshot = await this.responseDomSnapshot(responseTurn.locator, responseDomCache);
        }
      }
      if (snapshot.stoppedThinkingVisible) throw chatGptStoppedThinkingError();
      const externalProgressSnapshot = externalProgress?.snapshot();
      if (externalProgress
        && externalProgressSnapshot
        && completionTracker.needsToolBatchObservation(externalProgressSnapshot.lastToolBatchRevision)) {
        completionTracker.observeToolBatch(
          externalProgressSnapshot.lastToolBatchRevision,
          snapshot.visibleText,
        );
        await externalProgress.acknowledgeToolBatch(externalProgressSnapshot.lastToolBatchRevision);
      }
      const externalProgressLive = chatGptExternalProgressSuppressesDomHealth(
        externalProgressSnapshot,
        Date.now(),
      );
      const externalToolCallsInFlight = chatGptExternalToolCallsAreInFlight(externalProgressSnapshot);
      if (!snapshot.responsePresent && externalProgressLive) {
        // Proven MCP activity outranks a momentarily unavailable staging DOM, exactly as it does
        // in the main turn loop.
        domHealthTracker.suspendForProgress();
        await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
        continue;
      }
      const running = await chatGptStopButton(page).isVisible().catch(() => false);
      const responseStreamActive = generation?.active() ?? false;
      if (running || responseStreamActive) generation?.progress();
      const domError = domHealthTracker.update({
        responsePresent: snapshot.responsePresent,
        running,
        currentText: snapshot.visibleText,
        completionActionVisible: snapshot.completionActionVisible,
        externalProgressLive,
        responseStreamActive,
        activityText: JSON.stringify(snapshot.traceBlocks),
      });
      if (domError) throw chatGptResponseIncompleteError(domError);
      if (completionTracker.update({
        responsePresent: snapshot.responsePresent,
        running,
        currentText: snapshot.visibleText,
        currentHtml: snapshot.fullHtml,
        completionActionVisible: snapshot.completionActionVisible,
        externalToolCallsInFlight,
      })) {
        const actual = snapshot.visibleText.trim();
        if (actual !== stage.acknowledgement) {
          throw new ChatGptWebAdapterError(
            "ChatGPT did not confirm a Bigger Context part. Retry the context transfer.",
            {
              status: 502,
              errorType: "server_error",
              // No final commit or live tool token has been sent at this point. A native
              // reconnect may restart staging; never accept a damaged acknowledgement.
              code: "multipart_acknowledgement_mismatch",
              retryable: true,
              cause: new Error(
                `Bigger Context acknowledgement mismatch (actualChars=${actual.length.toLocaleString("en-US")})`,
              ),
            },
          );
        }
        return responseTurn;
      }
      await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
    }
  }

  private async resetCompactionComposerForRetry(
    page: Page,
    baseline: ChatGptSubmissionBaseline,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    throwIfPromptAttachmentAborted(abortSignal);
    const before = await this.currentSubmissionEvidence(page, baseline, abortSignal);
    if (before) {
      throw new ChatGptPromptAttachmentIntegrityError(
        "ChatGPT changed while the compaction prompt was being prepared. Check the ChatGPT tab before retrying.",
        new Error(`Submission evidence appeared after prompt attachment failed: ${before}`),
      );
    }

    const composer = await this.activeComposer(page, 30_000, abortSignal);
    await this.clearComposerViaKeyboard(page, abortSignal);
    await this.focusComposer(page, abortSignal);
    await withBrowserTurnAbort(settleChatGptUi(), abortSignal);
    throwIfPromptAttachmentAborted(abortSignal);

    const after = await this.currentSubmissionEvidence(page, baseline, abortSignal);
    if (after) {
      throw new ChatGptPromptAttachmentIntegrityError(
        "ChatGPT changed while the compaction prompt was being reset. Check the ChatGPT tab before retrying.",
        new Error(`Submission evidence appeared while resetting the prompt: ${after}`),
      );
    }
    const observed = await this.attachedPromptText(page, abortSignal);
    if (observed.length > 0) {
      throw new ChatGptPromptAttachmentIntegrityError(
        `ChatGPT composer could not reset cleanly for compaction retry (actualChars=${observed.length})`,
      );
    }
  }

  private async attachPromptWithCompactionRetry(
    page: Page,
    prompt: string,
    localTools: boolean,
    compaction: boolean,
    baseline: ChatGptSubmissionBaseline,
    captureDiagnostic?: (checkpoint: string) => Promise<void>,
    abortSignal?: AbortSignal,
    catalogRefreshAvailable = false,
    connectorAttemptBudget?: ChatGptConnectorAttemptBudget,
    requireThink = false,
  ): Promise<void> {
    let retryAvailable = compaction;
    for (;;) {
      try {
        await this.attachPrompt(
          page,
          prompt,
          localTools,
          captureDiagnostic,
          abortSignal,
          catalogRefreshAvailable,
          connectorAttemptBudget,
          requireThink,
        );
        return;
      } catch (error) {
        if (!retryAvailable || !(error instanceof ChatGptPromptAttachmentIntegrityError)) throw error;
        retryAvailable = false;
        const evidence = await this.currentSubmissionEvidence(page, baseline, abortSignal);
        if (evidence) {
          throw new ChatGptPromptAttachmentIntegrityError(
            "ChatGPT changed while the compaction prompt was being prepared. Check the ChatGPT tab before retrying.",
            new Error(`Prompt attachment failed before submission evidence appeared: ${evidence}`, { cause: error }),
          );
        }
        await captureDiagnostic?.("prompt-attachment-integrity-retry");
        await this.resetCompactionComposerForRetry(page, baseline, abortSignal);
      }
    }
  }

  private async insertPromptText(
    page: Page,
    text: string,
    abortSignal?: AbortSignal,
    replace = false,
  ): Promise<void> {
    throwIfPromptAttachmentAborted(abortSignal);
    const composer = await this.activeComposer(page, 30_000, abortSignal);
    await this.focusComposer(page, abortSignal);
    // CDP Input.insertText is interpreted as live typing by ChatGPT's Lexical plugins. On a large
    // JSON transport it can turn literal Markdown backticks into rich code nodes, remove the
    // delimiters from textContent, and leave the next insertion outside the intended block. The
    // browser's plain-text editing command updates the same focused contenteditable atomically
    // without running those Markdown shortcuts. Exact readback below remains the authority.
    const inserted = await composer.evaluate(replace ? replacePlainTextInComposer : insertPlainTextIntoComposer, text, {
      timeout: 20_000,
      signal: abortSignal,
    });
    throwIfPromptAttachmentAborted(abortSignal);
    if (!inserted) {
      const insertError = await composer.evaluate(() => (document as unknown as { __lastInsertError?: string }).__lastInsertError ?? null, undefined, { timeout: 5_000, signal: abortSignal }).catch(() => null);
      throw new ChatGptPromptAttachmentIntegrityError(
        `ChatGPT composer rejected the plain-text editing command${insertError ? `: ${insertError}` : ""}`,
      );
    }
  }

  private async verifyConnectorExclusive(
    traceId = `verify_${randomUUID().replaceAll("-", "")}`,
  ): Promise<string> {
    const page = await this.ensurePage();
    const diagnostics = new ChatGptBrowserDiagnostics(
      traceId,
      this.config.browserDiagnosticsPath ?? join(getConfigDir(), "diagnostics", "browser-turns"),
      this.config.appName,
    );
    const captureDiagnostic = (checkpoint: string): Promise<void> => diagnostics.capture(page, checkpoint);
    let completed = false;
    try {
      await captureDiagnostic("connector-verification-started");
      await this.prepareChatSurface(page, captureDiagnostic);
      // The launcher refreshes its owned ChatGPT document before starting this helper. A second
      // reload here can discard the first catalog's exact mismatch evidence and report a generic
      // menu failure instead of identifying the connector the account actually exposes.
      await this.selectConnector(page, captureDiagnostic);
      // Verification proves selection but does not submit a turn. Leaving the selected plugin in
      // ChatGPT's persisted composer draft makes the next hard refresh restore half-hydrated plugin
      // state; clearing it through native editor deletion keeps repeated verification transactional.
      await this.clearChatGptComposerState(page);
      await captureDiagnostic("connector-verification-cleared");
      await captureDiagnostic("connector-verification-succeeded");
      completed = true;
      return this.config.appName;
    } catch (error) {
      await diagnostics.capture(page, "connector-verification-failed", error);
      throw error;
    } finally {
      diagnostics.finish(completed ? "completed" : "failed");
    }
  }

  private async inspectSessionExclusive(
    detectCapabilities: boolean,
    traceId = `inspect_${randomUUID().replaceAll("-", "")}`,
  ): Promise<{
    authenticated: true;
    newChat: true;
    url: string;
    solAvailable?: boolean;
    extraHighAvailable?: boolean;
    proAvailable?: boolean;
  }> {
    const page = await this.ensurePage();
    if (!detectCapabilities) {
      await this.prepareChatSurface(page);
      return { authenticated: true, newChat: true, url: page.url() };
    }
    const diagnostics = new ChatGptBrowserDiagnostics(
      traceId,
      this.config.browserDiagnosticsPath ?? join(getConfigDir(), "diagnostics", "browser-turns"),
      this.config.appName,
    );
    const captureDiagnostic = (checkpoint: string): Promise<void> => diagnostics.capture(page, checkpoint);
    let completed = false;
    let failureCaptured = false;
    const captureFailure = async (error: unknown): Promise<void> => {
      if (failureCaptured) return;
      failureCaptured = true;
      await diagnostics.capture(page, "capability-inspection-failed", error);
    };
    try {
      await captureDiagnostic("capability-inspection-started");
      await this.prepareChatSurface(page, captureDiagnostic);
      const url = page.url();
      const capabilities = await detectChatGptAccountCapabilities(page, {
        onFailureBeforeCleanup: captureFailure,
      });
      await captureDiagnostic("capability-inspection-succeeded");
      completed = true;
      return { authenticated: true, newChat: true, url, ...capabilities };
    } catch (error) {
      await captureFailure(error);
      throw error;
    } finally {
      diagnostics.finish(completed ? "completed" : "failed");
    }
  }

  private async smokeTestExclusive(abortSignal?: AbortSignal): Promise<{ effort: string; response: string }> {
    const page = await this.ensurePage();
    await this.prepareChatSurface(page, undefined, abortSignal);
    const control = await waitForChatGptEffortControl(page, { signal: abortSignal });
    let account = { solAvailable: false, extraHighAvailable: false, proAvailable: false };
    if (control) {
      try {
        // Smoke owns its model selection; capability inspection only reads the resulting range.
        const activation = await activateChatGptEffortMenu(page, control);
        abortSignal?.throwIfAborted();
        const selected = await selectChatGptModelFamily(activation, "5.6", () => activateChatGptEffortMenu(page, control));
        account = await readChatGptEffortCapabilities(selected, { signal: abortSignal });
      } finally {
        await page.keyboard.press("Escape").catch(() => {});
      }
    }
    // Core smoke runs before the optional MCP connector is configured, so it must remain a
    // browser-only transport check. Connector setup has its own explicit verification operation.
    const capabilities: ChatGptWebCapabilities = { ...account, localToolsEnabled: false };
    const modelId = account.solAvailable ? CHATGPT_WEB_MODEL_ID : CHATGPT_WEB_LUNA_MODEL_ID;
    const reasoning = account.solAvailable ? "high" : "low";
    const mode = resolveChatGptWebModelMode(modelId, reasoning, capabilities);
    const traceId = `smoke_${randomUUID().replaceAll("-", "")}`;
    const response = await this.runBrowserTurn({
      traceId,
      modelId,
      modelFamily: account.solAvailable ? "5.6" : undefined,
      reasoning,
      capabilities,
      prepare: async () => ({ text: CHATGPT_SMOKE_TEXT, images: [], release: () => {} }),
      abortSignal,
      onTextDelta: () => {},
    }, undefined, page);
    if (response.trim() !== CHATGPT_SMOKE_EXPECTED) {
      throw new Error(
        `ChatGPT smoke test returned an unexpected answer (${JSON.stringify(response.trim().slice(0, 200))})`,
      );
    }
    return { effort: mode.displayLabel, response: CHATGPT_SMOKE_EXPECTED };
  }

  private async attachFiles(page: Page, prompt: CompiledChatGptWebPrompt, abortSignal?: AbortSignal): Promise<void> {
    const files = chatGptPromptFilePayloads(prompt);
    if (files.length === 0) return;
    const composer = await this.activeComposer(page);
    const composerForm = composer.locator("xpath=ancestor::form[1]");
    const input = composerForm.locator('input[data-testid="upload-photos-input"], input[type="file"][multiple]:not([accept])');
    await input.waitFor({ state: "attached", timeout: 20_000 });
    const uploads = await observeChatGptAttachmentUploads(page, files.map(({ name, mimeType }) => ({ name, mimeType })));
    const previewWait = new AbortController();
    try {
      await withBrowserTurnAbort(input.setInputFiles(files), abortSignal);
      let visiblePreviews = 0;
      try {
        const previews = files.map(async file => {
          await chatGptAttachmentPreview(composerForm, file)
            .waitFor({ state: "visible", timeout: 60_000, signal: previewWait.signal });
          visiblePreviews++;
        });
        await withBrowserTurnAbort(Promise.all([uploads.wait(abortSignal), ...previews]), abortSignal);
      } catch (error) {
        uploads.throwIfFailed();
        if (abortSignal?.aborted || !(error instanceof Error) || error.name !== "TimeoutError") throw error;
        const alerts = (await page.locator('[role="alert"]').allInnerTexts().catch(() => []))
          .map(text => text.replace(/\s+/g, " ").trim())
          .filter(Boolean);
        throw new ChatGptWebAdapterError(
          `The launcher recognized ${visiblePreviews}/${files.length} attachment previews. `
          + `ChatGPT confirmed ${uploads.completedCount}/${files.length} uploads. `
          + "Check the attachments in the ChatGPT tab before retrying."
          + (alerts.length > 0 ? ` ChatGPT: ${alerts.join(" | ")}` : ""),
          { status: 502, errorType: "server_error", code: "chatgpt_attachment_unconfirmed", retryable: false },
        );
      }
      uploads.throwIfFailed();
      const send = composerForm.locator(CHATGPT_SEND_BUTTON_SELECTOR);
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        abortSignal?.throwIfAborted();
        if (await send.isEnabled().catch(() => false)) return;
        await new Promise(resolveSleep => setTimeout(resolveSleep, 100));
      }
      throw new Error("ChatGPT accepted the prompt attachments but did not make the message ready to send");
    } finally {
      previewWait.abort();
      await uploads.dispose();
    }
  }

  private async revealCompletedResponse(
    responseTurn: Locator,
    cache: ChatGptResponseDomCache,
  ): Promise<boolean> {
    // Re-observe the existing response, never reload the page or send again. Bringing
    // its footer into the viewport lets a virtualized answer mount next to it.
    const snapshot = await this.responseDomSnapshot(responseTurn, undefined, true);
    cache.key = undefined;
    cache.snapshot = undefined;
    return snapshot.completionActionVisible && !snapshot.stoppedThinkingVisible;
  }

  private async responseDomSnapshot(
    responseTurn: Locator,
    cache?: ChatGptResponseDomCache,
    revealEmptyAnswer = false,
  ): Promise<ChatGptResponseDomSnapshot> {
    const observed = await responseTurn.evaluate((element, options) => {
      const root = element as HTMLElement;
      type ObserverState = {
        id: number;
        revision: number;
        observer: MutationObserver;
        rendered: Map<HTMLElement, boolean>;
      };
      type ObserverRegistry = {
        documentId: string;
        nextId: number;
        nextNodeId: number;
        nodeIds: WeakMap<Node, number>;
        states: WeakMap<Element, ObserverState>;
      };
      const scope = globalThis as typeof globalThis & {
        __CODEX_WEB_GPT_RESPONSE_OBSERVERS__?: ObserverRegistry;
      };
      const registry = scope.__CODEX_WEB_GPT_RESPONSE_OBSERVERS__ ??= {
        documentId: `${performance.timeOrigin}:${Math.random().toString(36).slice(2)}`,
        nextId: 0,
        nextNodeId: 0,
        nodeIds: new WeakMap(),
        states: new WeakMap<Element, ObserverState>(),
      };
      let observerState = registry.states.get(root);
      if (!observerState) {
        observerState = {
          id: ++registry.nextId,
          revision: 0,
          observer: undefined as unknown as MutationObserver,
          rendered: new Map<HTMLElement, boolean>(),
        };
        const state = observerState;
        state.observer = new MutationObserver(() => {
          state.revision += 1;
        });
        state.observer.observe(root, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: options.attributeFilter,
        });
        registry.states.set(root, state);
      }
      // Browser turn WebContents are intentionally allowed to run while their Electron view is
      // hidden or has no measured width. Layout geometry is therefore not response visibility:
      // completed Markdown can have width=0 while remaining connected, rendered and readable.
      const isRendered = (candidate: HTMLElement): boolean => {
        if (!candidate.isConnected) return false;
        for (let node: HTMLElement | null = candidate; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (node.hidden || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
        }
        return true;
      };
      // CSS animations and stylesheet changes can reveal an answer or its completion controls
      // without mutating this subtree. Recheck the rendering dependencies of the cached scan;
      // unchanged text/HTML still avoids the expensive serialization below.
      for (const [candidate, rendered] of observerState.rendered) {
        if (isRendered(candidate) !== rendered) {
          observerState.revision += 1;
          break;
        }
      }
      const observerKey = `${registry.documentId}:${observerState.id}:${observerState.revision}`;
      if (options.knownKey === observerKey) return { key: observerKey };
      observerState.rendered.clear();
      const renderedInDom = (candidate: HTMLElement): boolean => {
        const rendered = isRendered(candidate);
        observerState.rendered.set(candidate, rendered);
        return rendered;
      };

      // ChatGPT's DIL renderer has no .markdown class (#538). Read its response root within the
      // assistant-owned PUIK container; the CSS module hash is build-specific. Both renderers
      // feed the same content serializer and completion checks below, without reading UI text.
      const answerRootSelector = '.markdown, [data-message-author-role="assistant"] .puik-root.not-markdown > [class*="_DilResponseRoot"], [data-markdown-text-style="assistant-message"]';
      // In the Activity renderer, the agent-start marker owns the progress block
      // before an assistant search unit exists. Final answers have their own unit.
      const activityContainers = [...root.querySelectorAll<HTMLElement>("[data-chatgpt-agent-turn-start]")]
        .map(marker => marker.parentElement!);
      // ChatGPT uses the same content renderer for intermediate commentary and for the final
      // answer. Older responses nested commentary in the streaming-status container. Pro can also
      // render a completed commentary Markdown root immediately before that live status container.
      // Final-answer Markdown follows the live status instead, so DOM order remains the semantic
      // boundary without relying on localized labels such as "Pro thinking".
      const allMarkdownRoots = [...root.querySelectorAll<HTMLElement>(answerRootSelector)]
        .filter(candidate => {
          if (!root.hasAttribute("data-turn-key") && !candidate.hasAttribute("data-markdown-text-style")) return true;
          const unit = candidate.closest("[data-content-search-unit-key]");
          if (!unit) return activityContainers.some(container => container.contains(candidate));
          // Grouped turns can place a role marker beside the Markdown wrapper rather
          // than on its ancestor. The alternate renderer uses the legacy author-role
          // attribute on that direct marker. Never borrow roles from nested units.
          const roles = Array.from(unit.children)
            .filter(child => !child.hasAttribute("data-content-search-unit-key"))
            .flatMap(child => [child.getAttribute("data-conversation-role"), child.getAttribute("data-message-author-role")])
            .filter(role => role !== null);
          return roles.length > 0 && roles.every(role => role === "assistant");
        })
        .filter(candidate => !candidate.parentElement?.closest(answerRootSelector))
        .filter(renderedInDom);
      const streamingStatusContainers = [...root.querySelectorAll<HTMLElement>("[data-streaming-response-status]")]
        .filter(renderedInDom);
      // Captured Activity uses the same Markdown component for public action summaries
      // and assistant commentary, including summaries outside activity-header rows.
      // Its explicit tone distinguishes these within the agent's progress section;
      // a final-answer search unit remains an answer regardless of its text tone.
      const activitySummaryRoots = new Set(allMarkdownRoots.filter(candidate => (
        candidate.getAttribute("data-markdown-text-tone") === "tertiary"
        && !candidate.closest("[data-content-search-unit-key]")
        && activityContainers.some(container => container.contains(candidate))
      )));
      // CHATGPT_COMMENTARY_CLASSIFIER_BEGIN
      // Self-contained so the test suite can execute this exact source against a synthetic DOM;
      // it must not close over anything from the surrounding evaluate scope.
      const selectChatGptAnswerRoots = (
        markdownRoots: HTMLElement[],
        statusContainers: HTMLElement[],
        activityContainers: HTMLElement[] = [],
      ): { commentaryRoots: HTMLElement[]; answerRoots: HTMLElement[] } => {
        const firstStatusContainer = statusContainers[0];
        const commentary = markdownRoots.filter(candidate => (
          (!candidate.closest("[data-content-search-unit-key]")
            && activityContainers.some(container => container.contains(candidate)))
          || candidate.closest("[data-streaming-response-status]") !== null
          // Chain-of-thought components carry reasoning, never the final answer, so containment is
          // a position-independent commentary signal. Position alone cannot separate "commentary
          // between two status containers" from "answer between two tool calls".
          || candidate.closest('[data-testid^="cot-v5"]') !== null
          // Only Markdown that precedes the FIRST status container is prior commentary. Keying
          // this on "some status follows me" silently reclassified answer text as commentary as
          // soon as a second tool call opened another status container below it, which both zeroed
          // the visible text and dropped every answer chunk emitted between tool calls.
          || (firstStatusContainer !== undefined && Boolean(
            // 4 is Node.DOCUMENT_POSITION_FOLLOWING, inlined to keep this function standalone.
            candidate.compareDocumentPosition(firstStatusContainer) & 4,
          ))
        ));
        return {
          commentaryRoots: commentary,
          answerRoots: markdownRoots.filter(candidate => !commentary.includes(candidate)),
        };
      };
      // CHATGPT_COMMENTARY_CLASSIFIER_END
      const classified = selectChatGptAnswerRoots(
        allMarkdownRoots.filter(candidate => !activitySummaryRoots.has(candidate)),
        streamingStatusContainers,
        activityContainers,
      );
      const commentaryRoots = classified.commentaryRoots;
      const renderedRoots = classified.answerRoots;
      // CHATGPT_MARKDOWN_CONTENT_BEGIN
      const chatGptMarkdownContent = (
        markdownRoot: HTMLElement,
        onClone?: (original: HTMLElement, clone: HTMLElement) => void,
      ): HTMLElement => {
        const content = markdownRoot.cloneNode(true) as HTMLElement;
        onClone?.(markdownRoot, content);
        // A formula's visual and accessibility layers hydrate independently. Compare
        // its TeX source, just as Markdown conversion does, so cosmetic changes cannot
        // look like an edit to text already delivered to Codex.
        for (const math of Array.from(content.querySelectorAll<HTMLElement>(".katex"))) {
          if (math.closest("pre, code")) continue;
          const sources = math.querySelectorAll('annotation[encoding="application/x-tex"]');
          if (sources.length !== 1) continue;
          const source = content.ownerDocument.createElement("annotation");
          source.setAttribute("encoding", "application/x-tex");
          source.textContent = sources[0]!.textContent;
          math.textContent = "";
          math.appendChild(source);
        }
        // Writing cards expose a copy-content boundary separate from their title,
        // format picker and other changing controls. Keep only that owned content.
        const writingCard = '[data-markdown-copy="rich-block"]';
        const cards = [...(content.matches(writingCard) ? [content] : []),
          ...Array.from(content.querySelectorAll<HTMLElement>(writingCard))];
        for (const card of cards.reverse()) {
          const bodies = Array.from(card.querySelectorAll('[data-markdown-copy-content="true"]'))
            .filter(body => body.closest(writingCard) === card);
          if (bodies.length !== 1) continue;
          const children = Array.from(bodies[0]!.childNodes);
          card.textContent = "";
          for (const child of children) card.appendChild(child);
        }
        // #769 captured a resource preview changing its title to filename/type after
        // surrounding prose was already delivered. This is a presentation control,
        // not answer text. Preserve cards that expose an actual link destination.
        const referenceSelector = '[data-chatgpt-copy-reference][data-markdown-copy="contents"]';
        for (const card of [content, ...Array.from(content.querySelectorAll(referenceSelector))]
          .filter(node => node.matches(referenceSelector) && !node.closest("pre, code"))) {
          if (card.querySelector('[class~="group/resource-row"]') && !card.querySelector("a[href]")) {
            // Keep the reference boundary even when its current view has no answer
            // content: a download link may replace this preview on a later frame.
            card.textContent = "";
          }
        }
        // These are embedded renderers, not Markdown answer text. Their loading labels, controls
        // and plot axes change independently of generation (including after a later paragraph).
        // Keep their UI out of both the emitted HTML and the text consistency fingerprint.
        // Also remove the media already excluded by chatGptHtmlToMarkdown, so their
        // accessibility labels cannot become consistency fingerprints for untransmitted text.
        // Ordinary code blocks, surrounding prose and the original observed DOM remain intact.
        for (const widget of Array.from(content.querySelectorAll(
          ".chart-widget-container, [data-code-block-preview-pane], script, style, svg, img, picture, source",
        ))) widget.remove();
        // #974: Mermaid previews mount as top-level `[data-chatgpt-mermaid-preview]` DIVs without
        // source ranges and can remount after later prose has already streamed. Remove preview-only
        // shells so remounts do not create empty unanchored DIV blocks, while keeping any code view.
        for (const preview of Array.from(content.querySelectorAll("[data-chatgpt-mermaid-preview]"))) {
          if (preview.closest("pre, code")) continue;
          if (!preview.querySelector('pre, code, [data-markdown-copy="code-block"], .cm-content[data-language]')) {
            preview.remove();
          } else {
            for (const chrome of Array.from(preview.querySelectorAll('[data-block-actions="true"][data-markdown-copy="exclude"]'))) {
              if (!chrome.closest("pre, code")) chrome.remove();
            }
          }
        }
        for (const button of Array.from(content.querySelectorAll("button"))) {
          // Follow-up labels also live in hidden sizing siblings; removing only buttons leaks them.
          if (button.classList.contains("group/suggested-followup")) {
            for (const sibling of Array.from(button.parentElement?.parentElement?.children ?? [])) {
              if (sibling.matches('[aria-hidden="true"].pointer-events-none')) sibling.remove();
            }
          }
          // Observed file-reference controls have a label but no authoritative download URL.
          // Keep only their text; never carry button attributes or infer a link from the name.
          if (button.matches(".behavior-btn.entity-underline")
            && !button.closest('[hidden], [aria-hidden="true"]')) {
            for (const hidden of Array.from(button.querySelectorAll('[hidden], [aria-hidden="true"], .sr-only, [role="tooltip"]'))) {
              hidden.remove();
            }
            button.replaceWith(content.ownerDocument.createTextNode(button.textContent ?? ""));
          } else {
            button.remove();
          }
        }
        // The new renderer wraps code in DIVs, including a localized toolbar that can
        // disappear on completion. Project only the code into PRE before fingerprinting
        // and Markdown conversion; otherwise the toolbar changes the committed text and
        // Turndown collapses code newlines as if they were ordinary inline whitespace.
        const codeBlockSelector = 'pre, [data-markdown-copy="code-block"]';
        for (const block of Array.from(content.querySelectorAll(codeBlockSelector))) {
          if (block.parentElement?.closest(codeBlockSelector)) continue;
          const codes = block.querySelectorAll("code");
          let code: Node;
          if (codes.length === 1) {
            code = codes[0]!.cloneNode(true);
          } else {
            // Captured 2026-10-11 (#815): interactive code blocks use CodeMirror
            // DIV lines instead of CODE/PRE. Read their language and logical lines,
            // never the localized toolbar or layout-derived wrapped lines.
            const editors = block.querySelectorAll('.cm-content[data-language]');
            if (codes.length !== 0 || editors.length === 0) continue;
            const editor = editors[0]!;
            const lines = Array.from(editor.children);
            if (editors.length !== 1 || lines.some(line => !line.matches(".cm-line"))) {
              const error = new Error("ChatGPT code block does not expose one complete set of code lines");
              error.name = "ChatGptCodeBlockError";
              throw error;
            }
            const source = content.ownerDocument.createElement("code");
            source.className = `language-${editor.getAttribute("data-language")}`;
            source.textContent = lines.map(line => line.textContent ?? "").join("\n");
            code = source;
          }
          const pre = block.tagName === "PRE" ? block : content.ownerDocument.createElement("pre");
          block.textContent = "";
          pre.appendChild(code);
          if (pre !== block) block.appendChild(pre);
        }
        return content;
      };
      // ChatGPT may merge adjacent `.markdown` roots or virtualize an earlier prefix while a streamed
      // answer is finalized. Root boundaries and visible indices therefore are not identity:
      // flatten semantic blocks and preserve ChatGPT's source ranges across that reparenting.
      const flattenedMarkdownSegments: Array<{
        nodeKey: string;
        tag: string;
        html: string;
        text: string;
        pendingLinks: boolean;
        mutableReference: boolean;
        linkTargets: string[];
        group?: string;
        sourceStart?: number;
        sourceEnd?: number;
      }> = [];
      const blockMarkdownTags = new Set([
        "address", "article", "aside", "blockquote", "div", "dl", "fieldset", "figcaption",
        "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr",
        "li", "main", "nav", "ol", "p", "pre", "section", "table", "ul",
      ]);
      const markdownText = (element: HTMLElement): string => {
        // Detached content has no layout-derived innerText. Preserve textual line boundaries
        // explicitly: plain textContent would conflate "A<br>B" with "AB" in the guard.
        const parts: string[] = [];
        const blockBoundary = () => {
          if (parts.length > 0 && !parts.at(-1)!.endsWith("\n")) parts.push("\n");
        };
        const visit = (node: Node) => {
          if (node.nodeType === Node.TEXT_NODE) parts.push(node.textContent ?? "");
          if (!(node instanceof HTMLElement)) return;
          const tag = node.tagName.toLowerCase();
          const block = blockMarkdownTags.has(tag);
          if (block) blockBoundary();
          if (tag === "br") parts.push("\n");
          node.childNodes.forEach(visit);
          if (block) blockBoundary();
        };
        visit(element);
        return parts.join("").trim();
      };
      // CHATGPT_MARKDOWN_CONTENT_END
      // A DOM position is not a block identity: a file preview leaving the answer
      // must not give the following paragraph the preview's already committed key.
      const nodeKey = (node: Node): string => {
        let id = registry.nodeIds.get(node);
        if (id === undefined) {
          id = registry.nextNodeId++;
          registry.nodeIds.set(node, id);
        }
        return `dom:${registry.documentId}:${id}`;
      };
      const rememberClone = (original: HTMLElement, clone: HTMLElement): void => {
        const source = document.createTreeWalker(original, NodeFilter.SHOW_ALL);
        const copied = document.createTreeWalker(clone, NodeFilter.SHOW_ALL);
        do {
          nodeKey(source.currentNode);
          registry.nodeIds.set(copied.currentNode, registry.nodeIds.get(source.currentNode)!);
        } while (source.nextNode() && copied.nextNode());
      };
      let listGroupIndex = 0;
      const sourceRange = (candidate: Element): { sourceStart: number; sourceEnd: number } | undefined => {
        const startAttribute = candidate.getAttribute("data-start");
        const endAttribute = candidate.getAttribute("data-end");
        if (startAttribute === null || endAttribute === null) return undefined;
        if (!startAttribute.trim() || !endAttribute.trim()) return undefined;
        const sourceStart = Number(startAttribute);
        const sourceEnd = Number(endAttribute);
        return Number.isFinite(sourceStart) && Number.isFinite(sourceEnd) && sourceEnd >= sourceStart
          ? { sourceStart, sourceEnd }
          : undefined;
      };
      const linkState = (element: HTMLElement): { pendingLinks: boolean; linkTargets: string[]; mutableReference: boolean } => {
        // ChatGPT may paint a link label before supplying its destination. An append-only
        // response cannot add that destination back after committing the label as plain text.
        const anchors = [element, ...element.querySelectorAll<HTMLElement>("a")]
          .filter(candidate => candidate.tagName === "A" && Boolean(candidate.textContent?.trim()));
        return {
          mutableReference: [element, ...element.querySelectorAll('[data-chatgpt-copy-reference][data-markdown-copy="contents"]')]
            .some(node => node.matches('[data-chatgpt-copy-reference][data-markdown-copy="contents"]') && !node.closest("pre, code")),
          pendingLinks: anchors.some(candidate => !candidate.getAttribute("href")?.trim()),
          linkTargets: anchors.flatMap(candidate => {
            const href = candidate.getAttribute("href");
            return href?.trim() ? [href] : [];
          }),
        };
      };
      const appendBlockSegment = (child: HTMLElement) => {
        const tag = child.tagName.toLowerCase();
        const childRange = sourceRange(child);
        const listItems = tag === "ol" || tag === "ul"
          ? [...child.children].filter(candidate => candidate.tagName === "LI") as HTMLElement[]
          : [];
        if (listItems.length === 0) {
          flattenedMarkdownSegments.push({
            nodeKey: nodeKey(child),
            tag,
            html: child.outerHTML,
            text: markdownText(child),
            ...linkState(child),
            ...childRange,
          });
          return;
        }

        const group = childRange
          ? `list:${childRange.sourceStart}:${tag}`
          : `list:${listGroupIndex++}:${tag}`;
        const orderedStart = tag === "ol" ? Number(child.getAttribute("start") ?? "1") : undefined;
        listItems.forEach((item, itemIndex) => {
          const shell = child.cloneNode(false) as HTMLElement;
          shell.removeAttribute("data-is-last-node");
          if (orderedStart !== undefined && Number.isFinite(orderedStart)) {
            shell.setAttribute("start", String(orderedStart + itemIndex));
          }
          shell.append(item.cloneNode(true));
          flattenedMarkdownSegments.push({
            nodeKey: nodeKey(item),
            tag: `${tag}:item`,
            html: shell.outerHTML,
            text: markdownText(item),
            ...linkState(item),
            group,
            ...sourceRange(item),
          });
        });
      };
      let answerContentRoots: HTMLElement[];
      try {
        answerContentRoots = renderedRoots.map(root => chatGptMarkdownContent(root, rememberClone));
      } catch (error) {
        // Carry extraction failures as data: Playwright does not preserve custom
        // page Error names, and a failed DOM probe normally means "not observed".
        if (error instanceof Error && error.name === "ChatGptCodeBlockError") {
          return { key: observerKey, extractionError: error.message };
        }
        throw error;
      }
      answerContentRoots.forEach((markdownRoot) => {
        const children = [...markdownRoot.children] as HTMLElement[];
        const hasBlockChildren = children.some(child => blockMarkdownTags.has(child.tagName.toLowerCase()));
        if (!hasBlockChildren) {
          if (markdownRoot.innerHTML.trim() || linkState(markdownRoot).mutableReference) flattenedMarkdownSegments.push({
            nodeKey: nodeKey(markdownRoot),
            tag: "root",
            html: markdownRoot.innerHTML,
            text: markdownText(markdownRoot),
            ...linkState(markdownRoot),
            ...sourceRange(markdownRoot),
          });
          return;
        }

        let inlineRun: Node[] = [];
        const flushInlineRun = () => {
          if (inlineRun.length === 0) return;
          const nodes = inlineRun;
          inlineRun = [];
          const shell = document.createElement("span");
          nodes.forEach(node => shell.append(node.cloneNode(true)));
          const text = markdownText(shell);
          if (text || linkState(shell).mutableReference) {
            const rangedElements = nodes.flatMap(node => node instanceof Element
              ? [node, ...node.querySelectorAll<HTMLElement>("[data-start][data-end]")]
              : []);
            const ranges = rangedElements
              .map(sourceRange)
              .filter((range): range is { sourceStart: number; sourceEnd: number } => range !== undefined);
            flattenedMarkdownSegments.push({
              nodeKey: nodeKey(nodes[0]!),
              tag: "inline",
              html: shell.outerHTML,
              text,
              ...linkState(shell),
              ...(ranges.length > 0 ? {
                sourceStart: Math.min(...ranges.map(range => range.sourceStart)),
                sourceEnd: Math.max(...ranges.map(range => range.sourceEnd)),
              } : {}),
            });
          }
        };

        markdownRoot.childNodes.forEach((node) => {
          if (node instanceof HTMLElement && blockMarkdownTags.has(node.tagName.toLowerCase())) {
            flushInlineRun();
            appendBlockSegment(node);
            return;
          }
          inlineRun.push(node);
        });
        flushInlineRun();
      });
      const markdownSegments = flattenedMarkdownSegments.map((segment, index, segments) => ({
        // Source offsets may arrive after this exact node has already streamed. Keep its
        // DOM identity as well; the buffer independently uses ranges across later remounts.
        key: `${segment.nodeKey}:${segment.tag}`,
        tag: segment.tag,
        html: segment.html,
        text: segment.text,
        ...(segment.group ? { group: segment.group } : {}),
        ...(segment.sourceStart !== undefined ? { sourceStart: segment.sourceStart } : {}),
        ...(segment.sourceEnd !== undefined ? { sourceEnd: segment.sourceEnd } : {}),
        streamable: index < segments.length - 1 && !segment.pendingLinks,
        ...(segment.mutableReference ? { mutableReference: true } : {}),
        linkTargets: segment.linkTargets,
      }));
      const rendered = renderedRoots.at(-1);
      const completionAction = rendered
        ? [...root.querySelectorAll<HTMLElement>(options.completionActionSelector)]
          .filter(renderedInDom)
          .find(candidate => !rendered.contains(candidate)
            && Boolean(rendered.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING))
        : undefined;
      const completionActionSet = new Set(completionAction ? [completionAction] : []);
      const candidates = new Map<HTMLElement, ChatGptVisibleTraceBlock["kind"]>();
      renderedRoots.forEach(candidate => candidates.set(candidate, "answer"));
      commentaryRoots.forEach(candidate => candidates.set(candidate, "commentary"));
      activitySummaryRoots.forEach(candidate => candidates.set(candidate, "status"));
      const overlapsRenderedAnswer = (candidate: HTMLElement): boolean => renderedRoots.some(rendered => (
        candidate.contains(rendered) || rendered.contains(candidate)
      ));
      const overlapsCommentary = (candidate: HTMLElement): boolean => commentaryRoots.some(commentary => (
        candidate.contains(commentary) || commentary.contains(candidate)
      ));
      const overlapsActivitySummary = (candidate: HTMLElement): boolean => [...activitySummaryRoots].some(summary => (
        candidate.contains(summary) || summary.contains(candidate)
      ));
      const statusSemantic = (candidate: HTMLElement): HTMLElement => {
        // Current cot-v5 action rows expose the semantic text on their item anchor while the
        // discoverable data-testid lives on a textless icon below it. Promote that descendant to
        // the owned row; otherwise every non-button action is silently filtered as empty text.
        return candidate.closest<HTMLElement>("button")
          ?? candidate.closest<HTMLElement>("[data-item-anchor]")
          ?? candidate;
      };
      const traceText = (candidate: HTMLElement): string => {
        const ariaLabel = candidate.getAttribute("aria-label")?.trim();
        if (ariaLabel) return ariaLabel;
        // Animated ChatGPT action counters visually split a phrase around the changing number, so
        // `innerText` can become `Searching websites\n3`. The button's screen-reader label already
        // carries the stable semantic phrase (`Searching 3 websites`) without enclosing unrelated
        // commentary from the surrounding streaming-status container.
        const screenReaderText = [...candidate.querySelectorAll<HTMLElement>(".sr-only")]
          .map(element => element.textContent?.replace(/\s+/g, " ").trim() ?? "")
          .find(Boolean);
        return screenReaderText || candidate.innerText.trim();
      };
      const traceKey = (candidate: HTMLElement, kind: ChatGptVisibleTraceBlock["kind"]): string | undefined => {
        const statusContainer = candidate.closest<HTMLElement>("[data-streaming-response-status]");
        const itemAnchor = candidate.closest<HTMLElement>("[data-item-anchor]");
        if (!statusContainer || !itemAnchor) return undefined;
        const anchorIndex = [...statusContainer.querySelectorAll<HTMLElement>("[data-item-anchor]")]
          .indexOf(itemAnchor);
        return anchorIndex >= 0 ? `${kind}:anchor:${anchorIndex}` : undefined;
      };
      const hasFollowingRenderedSibling = (candidate: HTMLElement): boolean => {
        const itemAnchor = candidate.closest<HTMLElement>("[data-item-anchor]");
        for (
          let sibling = itemAnchor?.nextElementSibling;
          sibling;
          sibling = sibling.nextElementSibling
        ) {
          if (sibling instanceof HTMLElement && renderedInDom(sibling) && sibling.innerText.trim()) {
            return true;
          }
        }
        return false;
      };
      root.querySelectorAll<HTMLElement>(
        'button, [role="status"], [aria-busy="true"], [data-testid*="cot"], [data-testid*="reason"], [data-testid*="thought"]',
      ).forEach(candidate => {
        if (completionActionSet.has(candidate)) return;
        if (overlapsRenderedAnswer(candidate) || overlapsCommentary(candidate)) return;
        const semantic = statusSemantic(candidate);
        // A renderer may wrap the final Markdown in a reason/status container. That wrapper and
        // its descendants still belong exclusively to the final-answer stream; assigning either
        // side to the trace stream duplicates or truncates the answer under Codex's `Working` UI.
        if (!overlapsRenderedAnswer(semantic)
          && !overlapsCommentary(semantic)
          && !overlapsActivitySummary(semantic)
          && !candidates.has(semantic)) {
          candidates.set(semantic, "status");
        }
      });
      root.querySelectorAll<HTMLElement>("[data-streaming-response-status]").forEach(container => {
        if (!overlapsRenderedAnswer(container)
          && !overlapsCommentary(container)
          && ![...candidates.keys()].some(candidate => container.contains(candidate))) {
          candidates.set(container, "status");
        }
      });
      const traceByKey = new Map<string, ChatGptVisibleTraceBlock>();
      [...candidates]
        .filter(([candidate]) => renderedInDom(candidate))
        .sort(([left], [right]) => left === right
          ? 0
          : left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
        .map(([candidate, kind]) => ({
          kind,
          text: traceText(candidate),
          key: traceKey(candidate, kind),
          ...(kind === "commentary" ? { complete: hasFollowingRenderedSibling(candidate) } : {}),
          // Footer controls such as the model picker and overflow menu are siblings of the final
          // Markdown inside the assistant turn. They are UI, not model trace. Real action buttons
          // are scoped by ChatGPT's streaming-status container.
          uiControl: candidate.matches("button")
            && candidate.closest("[data-streaming-response-status]") === null,
        }))
        .filter(block => block.text.length > 0)
        .forEach((block, index) => {
          const key = block.key ?? `${block.kind}:fallback:${index}`;
          const previous = traceByKey.get(key);
          if (!previous || block.text.length > previous.text.length) traceByKey.set(key, block);
        });
      const traceBlocks = [...traceByKey.values()].map((block, index, blocks) => ({
        ...block,
        ...(block.kind === "commentary" ? {
          complete: block.complete === true || index < blocks.length - 1,
        } : {}),
      }));
      const stoppedThinkingVisible = (() => {
        // Only ChatGPT UI in the bound response may terminate the turn. A model quoting this
        // phrase in its answer or reasoning is ordinary content, not a stopped-thinking status.
        // Match the site's observed labels regardless of the account/document language.
        const labels = new Set<string>(options.stoppedThinkingLabels);
        const isStoppedLabel = (value: string | null): boolean => labels.has(value?.replace(/\s+/g, " ").trim() ?? "");
        const isStatus = (candidate: HTMLElement): boolean => {
          if (overlapsRenderedAnswer(candidate) || overlapsCommentary(candidate)
            || candidate.closest("pre, code, blockquote")) return false;
          for (let element: HTMLElement | null = candidate; element; element = element.parentElement) {
            if (!renderedInDom(element)) return false;
          }
          return true;
        };
        const ariaMatch = Array.from(root.querySelectorAll<HTMLElement>("[aria-label]"))
          .some(candidate => isStoppedLabel(candidate.getAttribute("aria-label")) && isStatus(candidate));
        if (ariaMatch) return true;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!isStoppedLabel(node.textContent)) continue;
          const parent = node.parentElement;
          if (parent && isStatus(parent)) return true;
        }
        return false;
      })();
      const visibleText = answerContentRoots.map(markdownText).filter(Boolean).join("\n\n");
      if (options.revealEmptyAnswer && !visibleText && !stoppedThinkingVisible) {
        completionAction?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      }
      return {
        key: observerKey,
        snapshot: {
          responsePresent: true,
          // Completion and tool-progress checks must observe the same answer as delivery.
          // Chart animation, preview loading and copy controls are not new model output.
          visibleText,
          fullHtml: answerContentRoots.map(candidate => candidate.innerHTML).join(""),
          markdownSegments,
          completionActionVisible: completionAction !== undefined,
          stoppedThinkingVisible,
          traceBlocks,
        },
      };
    }, {
      completionActionSelector: CHATGPT_COMPLETION_ACTION_SELECTOR,
      stoppedThinkingLabels: [...CHATGPT_STOPPED_THINKING_LABELS],
      revealEmptyAnswer,
      knownKey: revealEmptyAnswer ? undefined : cache?.key,
      attributeFilter: [...CHATGPT_DOM_REVISION_ATTRIBUTES],
    }, { timeout: 2_000 }).catch(() => undefined);
    if (observed?.extractionError) throw new Error(observed.extractionError);
    if (!observed) {
      // Playwright Locators expose page() as a method; the CamoFox shim's
      // Locator carries the page object as a property. Handle both instead of
      // throwing a spurious "page is not a function" after a 500.
      const pageHandle = (responseTurn as unknown as { page?: unknown }).page;
      const pageValue = typeof pageHandle === "function" ? await pageHandle() : pageHandle;
      const closed = pageValue && typeof (pageValue as { isClosed?: unknown }).isClosed === "function"
        ? await (pageValue as { isClosed: () => Promise<boolean> | boolean }).isClosed()
        : false;
      if (closed) {
        throw chatGptBrowserTabClosedError();
      }
      // A transient CamoFox evaluate 500 after navigation must not turn a completed
      // answer into a cancelled/aborted turn. Fall back to the turn's plain text when
      // the structured DOM probe is unavailable; the answer content is still read.
      let fallbackText = "";
      if (pageHandle && typeof (pageHandle as { evaluate?: unknown }).evaluate === "function") {
        // Locator.evaluate 500s on the CamoFox shim; page.evaluate works.
        // shortcut: reads only the last answer root as plain text, so a partial
        // stream can be captured if the structured probe 500s; upgrade to the
        // full DOM snapshot once the shim supports it.
        fallbackText = await (pageHandle as {
          evaluate: (fn: (selector: string) => string, arg: string) => Promise<string>;
        }).evaluate(
          (selector: string) => {
            const roots = Array.from(document.querySelectorAll(selector)) as HTMLElement[];
            return (roots[roots.length - 1]?.innerText ?? "").trim();
          },
          '.markdown, [data-markdown-text-style="assistant-message"], [data-message-author-role="assistant"] .puik-root.not-markdown > [class*="_DilResponseRoot"]',
        ).catch(() => "");
      }
      if (!fallbackText) {
        // Never treat the surrounding page/prompt as the answer: keep waiting for
        // the assistant turn to render instead of completing with the prompt.
        return absentResponseDomSnapshot();
      }
      return {
          responsePresent: true,
          visibleText: fallbackText,
          fullHtml: "",
          markdownSegments: [{
            key: "fallback",
            html: fallbackText.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
            text: fallbackText,
            streamable: false,
          }],
          completionActionVisible: true,
          stoppedThinkingVisible: false,
          traceBlocks: [],
        };
    }
    const snapshot = observed.snapshot ?? cache?.snapshot ?? absentResponseDomSnapshot();
    if (observed.snapshot && cache) {
      cache.key = observed.key;
      cache.snapshot = observed.snapshot;
      cache.fullScans = (cache.fullScans ?? 0) + 1;
    } else if (!observed.snapshot && cache?.snapshot) {
      cache.cacheHits = (cache.cacheHits ?? 0) + 1;
    }
    snapshot.traceBlocks = snapshot.traceBlocks
      .map(stripChatGptTraceControlSuffix)
      .filter(block => block.text.length > 0 && !isChatGptTraceControl(block));
    return snapshot;
  }

  private async stalledTurnDiagnostic(page: Page, responseTurn: Locator): Promise<string> {
    const responseState = await responseTurn.count()
      ? await responseTurn.evaluate(element => {
        const root = element as HTMLElement;
        const descriptors = [...root.querySelectorAll<HTMLElement>("[role], [data-testid], button, [aria-label]")]
          .filter(candidate => {
            const style = getComputedStyle(candidate);
            return style.visibility !== "hidden" && style.display !== "none";
          })
          .slice(-80)
          .map(candidate => ({
            tag: candidate.tagName.toLowerCase(),
            role: candidate.getAttribute("role"),
            testId: candidate.getAttribute("data-testid"),
            ariaLabelChars: candidate.getAttribute("aria-label")?.length ?? 0,
            titleChars: candidate.getAttribute("title")?.length ?? 0,
            textChars: (candidate.innerText ?? candidate.textContent ?? "").trim().length,
          }));
        return {
          textChars: (root.innerText ?? root.textContent ?? "").trim().length,
          htmlChars: root.innerHTML.length,
          descriptors,
        };
      })
      : { text: "", descriptors: [] };
    const overlays = await page.locator('[role="dialog"], [role="alert"], [role="status"]').evaluateAll(elements => (
      elements
        .filter(element => {
          const candidate = element as HTMLElement;
          const style = getComputedStyle(candidate);
          return style.visibility !== "hidden" && style.display !== "none";
        })
        .slice(-30)
        .map(element => {
          const candidate = element as HTMLElement;
          return {
            role: candidate.getAttribute("role"),
            testId: candidate.getAttribute("data-testid"),
            ariaLabelChars: candidate.getAttribute("aria-label")?.length ?? 0,
            textChars: (candidate.innerText ?? candidate.textContent ?? "").trim().length,
          };
        })
    )).catch(() => [] as Array<Record<string, string | null>>);
    return redactChatGptUiDiagnostic(JSON.stringify({ response: responseState, overlays }));
  }

  private async runExclusive(turn: BrowserTurn): Promise<string> {
    if (turn.abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    if (this.config.browserHost !== "launcher") return this.runBrowserTurn(turn);

    const lease = await notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
      phase: "start",
      traceId: turn.traceId,
      helperPid: process.pid,
      ...(turn.conversationKey ? { conversationKey: turn.conversationKey } : {}),
      ...((turn.conversationKey
        && (turn.nativeConnector || turn.capabilities.localToolsEnabled || turn.requireRetainedConversation))
        ? { connectorIdentity: this.config.appName }
        : {}),
      ...(turn.requireRetainedConversation ? { requireRetainedConversation: true } : {}),
    }, undefined, turn.abortSignal).catch(error => {
      if (error instanceof LauncherBrowserTurnCancelledError) throw chatGptBrowserTabClosedError();
      if (error instanceof LauncherRetainedConversationUnavailableError) {
        throw chatGptRetainedConversationUnavailableError();
      }
      if (error instanceof LauncherBrowserTurnOwnerLostError) {
        throw new ChatGptWebAdapterError(error.message, {
          status: 409, errorType: "invalid_request_error", code: "browser_turn_owner_lost", retryable: false,
        });
      }
      throw error;
    });
    const surfaceId = lease.surfaceId;
    const reused = lease.reused === true;
    let terminal: "completed" | "failed" | "aborted" = "completed";
    let terminalMessage: string | undefined;
    let originalError: unknown;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let heartbeatInFlight = false;
    let heartbeatPending = false;
    let activityFinished = false;
    let lastHeartbeatFailureAt = 0;
    let activityStage: "preparing" | "sending" | "chatgpt" = "preparing";
    const sendHeartbeat = () => {
      if (activityFinished) return;
      if (heartbeatInFlight) { heartbeatPending = true; return; }
      heartbeatInFlight = true;
      void notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
        phase: "heartbeat",
        traceId: turn.traceId,
        helperPid: process.pid,
        progress: { stage: activityStage, activeToolCalls: turn.externalProgress?.snapshot().activeToolCalls ?? 0 },
      }, LAUNCHER_TURN_HEARTBEAT_TIMEOUT_MS).catch(error => {
        if (activityFinished) return;
        const now = Date.now();
        if (now - lastHeartbeatFailureAt < 30_000) return;
        lastHeartbeatFailureAt = now;
        console.warn(
          `[chatgpt-web] launcher turn heartbeat failed for ${turn.traceId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }).finally(() => {
        heartbeatInFlight = false;
        if (heartbeatPending) { heartbeatPending = false; sendHeartbeat(); }
      });
    };
    try {
      if (!surfaceId) throw new Error("Launcher did not lease a browser tab for the ChatGPT turn");
      if (turn.requireRetainedConversation && !reused) {
        throw chatGptRetainedConversationUnavailableError();
      }
      if (reused && !turn.prepareResume) {
        throw new Error("Launcher reused a ChatGPT conversation without a continuation prompt");
      }
      const transactionId = `ctx_${randomUUID().replaceAll("-", "")}`;
      await turn.onPreparedSelected?.(reused, transactionId);
      heartbeatTimer = setInterval(sendHeartbeat, LAUNCHER_TURN_HEARTBEAT_INTERVAL_MS);
      heartbeatTimer.unref?.();
      sendHeartbeat();
      return await this.runBrowserTurn({
        ...turn,
        onSendActivated: async () => {
          activityStage = "sending";
          sendHeartbeat();
          await turn.onSendActivated?.();
        },
        onSubmitted: async () => {
          activityStage = "chatgpt";
          sendHeartbeat();
          await turn.onSubmitted?.();
        },
      }, surfaceId, undefined, reused, lease.trackUsage === true, transactionId);
    } catch (error) {
      originalError = error;
      terminal = error instanceof ChatGptCompactionHandoffAccepted
        ? "completed"
        : (error instanceof DOMException && error.name === "AbortError")
        || (error instanceof ChatGptWebAdapterError && error.code === "client_cancelled")
        ? "aborted"
        : "failed";
      terminalMessage = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
      throw error;
    } finally {
      activityFinished = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      try {
        const release = await notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
          phase: "end",
          traceId: turn.traceId,
          helperPid: process.pid,
          status: terminal,
          ...(terminalMessage ? { message: terminalMessage } : {}),
          ...(terminal === "completed" && turn.retainConversation ? { retain: true } : {}),
          ...(terminal === "completed" && (turn.nativeConnector || turn.capabilities.localToolsEnabled)
            ? { connectorBound: true }
            : {}),
        });
        if (release.cancelledByUser) throw chatGptBrowserTabClosedError();
        if (release.authenticationRequired && terminal !== "aborted") {
          throw new ChatGptWebAdapterError(
            "ChatGPT requested sign-in. Open sign in in the launcher, then retry.",
            { status: 401, errorType: "authentication_error", code: "chatgpt_sign_in_required", retryable: false },
          );
        }
      } catch (controlError) {
        if (controlError instanceof ChatGptWebAdapterError
          && ["client_cancelled", "chatgpt_sign_in_required"].includes(controlError.code)) {
          throw controlError;
        }
        if (!originalError) throw controlError;
        console.error(
          `[chatgpt-web] launcher turn-end notification failed after browser error: ${controlError instanceof Error ? controlError.message : String(controlError)}`,
        );
      }
    }
  }

  private async runBrowserTurn(
    turn: BrowserTurn,
    launcherSurfaceId?: string,
    maintenancePage?: Page,
    reuseConversation = false,
    trackUsage = false,
    transactionId = `ctx_${randomUUID().replaceAll("-", "")}`,
  ): Promise<string> {
    if (turn.abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
    if ((turn.externalProgress !== undefined) !== (turn.completionFence !== undefined)) {
      throw new Error("Tool-capable ChatGPT turns require both progress and terminal-fence transports");
    }
    if ((turn.captureLunaCheckpoint === true) !== (turn.onLunaCheckpoint !== undefined)) {
      throw new Error("ChatGPT Luna checkpoint capture requires exactly one checkpoint callback");
    }
    if (turn.captureLunaCheckpoint && turn.modelId !== CHATGPT_WEB_LUNA_MODEL_ID) {
      throw new Error("Private rolling checkpoint capture is valid only for ChatGPT Luna");
    }
    const browserCapabilities = turn.nativeConnector
      ? { ...turn.capabilities, localToolsEnabled: true }
      : turn.capabilities;
    const requestedMode = resolveChatGptWebModelMode(turn.modelId, turn.reasoning, browserCapabilities);
    const prepare = reuseConversation ? turn.prepareResume : turn.prepare;
    if (!prepare) throw new Error("The retained ChatGPT conversation has no continuation prompt");
    const prepared = await prepare(transactionId);
    const diagnostics = new ChatGptBrowserDiagnostics(
      turn.traceId,
      this.config.browserDiagnosticsPath ?? join(getConfigDir(), "diagnostics", "browser-turns"),
      this.config.appName,
    );
    let turnConnection: Browser | undefined;
    let managedPage: Page | undefined;
    let diagnosticPage: Page | undefined;
    let diagnosticCompleted = false;
    const usageWrites: Promise<void>[] = [];
    const originalAbortSignal = turn.abortSignal;
    const rejectionAbort = new AbortController();
    const submissionRejection = new ChatGptSubmissionRejectionObserver(error => rejectionAbort.abort(error));
    const streamReplyRecovery = turn.allowStreamReplyRecovery === true
      && this.config.browserHost === "managed-chrome" && !requestedMode.localTools
      && !reuseConversation && !prepared.multipart && !turn.compaction && !turn.captureLunaCheckpoint;
    const streamDiagnostics = new ChatGptStreamDiagnostics(state => {
      console.info(`[chatgpt-web] stream_lifecycle ${JSON.stringify({ traceId: turn.traceId, ...state })}`);
    }, streamReplyRecovery, () => submissionRejection.observeStreamSizeRejection());
    let lastGenerationProgress = 0;
    const generation = {
      active: () => submissionRejection.hasActiveResponse(),
      checkFailure: async () => {
        const failure = await submissionRejection.failure();
        if (failure) throw failure;
      },
      progress: () => {
        const now = Date.now();
        if (now - lastGenerationProgress < 10_000) return;
        lastGenerationProgress = now;
        turn.onGenerationProgress?.();
      },
    };
    turn = { ...turn, abortSignal: originalAbortSignal
      ? AbortSignal.any([originalAbortSignal, rejectionAbort.signal])
      : rejectionAbort.signal };
    try {
      if (turn.abortSignal?.aborted) throw new DOMException("ChatGPT web turn aborted", "AbortError");
      // Validate only the selected physical message, not canonical history used for usage estimates.
      assertChatGptPromptAttachments(prepared);
      const {
        stages: multipartStages, finalPrompt, estimatedInputTokens, finalMessageTokens,
        maxMessageChars, stageMessageTokens, maxStageMessageTokens, maxStageChars, stagingMode,
      } = checkChatGptWebTransport(prepared, turn.modelId, requestedMode, browserCapabilities, turn.modelFamily, transactionId);
      // Pro's inert context uploads have always used 5.6 Sol. Pin that existing
      // transport explicitly now that Latest/GPT-6 uses 6 Sol at lower efforts.
      // The final answer still selects and verifies the requested Pro family.
      const stagingFamily = multipartStages && turn.modelFamily === "6"
        && requestedMode.effort === "max" && stagingMode.effort !== "max"
        ? "5.6" : turn.modelFamily;
      const deadline = this.config.turnTimeoutMs === undefined
        ? undefined
        : Date.now() + this.config.turnTimeoutMs;
      let page = await this.runStage(turn.traceId, "browser_page", browserStageTimeouts.browserPage, async (abortSignal) => {
        if (maintenancePage) return maintenancePage;
        if (!launcherSurfaceId) {
          const managed = await this.pageForNewTurn();
          if (abortSignal.aborted) {
            await managed.close().catch(() => {});
            throw new DOMException("ChatGPT browser page acquisition aborted", "AbortError");
          }
          return managed;
        }
        const connection = await connectLauncherBrowserHost(
          this.config.browserHostDescriptorPath!,
          browserStageTimeouts.browserPage,
          launcherSurfaceId,
          abortSignal,
        );
        if (abortSignal.aborted) {
          await connection.browser.close().catch(() => {});
          throw new DOMException("ChatGPT browser page acquisition aborted", "AbortError");
        }
        turnConnection = connection.browser;
        await waitForOperationalChatGptViewport(connection.page, abortSignal);
        return connection.page;
      });
      if (!maintenancePage && !launcherSurfaceId) managedPage = page;
      diagnosticPage = page;
      await streamDiagnostics.attach(page);
      const rebindLauncherPage = async (
        attempt: number,
        cause: Error,
        callerSignal?: AbortSignal,
      ): Promise<void> => {
        if (!launcherSurfaceId || !this.config.browserHostDescriptorPath) throw cause;
        console.warn(
          `[chatgpt-web] browser turn ${turn.traceId} is rebinding its existing launcher page after a stalled DOM probe:`
          + ` ${redactChatGptUiDiagnostic(cause.message)}`,
        );
        const previousConnection = turnConnection;
        // The observation timeout races the Playwright operation but cannot cancel the underlying
        // page.evaluate by itself. A failed disconnect is terminal: opening a replacement while
        // the stale probe still owns its transport would recreate the contention this rebind is
        // meant to remove.
        const connection = await connectAfterClosingBrowserConnection(
          previousConnection,
          () => {
            turnConnection = undefined;
            return this.runStage(
              turn.traceId,
              `response_page_rebind_${attempt}`,
              browserStageTimeouts.browserPage,
              async (stageSignal) => {
                const signal = callerSignal
                  ? AbortSignal.any([stageSignal, callerSignal])
                  : turn.abortSignal
                    ? AbortSignal.any([stageSignal, turn.abortSignal])
                    : stageSignal;
                await notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
                  phase: "heartbeat",
                  traceId: turn.traceId,
                  helperPid: process.pid,
                  refreshViewport: true,
                });
                const rebound = await connectLauncherBrowserHost(
                  this.config.browserHostDescriptorPath!,
                  browserStageTimeouts.browserPage,
                  launcherSurfaceId,
                  signal,
                );
                // Own the connection before validating its page: viewport failure still needs
                // the outer diagnostic capture and finally block to release this exact transport.
                turnConnection = rebound.browser;
                diagnosticPage = rebound.page;
                await waitForOperationalChatGptViewport(rebound.page, signal);
                return rebound;
              },
            );
          },
        );
        turnConnection = connection.browser;
        page = connection.page;
        diagnosticPage = page;
        await streamDiagnostics.attach(page);
        console.warn(
          `[chatgpt-web] browser turn ${turn.traceId} rebound its existing launcher page after a stalled DOM probe`,
        );
      };
      const recoverPageObservation = async (
        attempt: number,
        cause: ChatGptBrowserObservationTimeoutError,
        baseline: ChatGptSubmissionBaseline,
        checkpoint: "submission-page-rebound" | "assistant-page-rebound",
        abortSignal?: AbortSignal,
      ): Promise<ChatGptSubmissionObservationRecovery> => {
        await rebindLauncherPage(attempt, cause, abortSignal);
        const reboundBaseline: ChatGptSubmissionBaseline = {
          ...baseline,
          userTurns: page.locator(CHATGPT_USER_TURN_SELECTOR),
          responseTurns: page.locator(CHATGPT_ASSISTANT_TURN_SELECTOR),
          domCache: {},
        };
        await diagnostics.capture(page, checkpoint);
        return { page, baseline: reboundBaseline };
      };
      const recoverSubmissionObservation: ChatGptObservationRecovery = (
        attempt,
        cause,
        baseline,
        abortSignal,
      ) => recoverPageObservation(
        attempt,
        cause,
        baseline,
        "submission-page-rebound",
        abortSignal,
      );
      const recoverAssistantObservation: ChatGptObservationRecovery = (
        attempt,
        cause,
        baseline,
        abortSignal,
      ) => recoverPageObservation(
        attempt,
        cause,
        baseline,
        "assistant-page-rebound",
        abortSignal,
      );
      // Rebinding the exact leased page is a browser-ownership operation. Read-only
      // compaction needs it too; acquiring MCP tools is not a prerequisite.
      const launcherObservationRecovery = launcherSurfaceId !== undefined
        && this.config.browserHostDescriptorPath !== undefined;
      await diagnostics.capture(page, "browser-page-acquired");
      console.info(
        `[chatgpt-web] browser turn ${turn.traceId} opened (transport=${prepared.multipart ? `multipart-${prepared.multipart.parts.length}` : "inline"}, maxMessageChars=${maxMessageChars}, estimatedInputTokens=${estimatedInputTokens}, images=${prepared.images.length}, compactionTrimmedMessages=${prepared.trimmedCompactionMessages ?? 0})`,
      );
      if (prepared.contextTokenBreakdown) {
        // Per-record counts are diagnostic, not additive usage: the full estimate also owns
        // transport framing, acknowledgements, attachments, and the platform reserve.
        console.info(`[chatgpt-web] context_token_breakdown ${JSON.stringify({
          traceId: turn.traceId,
          scope: "submitted",
          retainedConversation: reuseConversation,
          estimatedInputTokens,
          byRole: prepared.contextTokenBreakdown,
        })}`);
      }
      if (multipartStages) {
        console.info(
          `[chatgpt-web] browser turn ${turn.traceId} multipart staging effort=${stagingMode.effort}`
          + ` maxStageMessageTokens=${maxStageMessageTokens} maxStageChars=${maxStageChars}`,
        );
      }
      if (!reuseConversation) {
        await this.runStage(
          turn.traceId,
          "new_chat_preparation",
          browserStageTimeouts.newChatPreparation,
          () => this.prepareChatSurface(
            page,
            checkpoint => diagnostics.capture(page, checkpoint),
            turn.abortSignal,
          ),
        );
      }
      // A retained lease proves conversation ownership. Model selection and plugin attachment
      // must still be established for each new submission on that page.
      const selectStagingMode = () => (
        this.selectModelAndEffort(
          page,
          turn.modelId,
          stagingMode.effort,
          browserCapabilities,
          checkpoint => diagnostics.capture(page, checkpoint),
          trackUsage,
          stagingFamily,
        )
      );
      let mode = await this.runStage(turn.traceId, "effort_selection", browserStageTimeouts.effortSelection, selectStagingMode);
      await diagnostics.capture(page, "effort-selection-complete");

      // One receipt per physical Send, not per native tool call or stream attachment.
      // The ID survives observation recovery; a new actual Send receives a new ID.
      const usageSubmission = async () => {
        if (!trackUsage) return undefined;
        const id = randomUUID();
        let accountKey: string | undefined;
        try {
          const account = await readChatGptUsageAccount(page);
          if (supportsChatGptUsageTracking(account)) accountKey = account.accountKey;
        } catch {
          // A missing identity is reported as a tracking gap, never charged to the previous account.
        }
        const model = mode.usageModel ?? (mode.effort === "max" ? "pro-unknown" : "other");
        return () => {
          // Do not spend the Send observation deadline waiting for optional local accounting.
          // Drain these bounded writes before releasing this turn's launcher lease.
          const write = notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
            phase: "usage", traceId: turn.traceId, helperPid: process.pid,
            ...(accountKey ? { receipt: { id, accountKey, model, at: Date.now() } }
              : { trackingError: "account-unavailable" as const }),
          }).then(() => {}, () => {
            // Approximate accounting must not turn an already accepted model message into a retry.
            console.warn(`[chatgpt-web] Limits could not persist a submission receipt for ${turn.traceId}`);
          });
          usageWrites.push(write);
        };
      };

      const acknowledgedStages: ChatGptAcknowledgedMultipartStage[] = [];
      if (prepared.multipart && multipartStages) {
        for (let index = 0; index < multipartStages.length; index += 1) {
          const stage = multipartStages[index]!;
          // Each acknowledgement can replace the picker controls. Establish a fresh model/effort
          // proof for the next physical submission, retaining family selection and usage evidence.
          if (index > 0) mode = await this.runStage(
            turn.traceId, `multipart_stage_${index + 1}_effort_selection`,
            browserStageTimeouts.effortSelection, selectStagingMode,
          );
          console.info(`[chatgpt-web] multipart_stage_prepared ${JSON.stringify({
            traceId: turn.traceId, part: index + 1, total: prepared.multipart.parts.length,
            effort: mode.effort, modelFamily: mode.modelFamily,
            messageChars: stage.text.length, estimatedMessageTokens: stageMessageTokens[index],
          })}`);
          let stageBaseline = await this.captureSubmissionBaseline(page, stage.text, acknowledgedStages);
          await this.runStage(
            turn.traceId,
            `multipart_stage_${index + 1}_attachment`,
            browserStageTimeouts.promptAttachment,
            (stageSignal) => this.attachPrompt(
              page,
              stage.text,
              false,
              checkpoint => diagnostics.capture(page, `multipart-${index + 1}-${checkpoint}`),
              turn.abortSignal ? AbortSignal.any([stageSignal, turn.abortSignal]) : stageSignal,
            ),
            chatGptSuspensionClock,
            true,
          );
          await diagnostics.capture(page, `multipart-stage-${index + 1}-attachment-complete`);
          const recordStageUsage = await usageSubmission();
          const evidence = await this.runStage(
            turn.traceId,
            `multipart_stage_${index + 1}_send`,
            browserStageTimeouts.send,
            (stageSignal) => this.sendAttachedPrompt(
              page,
              stageBaseline,
              checkpoint => diagnostics.capture(page, `multipart-${index + 1}-${checkpoint}`),
              turn.abortSignal ? AbortSignal.any([stageSignal, turn.abortSignal]) : stageSignal,
              undefined,
              { onSubmitted: recordStageUsage, onSendActivated: async () => {
                await this.assertSelectedEffort(page, mode);
                submissionRejection.begin(page);
                streamDiagnostics.begin();
                await submissionRejection.captureAlertBaseline();
              } },
              undefined,
              launcherObservationRecovery
                ? async (...args) => {
                  const recovered = await recoverSubmissionObservation(...args);
                  stageBaseline = recovered.baseline;
                  return recovered;
                }
                : undefined,
            ),
          );
          console.info(
            `[chatgpt-web] browser turn ${turn.traceId} multipart part ${index + 1}/${prepared.multipart.parts.length} submission accepted evidence=${evidence}`,
          );
          const acknowledgedResponse = await this.runStage(
            turn.traceId,
            `multipart_stage_${index + 1}_acknowledgement`,
            browserStageTimeouts.multipartStageAcknowledgement,
            async (stageSignal) => {
              const acknowledgementSignal = turn.abortSignal
                ? AbortSignal.any([stageSignal, turn.abortSignal])
                : stageSignal;
              const responseTurn = await this.waitForNewAssistantTurn(
                page,
                stageBaseline,
                deadline,
                acknowledgementSignal,
                // A part still being ingested has produced no MCP activity, so there is no progress
                // to consult here; the dedicated acknowledgement stage owns this wait.
                undefined,
                CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS,
                undefined,
                launcherObservationRecovery
                  ? async (...args) => {
                    const recovered = await recoverAssistantObservation(...args);
                    stageBaseline = recovered.baseline;
                    return recovered;
                  }
                  : undefined,
                generation,
              );
              return this.waitForMultipartAcknowledgement(
                page,
                responseTurn,
                stageBaseline,
                stage,
                deadline,
                acknowledgementSignal,
                turn.externalProgress,
                undefined,
                generation,
              );
            },
            chatGptSuspensionClock,
          );
          const stageRejection = await submissionRejection.failure();
          if (stageRejection) throw stageRejection;
          acknowledgedStages.push({
            text: stage.text,
            acknowledgement: stage.acknowledgement,
            identities: [acknowledgedResponse.identity],
          });
          await diagnostics.capture(page, `multipart-stage-${index + 1}-acknowledged`);
          await turn.onMultipartStageAcknowledged?.(index + 1);
        }
        // The first saved message changes / to /c/<id>. Re-prove the selection on
        // that conversation even when staging and final effort are identical.
        if (mode.effort !== requestedMode.effort || (mode.selection && mode.selection.url !== page.url())) {
          mode = await this.runStage(
            turn.traceId,
            "final_part_effort_selection",
            browserStageTimeouts.effortSelection,
            () => this.selectModelAndEffort(
              page,
              turn.modelId,
              requestedMode.effort,
              browserCapabilities,
              checkpoint => diagnostics.capture(page, `final-part-${checkpoint}`),
              trackUsage,
              turn.modelFamily,
            ),
          );
          await diagnostics.capture(page, "final-part-effort-selected");
        }
      }

      let submissionBaseline = await this.captureSubmissionBaseline(page, finalPrompt, acknowledgedStages, prepared.turnToken);
      let catalogRefreshAvailable = mode.localTools && !reuseConversation && !prepared.multipart;
      const connectorAttemptBudget: ChatGptConnectorAttemptBudget = { triggerAttempts: 0 };
      for (;;) {
        try {
          await this.runStage(
            turn.traceId,
            "prompt_attachment",
            browserStageTimeouts.promptAttachment,
            (stageSignal) => {
              const promptAbortSignal = turn.abortSignal
                ? AbortSignal.any([stageSignal, turn.abortSignal])
                : stageSignal;
              return this.attachPromptWithCompactionRetry(
                page,
                finalPrompt,
                mode.localTools,
                turn.compaction === true,
                submissionBaseline,
                checkpoint => diagnostics.capture(page, checkpoint),
                promptAbortSignal,
                catalogRefreshAvailable,
                connectorAttemptBudget,
                mode.thinkEnabled,
              );
            },
            chatGptSuspensionClock,
            true,
          );
          break;
        } catch (error) {
          if (!(error instanceof ChatGptConnectorCatalogStaleError) || !catalogRefreshAvailable) throw error;
          catalogRefreshAvailable = false;
          await diagnostics.capture(page, "connector-catalog-stale");
          await this.runStage(
            turn.traceId,
            "connector_catalog_refresh",
            browserStageTimeouts.newChatPreparation,
            async () => {
              await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
              await this.prepareChatSurface(
                page,
                checkpoint => diagnostics.capture(page, checkpoint),
                turn.abortSignal,
              );
              mode = await this.selectModelAndEffort(
                page,
                turn.modelId,
                turn.reasoning,
                turn.capabilities,
                checkpoint => diagnostics.capture(page, checkpoint),
                trackUsage,
                turn.modelFamily,
              );
              submissionBaseline = await this.captureSubmissionBaseline(page, finalPrompt, [], prepared.turnToken);
            },
          );
          await diagnostics.capture(page, "connector-catalog-refreshed");
        }
      }
      await diagnostics.capture(page, "prompt-attachment-complete");
      await this.runStage(turn.traceId, "file_attachment", browserStageTimeouts.fileAttachment, (stageSignal) => (
        this.attachFiles(page, prepared, turn.abortSignal ? AbortSignal.any([stageSignal, turn.abortSignal]) : stageSignal)
      ));
      await diagnostics.capture(page, "file-attachment-complete");
      const completionTracker = new ChatGptCompletionTracker();
      const recordFinalUsage = await usageSubmission();
      const finalSubmissionEvidence = await this.runStage(
        turn.traceId,
        "send",
        // A multipart commit lands on a conversation already carrying every staged part, so it
        // needs the same acceptance headroom the stages themselves get.
        browserStageTimeouts.send,
        (stageSignal) => this.sendAttachedPrompt(
          page,
          submissionBaseline,
          checkpoint => diagnostics.capture(page, checkpoint),
          turn.abortSignal ? AbortSignal.any([stageSignal, turn.abortSignal]) : stageSignal,
          turn.externalProgress,
          { ...turn, onSubmitted: () => {
            recordFinalUsage?.();
            return turn.onSubmitted?.();
          }, onSendActivated: async () => {
            await this.assertSelectedEffort(page, mode);
            console.info(`[chatgpt-web] final_submission_prepared ${JSON.stringify({
              traceId: turn.traceId, modelFamily: mode.modelFamily, effort: mode.effort,
              parts: prepared.multipart?.parts.length ?? 1,
              messageChars: finalPrompt.length,
              estimatedMessageTokens: finalMessageTokens,
              estimatedInputTokens, proAvailable: browserCapabilities.proAvailable,
            })}`);
            submissionRejection.begin(page);
            streamDiagnostics.begin();
            await submissionRejection.captureAlertBaseline();
            await turn.onSendActivated?.();
          } },
          completionTracker,
          launcherObservationRecovery
            ? async (...args) => {
              const recovered = await recoverSubmissionObservation(...args);
              submissionBaseline = recovered.baseline;
              return recovered;
            }
            : undefined,
        ),
      );
      console.info(`[chatgpt-web] browser turn ${turn.traceId} submission accepted evidence=${finalSubmissionEvidence}`);
      let responseTurn = await this.waitForNewAssistantTurn(
        page,
        submissionBaseline,
        deadline,
        turn.abortSignal,
        turn.externalProgress,
        CHATGPT_RESPONSE_DOM_GRACE_MS,
        completionTracker,
        launcherObservationRecovery
          ? async (...args) => {
            const recovered = await recoverAssistantObservation(...args);
            submissionBaseline = recovered.baseline;
            return recovered;
          }
          : undefined,
        {
          ...generation,
          checkMissingAnswer: () => {
            const failure = streamDiagnostics.terminalServiceFailure();
            if (!failure) return;
            throw new ChatGptWebAdapterError(
              "ChatGPT reported a service error before returning an answer"
              + (failure.code ? ` (${failure.code}).` : ".")
              + " The bridge did not resend the prompt. Check the ChatGPT tab before retrying.",
              { status: 502, errorType: "server_error", code: "chatgpt_upstream_service_error", retryable: false },
            );
          },
        },
      );
      await diagnostics.capture(page, "send-accepted");

      let lastHeartbeat = 0;
      let finalText = "";
      let sawRunning = false;
      let loggedCompletionWait = false;
      let capturedResponse = false;
      const sentAt = Date.now();
      const visibleTrace = new ChatGptVisibleTraceTracker();
      const markdownBuffer = chatGptFinalAnswerBuffer(turn);
      const checkpointStream = turn.captureLunaCheckpoint
        ? new ChatGptLunaCheckpointStream()
        : undefined;
      let answerEmitted = false;
      const emitMarkdownDelta = (delta: string): void => {
        if (delta) answerEmitted = true;
        const visible = checkpointStream ? checkpointStream.push(delta) : delta;
        if (visible) turn.onTextDelta(visible);
      };
      const throwMarkdownConsistencyError = (error: unknown): never => {
        if (!(error instanceof ChatGptMarkdownConsistencyError)) throw error;
        if (error.diagnostic) {
          console.error(
            `[chatgpt-web] browser turn ${turn.traceId} Markdown conflict: ${JSON.stringify(error.diagnostic)}`,
          );
        }
        throw new ChatGptWebAdapterError(error.message, {
          status: 502,
          errorType: "server_error",
          code: "browser_stream_inconsistent",
          retryable: false,
        });
      };
      const domHealthTracker = new ChatGptTurnDomHealthTracker();
      const responseDomCache: ChatGptResponseDomCache = {};
      let consecutiveObservationRebinds = 0;
      let internalObservationFaults = 0;
      let observedThisIteration = false;
      let completionFenceRevision: number | undefined;
      let attemptedCompletedResponseReveal = false;
      for (;;) {
        // The heartbeat is a consumer callback, so it stays outside the observation-fault region:
        // a defect in the caller must not be retried as though the page could not be read.
        if (Date.now() - lastHeartbeat >= 10_000) {
          turn.onHeartbeat?.();
          lastHeartbeat = Date.now();
        }
       try {
        observedThisIteration = false;
        if (await page.isClosed()) {
          throw chatGptBrowserTabClosedError();
        }
        if (turn.abortSignal?.aborted) {
          const stop = chatGptStopButton(page);
          if (await stop.isVisible().catch(() => false)) await stop.press("Enter").catch(() => {});
          throw new DOMException("ChatGPT web turn aborted", "AbortError");
        }
        if (deadline !== undefined && Date.now() >= deadline) {
          throw new Error("ChatGPT web turn timed out");
        }
        await throwIfChatGptSessionFailureAlert(page);
        await generation.checkFailure();
        await throwIfChatGptTerminalErrorAlert(page.locator(chatGptTurnContainerSelector(responseTurn.identity)));
        await throwIfChatGptDeliveryTimeoutAlert(page, page.locator(chatGptTurnContainerSelector(responseTurn.identity)));

        if (mode.localTools && await resolveChatGptToolConfirmation(
          page,
          this.config.appName,
          this.config.autoApproveToolCalls,
          turn.abortSignal,
          CHATGPT_TOOL_CONFIRMATION_TIMEOUT_MS,
          () => diagnostics.capture(page, "tool-confirmation-visible"),
          async pending => {
            if (!launcherSurfaceId) return;
            await notifyLauncherTurn(this.config.browserHostDescriptorPath!, {
              phase: "approval",
              traceId: turn.traceId,
              helperPid: process.pid,
              pending,
            });
          },
        )) {
          internalObservationFaults = 0;
          await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
          continue;
        }

        await throwIfChatGptToolApprovalRequired(page.locator(chatGptTurnContainerSelector(responseTurn.identity)));

        let snapshot = await this.responseDomSnapshot(responseTurn.locator, responseDomCache);
        if (!snapshot.responsePresent) {
          try {
            const rebound = await withChatGptBrowserObservationTimeout(
              this.reconcileAssistantTurnBinding(
                page,
                submissionBaseline,
                responseTurn,
                turn.abortSignal,
              ),
            );
            if (rebound.identity !== responseTurn.identity) {
              responseTurn = rebound;
              responseDomCache.key = undefined;
              responseDomCache.snapshot = undefined;
              snapshot = await this.responseDomSnapshot(responseTurn.locator, responseDomCache);
            }
          } catch (error) {
            if (!(error instanceof ChatGptBrowserObservationTimeoutError) || !launcherSurfaceId) throw error;
            consecutiveObservationRebinds += 1;
            if (consecutiveObservationRebinds > MAX_CHATGPT_BROWSER_PAGE_REBINDS) {
              throw new Error(
                `ChatGPT browser DOM remained unresponsive after ${MAX_CHATGPT_BROWSER_PAGE_REBINDS} same-page rebinds`,
                { cause: error },
              );
            }
            await rebindLauncherPage(consecutiveObservationRebinds, error, turn.abortSignal);
            submissionBaseline = {
              ...submissionBaseline,
              userTurns: page.locator(CHATGPT_USER_TURN_SELECTOR),
              responseTurns: page.locator(CHATGPT_ASSISTANT_TURN_SELECTOR),
              domCache: {},
            };
            responseTurn = {
              ...responseTurn,
              locator: page.locator(chatGptAssistantTurnSelector(responseTurn.identity)),
            };
            responseDomCache.key = undefined;
            responseDomCache.snapshot = undefined;
            await diagnostics.capture(page, "response-page-rebound");
            continue;
          }
        }
        if (snapshot.stoppedThinkingVisible) throw chatGptStoppedThinkingError();
        if (snapshot.responsePresent) consecutiveObservationRebinds = 0;
        // The page was read successfully, so the fault budget is genuinely consecutive even when
        // this iteration goes on to `continue` for a rebind, confirmation, or liveness pause.
        internalObservationFaults = 0;
        observedThisIteration = true;
        // Liveness may postpone a verdict, never waive it: once activity goes stale the DOM alone
        // decides, so a tool call that never returns cannot hold a turn with no explicit deadline open forever.
        const externalProgressSnapshot = turn.externalProgress?.snapshot();
        if (turn.externalProgress
          && externalProgressSnapshot
          && completionTracker.needsToolBatchObservation(externalProgressSnapshot.lastToolBatchRevision)) {
          completionTracker.observeToolBatch(
            externalProgressSnapshot.lastToolBatchRevision,
            snapshot.visibleText,
          );
          await turn.externalProgress.acknowledgeToolBatch(externalProgressSnapshot.lastToolBatchRevision);
        }
        const externalProgressLive = chatGptExternalProgressSuppressesDomHealth(
          externalProgressSnapshot,
          Date.now(),
        );
        const externalToolCallsInFlight = chatGptExternalToolCallsAreInFlight(externalProgressSnapshot);
        if (!snapshot.responsePresent && externalProgressLive) {
          // Current-turn MCP activity proves that ChatGPT is still executing even if its renderer
          // temporarily cannot expose the response subtree. DOM remains authoritative for text and
          // completion; this only prevents a live turn from being misclassified as vanished.
          domHealthTracker.suspendForProgress();
          await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
          continue;
        }
        const stop = chatGptStopButton(page);
        const running = await stop.isVisible().catch(() => false);
        const responseStreamActive = generation.active();
        if (running || responseStreamActive) generation.progress();
        if (running) sawRunning = true;
        if (snapshot.responsePresent) {
          if (!capturedResponse) {
            capturedResponse = true;
            await diagnostics.capture(page, "response-visible");
          }
          const textDelta = (() => {
            try {
              return markdownBuffer.observe(snapshot.markdownSegments);
            } catch (error) {
              return throwMarkdownConsistencyError(error);
            }
          })();
          for (const trace of visibleTrace.observe(snapshot.traceBlocks, snapshot.completionActionVisible)) {
            if (trace.kind === "commentary") turn.onCommentary?.(trace.text, trace.continuation === true);
            else turn.onReasoningSummary?.(trace.text, trace.continuation === true);
          }
          if (textDelta) emitMarkdownDelta(textDelta);
          const domError = domHealthTracker.update({
            responsePresent: snapshot.responsePresent,
            running,
            currentText: snapshot.visibleText,
            completionActionVisible: snapshot.completionActionVisible,
            externalProgressLive,
            responseStreamActive,
            activityText: JSON.stringify(snapshot.traceBlocks),
          });
          if (domError) {
            // A finished upstream turn with an empty bound footer can be a rendering
            // problem. Give this same DOM one additional grace interval, once. Keep
            // the usual Markdown, completion and MCP fence checks authoritative.
            if (!attemptedCompletedResponseReveal && !externalToolCallsInFlight
              && !snapshot.visibleText && snapshot.completionActionVisible && streamDiagnostics.hasFinishedFinal()) {
              attemptedCompletedResponseReveal = true;
              if (await this.revealCompletedResponse(responseTurn.locator, responseDomCache)) {
                domHealthTracker.restartEmptyCompletionGrace();
                await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
                continue;
              }
            }
            if (streamReplyRecovery && !mode.localTools && !answerEmitted && !snapshot.visibleText
              && snapshot.completionActionVisible && !running && !responseStreamActive
              && !externalProgressLive && !externalToolCallsInFlight) {
              const reply = streamDiagnostics.takeCompletedReply();
              if (reply && isRecoverableChatGptCompatibilityAnswer(reply, turn.literalClientToolReply)) {
                finalText = reply;
                turn.onTextDelta(reply);
                console.info(`[chatgpt-web] browser turn ${turn.traceId} recovered verified final text from the stream`);
                break;
              }
            }
            throw chatGptResponseIncompleteError(domError);
          }
          const completionReady = completionTracker.update({
            responsePresent: snapshot.responsePresent,
            running,
            currentText: snapshot.visibleText,
            currentHtml: snapshot.fullHtml,
            completionActionVisible: snapshot.completionActionVisible,
            externalToolCallsInFlight,
          });
          if (!completionReady) completionFenceRevision = undefined;
          if (completionReady) {
            if (turn.completionFence) {
              if (completionFenceRevision === undefined) {
                const revision = await turn.completionFence.begin();
                if (revision === undefined) {
                  await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
                  continue;
                }
                completionFenceRevision = revision;
                // The fence revision is captured after this DOM projection. Force one fresh read
                // before commit so an MCP activity that just settled cannot disappear between a
                // stale cached completion and the broker's terminal decision.
                responseDomCache.key = undefined;
                responseDomCache.snapshot = undefined;
                await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
                continue;
              }
              if (!await turn.completionFence.commit(completionFenceRevision)) {
                completionFenceRevision = undefined;
                responseDomCache.key = undefined;
                responseDomCache.snapshot = undefined;
                await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
                continue;
              }
            }
            if (snapshot.visibleText === "api_tool unavailable") {
              throw new Error("ChatGPT selected mode rejected the Codex Native MCP tool (api_tool unavailable)");
            }
            const final = (() => {
              try {
                return markdownBuffer.finish();
              } catch (error) {
                return throwMarkdownConsistencyError(error);
              }
            })();
            if (!final.markdown && snapshot.visibleText) {
              throw new Error("ChatGPT completed with visible text that could not be serialized as Markdown");
            }
            if (final.delta) emitMarkdownDelta(final.delta);
            if (checkpointStream) {
              const completed = checkpointStream.finishOptional(snapshot.visibleText);
              if (completed.visibleRemainder) turn.onTextDelta(completed.visibleRemainder);
              if (completed.captured) turn.onLunaCheckpoint!(completed.captured);
              else console.warn(`[chatgpt-web] browser turn ${turn.traceId} completed without a Luna rolling checkpoint; preserving full native history`);
              finalText = completed.answer;
            } else {
              finalText = final.markdown;
            }
            break;
          }
          if (!loggedCompletionWait && Date.now() - sentAt >= 60_000) {
            loggedCompletionWait = true;
            await diagnostics.capture(page, "response-stalled-60s");
            const diagnostic = await this.stalledTurnDiagnostic(page, responseTurn.locator).catch(error => JSON.stringify({
              diagnosticError: error instanceof Error ? error.message : String(error),
            }));
            console.warn(
              `[chatgpt-web] waiting for completed-turn evidence (running=${running}, sawRunning=${sawRunning}, textChars=${snapshot.visibleText.length}, completionActionVisible=${snapshot.completionActionVisible}, ui=${diagnostic})`,
            );
          }
        } else {
          const domError = domHealthTracker.update({
            responsePresent: false,
            running,
            currentText: "",
            completionActionVisible: false,
            externalProgressLive,
            responseStreamActive,
          });
          if (domError) throw chatGptResponseIncompleteError(domError);
        }
        await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
       } catch (error) {
        // Only a defect in this worker is retried here. Every deliberate signal — adapter errors,
        // aborts, closed tabs, DOM-health verdicts — still fails the turn immediately.
        // Retry only faults raised while reading the page. Once observation succeeded, a
        // TypeError belongs to a consumer - Markdown buffering, text/trace callbacks, checkpoint
        // capture - and retrying it would rerun an iteration whose side effects already happened.
        const transientCamofox500 = error instanceof Error && /failed with 500/.test(error.message);
        if (transientCamofox500 && !observedThisIteration) {
          // Retry as an internal observation fault.
        } else if (!(error instanceof TypeError) || observedThisIteration) throw error;
        internalObservationFaults += 1;
        if (internalObservationFaults > MAX_CHATGPT_INTERNAL_OBSERVATION_FAULTS) {
          throw new Error(
            `ChatGPT browser observation failed ${internalObservationFaults} times in a row: ${error.message}`,
            { cause: error },
          );
        }
        console.warn(
          `[chatgpt-web] browser turn ${turn.traceId} tolerated internal observation fault`
          + ` ${internalObservationFaults}/${MAX_CHATGPT_INTERNAL_OBSERVATION_FAULTS}: ${error.message}`,
        );
        await diagnostics.capture(page, "internal-observation-fault");
        responseDomCache.key = undefined;
        responseDomCache.snapshot = undefined;
        await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
       }
      }

      const finalRejection = await submissionRejection.failure();
      if (finalRejection) throw finalRejection;
      if (this.context && this.config.browserHost === "managed-chrome") {
        const state = await this.context.storageState();
        atomicWriteFile(this.config.storageStatePath, `${JSON.stringify(state)}\n`);
      }
      await diagnostics.capture(page, "turn-completed");
      diagnosticCompleted = true;
      console.info(
        `[chatgpt-web] browser turn ${turn.traceId} completed`
        + ` (markdownChars=${finalText.length}, domFullScans=${responseDomCache.fullScans ?? 0}, domCacheHits=${responseDomCache.cacheHits ?? 0})`,
      );
      return finalText;
    } catch (error) {
      if (rejectionAbort.signal.aborted && !originalAbortSignal?.aborted
        && !(error instanceof ChatGptWebAdapterError && error.code === "client_cancelled")) {
        error = rejectionAbort.signal.reason;
      } else if (!(error instanceof DOMException && error.name === "AbortError")
        && !(error instanceof ChatGptWebAdapterError && error.code === "client_cancelled")) {
        error = await submissionRejection.failure() ?? error;
      }
      if (error instanceof DOMException && error.name === "AbortError"
        && turn.abortSignal?.reason instanceof ChatGptCompactionHandoffAccepted) {
        console.info(`[chatgpt-web] browser turn ${turn.traceId} ended after accepted structured compaction handoff`);
        if (diagnosticPage && !diagnosticPage.isClosed()) {
          await diagnostics.capture(diagnosticPage, "compaction-handoff-accepted");
        }
        diagnosticCompleted = true;
        throw turn.abortSignal.reason;
      }
      console.error(
        `[chatgpt-web] browser turn ${turn.traceId} failed:`
        + ` ${redactChatGptUiDiagnostic(error instanceof Error ? error.message : String(error))}`,
      );
      if (diagnosticPage && !diagnosticPage.isClosed()) {
        await diagnostics.capture(diagnosticPage, "turn-failed", error);
      }
      throw error;
    } finally {
      diagnostics.finish(diagnosticCompleted ? "completed" : "failed");
      submissionRejection.dispose();
      await streamDiagnostics.dispose();
      await Promise.all(usageWrites);
      prepared.release();
      if (turnConnection) {
        await turnConnection.close().catch(error => {
          console.error(
            `[chatgpt-web] failed to release launcher browser connection for ${turn.traceId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      } else if (managedPage && !managedPage.isClosed()) {
        await managedPage.close().catch(error => {
          console.error(
            `[chatgpt-web] failed to close managed browser tab for ${turn.traceId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    }
  }
}
