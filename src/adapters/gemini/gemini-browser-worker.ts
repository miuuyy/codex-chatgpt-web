import type { Locator, Page } from "playwright-core";
import { PerformanceTurnContext } from "../web/execution/performance-turn-context";
import {
  BaseWebBrowserWorker,
  BrowserHardTimeoutError,
  BrowserIdleTimeoutError,
  type BaseBrowserRunOptions,
  type BaseBrowserTurnResult,
  type BrowserCompletionContext,
} from "../web/browser";
import type { NormalizedImageAttachment } from "../web/normalization/canonical-types";
import { GeminiAttachments } from "./attachments";
import { GeminiCapabilityPicker } from "./capability-picker";
import { focusGeminiComposer } from "./composer-input";
import {
  GeminiClipboardSalvage,
  selectPreferredGeminiResponse,
} from "./gemini-clipboard-salvage";
import {
  GeminiDomObserver,
  type GeminiObserverRuntimeState,
  type GeminiResponseBaseline,
  type GeminiResponseObservation,
} from "./gemini-dom-observer";
import {
  buildGeminiConversationUrl,
  GEMINI_CONVERSATION_ID_WAIT_TIMEOUT_MS,
  GEMINI_HOME_URL,
  GEMINI_ORIGIN,
  isGeminiAuthUrl,
  parseGeminiConversationId,
  waitForGeminiConversationId,
} from "./conversation-url";
import {
  GEMINI_DEFAULT_MODEL_SLUG,
  GeminiModelProvider,
} from "./model-provider";
import { GEMINI_SELECTORS } from "./selectors";

export interface GeminiBrowserRunOptions extends BaseBrowserRunOptions {
  conversationKey?: string;
  existingConversationId?: string;
  launcherReused?: boolean;
  modelSlug?: string;
  reasoning?: string;
  images?: NormalizedImageAttachment[];
}

export interface GeminiTurnResult extends BaseBrowserTurnResult {
  rawResponse: string;
  conversationId?: string;
}

/**
 * Worker Playwright điều khiển giao diện Gemini Web (`gemini.google.com`)
 * kế thừa khung Template Method từ `BaseWebBrowserWorker`.
 */
export class GeminiBrowserWorker extends BaseWebBrowserWorker<
  GeminiBrowserRunOptions,
  GeminiTurnResult,
  GeminiResponseBaseline,
  GeminiResponseObservation
> {
  protected readonly logPrefix = "gemini-worker";
  protected readonly defaultHardTimeoutMs = 20 * 60_000;
  protected readonly defaultIdleTimeoutMs = 180_000;
  protected readonly defaultPollingIntervalMs = 250;
  protected readonly defaultHeartbeatIntervalMs = 10_000;

  private readonly domObserver = new GeminiDomObserver();
  private readonly clipboardSalvage = new GeminiClipboardSalvage();
  private readonly capabilityPicker = new GeminiCapabilityPicker();
  private readonly attachments = new GeminiAttachments();
  private readonly runtimeStates = new WeakMap<
    Page,
    GeminiObserverRuntimeState
  >();
  private readonly retainedConversationIds = new WeakMap<Page, string>();

  protected override async initializeTurnState(
    page: Page,
    _options: GeminiBrowserRunOptions,
  ): Promise<void> {
    this.runtimeStates.set(page, this.domObserver.createRuntimeState());
  }

  protected override async cleanupTurnState(
    page: Page,
    _options: GeminiBrowserRunOptions,
  ): Promise<void> {
    this.runtimeStates.delete(page);
  }

  private async findVisibleLocator(
    page: Page,
    selector: string,
  ): Promise<Locator | undefined> {
    const locators = page.locator(selector);
    const count = await locators.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = locators.nth(index);
      if (await candidate.isVisible().catch(() => false)) {
        return candidate;
      }
    }
    return undefined;
  }

  private assertNotAuthRedirect(url: string): void {
    if (isGeminiAuthUrl(url)) {
      throw new Error(
        "[Gemini] Phiên đăng nhập đã hết hạn hoặc bị chuyển sang trang đăng nhập Google. Vui lòng Sign in with Chrome lại trên Launcher.",
      );
    }
  }

  protected override async navigate(
    page: Page,
    options: GeminiBrowserRunOptions,
  ): Promise<void> {
    const initialUrl = page.url();
    this.assertNotAuthRedirect(initialUrl);
    const currentConversationId = parseGeminiConversationId(initialUrl);

    if (options.existingConversationId) {
      if (
        currentConversationId &&
        currentConversationId !== options.existingConversationId &&
        options.launcherReused
      ) {
        throw new Error(
          `Gemini retained conversation mismatch: expected ${options.existingConversationId}, current URL is ${initialUrl}`,
        );
      }

      if (currentConversationId !== options.existingConversationId) {
        this.capabilityPicker.clearCache(page);
        await page.goto(
          buildGeminiConversationUrl(options.existingConversationId),
          {
            waitUntil: "domcontentloaded",
            timeout: 30_000,
          },
        );
      }
      this.assertNotAuthRedirect(page.url());
      this.retainedConversationIds.set(page, options.existingConversationId);
      return;
    }

    if (
      options.launcherReused &&
      (currentConversationId || options.isNewConversation === false)
    ) {
      if (currentConversationId) {
        this.retainedConversationIds.set(page, currentConversationId);
      }
      if (initialUrl.startsWith(GEMINI_ORIGIN)) {
        return;
      }
    }

    if (options.isNewConversation) {
      if (!initialUrl.startsWith(GEMINI_ORIGIN) || currentConversationId) {
        this.capabilityPicker.clearCache(page);
        await page.goto(GEMINI_HOME_URL, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
      }
      this.assertNotAuthRedirect(page.url());
      return;
    }

    if (!initialUrl.startsWith(GEMINI_ORIGIN)) {
      this.capabilityPicker.clearCache(page);
      await page.goto(GEMINI_HOME_URL, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
      this.assertNotAuthRedirect(page.url());
    }
  }

  protected override async prepareProvider(
    page: Page,
    options: GeminiBrowserRunOptions,
  ): Promise<void> {
    const metrics = PerformanceTurnContext.get(page);
    const measure = <T>(field: string, operation: () => Promise<T>): Promise<T> =>
      metrics ? metrics.measure(field, operation) : operation();
    this.assertNotAuthRedirect(page.url());
    await measure("composerReadyMs", () =>
      this.waitForVisibleComposer(page, 20_000, options.signal),
    );

    await measure("clipboardSetupMs", () => this.clipboardSalvage.setupHook(page));
    await measure("composerIdleMs", () => this.waitForComposerIdle(page));

    if (options.retain === false && options.isNewConversation) {
      await this.capabilityPicker
        .ensureTemporaryChat(page)
        .catch(() => false);
    }

    const target = GeminiModelProvider.getInstance().resolveCapabilityTarget(
      options.modelSlug || GEMINI_DEFAULT_MODEL_SLUG,
      options.reasoning,
    );
    const capabilityResult = await measure("modelSelectionMs", () =>
      this.capabilityPicker.ensureCapabilityDetailed(
        page,
        target,
        {
          readyTimeoutMs: 10_000,
          signal: options.signal,
          ...(options.conversationKey && options.retain !== false
            ? {
                cacheScope: {
                  conversationKey: options.conversationKey,
                  existingConversationId: options.existingConversationId,
                  launcherReused: options.launcherReused === true,
                },
              }
            : {}),
        },
      ),
    );
    if (!capabilityResult.modelSelected) {
      throw new Error(
        `[Gemini] Không thể chuyển sang model '${target.modelLabel || target.modelSlug}' trên cuộc trò chuyện hiện tại: ${capabilityResult.reason || "không tìm thấy hoặc model bị giới hạn trên tài khoản này."}`,
      );
    }
    if (!capabilityResult.thinkingSelected) {
      console.warn(
        `[gemini-worker] Không thể đồng bộ Thinking level '${target.thinkingEffort}' cho model '${target.modelSlug}' (giữ best-effort).`,
      );
    }
  }

  protected override async captureResponseBaseline(
    page: Page,
  ): Promise<GeminiResponseBaseline> {
    return await this.domObserver.captureBaseline(page);
  }

  protected override async insertPrompt(
    page: Page,
    promptText: string,
    options: GeminiBrowserRunOptions,
  ): Promise<void> {
    if (options.images && options.images.length > 0) {
      await this.attachments.attachImages(
        page,
        options.images.slice(0, 3),
        options.signal,
      );
    }

    await this.waitForVisibleComposer(page, 15_000, options.signal);

    const composerLocator = await this.findVisibleLocator(
      page,
      GEMINI_SELECTORS.composer,
    );
    if (!composerLocator) {
      throw new Error(
        "[gemini-worker] Không tìm thấy ô nhập liệu đang hiển thị để chèn prompt.",
      );
    }

    await focusGeminiComposer(page, composerLocator, options.signal);

    // Xóa nội dung cũ trực tiếp trong DOM thay vì bringToFront + Meta+a/Backspace OS-level
    // để tránh giật focus và đóng menu trên các tab chạy song song.
    await page
      .evaluate((selector) => {
        const candidates = Array.from(
          document.querySelectorAll<HTMLElement>(selector),
        );
        const editor =
          candidates.find((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          }) ?? candidates[0];
        if (!editor) return;
        editor.focus();
        editor.replaceChildren();
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      }, GEMINI_SELECTORS.composer)
      .catch(() => {});
    await page.waitForTimeout(60);

    let fillSuccess = false;
    if (promptText.length <= 1_500) {
      try {
        await composerLocator.fill(promptText, { timeout: 3_000 });
        fillSuccess = true;
      } catch {
        fillSuccess = false;
      }
    }

    const expectedCompactLen = promptText.replace(/\r?\n/g, "").trim().length;
    const actualLength = fillSuccess
      ? ((await composerLocator.textContent({ timeout: 2_000 }).catch(() => "")) ?? "").trim().length
      : 0;
    if (!fillSuccess || actualLength < expectedCompactLen * 0.9) {
      await page.evaluate(
        ({ selector, text }) => {
          const candidates = Array.from(
            document.querySelectorAll<HTMLElement>(selector),
          );
          const editor =
            candidates.find((el) => {
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            }) ?? candidates[0];
          if (!editor) return;
          editor.focus();
          const fragment = document.createDocumentFragment();
          for (const line of text.split(/\r?\n/)) {
            const p = document.createElement("p");
            if (line.length > 0) {
              p.textContent = line;
            } else {
              p.appendChild(document.createElement("br"));
            }
            fragment.appendChild(p);
          }
          editor.replaceChildren(fragment);
          editor.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              inputType: "insertText",
            }),
          );
          editor.dispatchEvent(new Event("input", { bubbles: true }));
          editor.dispatchEvent(new Event("change", { bubbles: true }));
        },
        { selector: GEMINI_SELECTORS.composer, text: promptText },
      );
      await page.waitForTimeout(250);
    }

    const sendLocator = await this.findVisibleLocator(
      page,
      GEMINI_SELECTORS.sendButton,
    );
    const isSendEnabled = sendLocator
      ? await sendLocator.isEnabled({ timeout: 500 }).catch(() => false)
      : false;
    if (!isSendEnabled) {
      await composerLocator.focus({ timeout: 1_500 }).catch(() => {});
      await page.keyboard.press("Space").catch(() => {});
      await page.keyboard.press("Backspace").catch(() => {});
      await page.waitForTimeout(180);
    }
  }

  protected override async submitPrompt(
    page: Page,
    options: GeminiBrowserRunOptions,
  ): Promise<void> {
    const composerLocator = await this.findVisibleLocator(
      page,
      GEMINI_SELECTORS.composer,
    );
    if (!composerLocator) {
      throw new Error(
        "[gemini-worker] Không tìm thấy composer đang hiển thị để gửi prompt.",
      );
    }

    const submitDeadline = Date.now() + 15_000;
    let attempt = 0;
    let clickAttempted = false;
    let clickOutcome: "none" | "acknowledged" | "timeout" | "error" = "none";
    let trialFailures = 0;
    let lastComposerLength: number | null = null;

    while (Date.now() < submitDeadline) {
      if (options.signal?.aborted) {
        throw new DOMException(
          "Gemini turn aborted during submit",
          "AbortError",
        );
      }
      attempt += 1;

      const stopVisible = await this.findVisibleLocator(
        page,
        GEMINI_SELECTORS.stopButton,
      );
      const composerText = (
        (await composerLocator.textContent({ timeout: 1_500 }).catch(() => "")) ?? ""
      ).trim();
      lastComposerLength = composerText.length;

      if (
        Boolean(stopVisible) ||
        (clickAttempted && composerText.length === 0)
      ) {
        return;
      }

      if (!clickAttempted && composerText.length === 0) {
        throw new Error(
          "[gemini-worker] Composer trống trước khi bấm nút Send.",
        );
      }

      // Một khi đã dispatch click Send, chỉ quan sát postcondition (tránh gửi lặp khi click timeout).
      if (clickAttempted) {
        await page.waitForTimeout(250);
        continue;
      }

      const sendLocator = await this.findVisibleLocator(
        page,
        GEMINI_SELECTORS.sendButton,
      );
      const canClickSend = sendLocator
        ? await sendLocator.isEnabled({ timeout: 300 }).catch(() => false)
        : false;

      if (sendLocator && canClickSend) {
        try {
          await sendLocator.click({
            trial: true,
            timeout: Math.max(1, Math.min(2_000, submitDeadline - Date.now())),
          });
        } catch {
          trialFailures += 1;
          await page.waitForTimeout(200);
          continue;
        }

        if (Date.now() >= submitDeadline) break;
        clickAttempted = true;
        try {
          await sendLocator.click({
            timeout: Math.max(1, Math.min(4_000, submitDeadline - Date.now())),
          });
          clickOutcome = "acknowledged";
        } catch (error) {
          clickOutcome =
            error instanceof Error && error.name === "TimeoutError"
              ? "timeout"
              : "error";
        }
      } else if (attempt >= 2 && attempt % 2 === 0) {
        await composerLocator.focus({ timeout: 1_500 }).catch(() => {});
        await page.keyboard.press("Space").catch(() => {});
        await page.keyboard.press("Backspace").catch(() => {});
      }

      await page.waitForTimeout(300);
    }

    throw new Error(
      `[gemini-worker] Không thể xác nhận prompt đã được gửi trong 15 giây (clickAttempted=${clickAttempted}, clickOutcome=${clickOutcome}, trialFailures=${trialFailures}, composerLength=${lastComposerLength ?? "unreadable"}).`,
    );
  }

  protected override shouldDelayFirstObservation(): boolean {
    return true;
  }

  protected override shouldEmitObservationDelta(
    _observation: GeminiResponseObservation,
    options: GeminiBrowserRunOptions,
  ): boolean {
    return options.streamIncremental === true;
  }

  protected override resolveNextPollDelayMs(
    observation: GeminiResponseObservation,
    defaultDelayMs: number,
    options: GeminiBrowserRunOptions,
  ): number {
    if (options.pollingIntervalMs === undefined && observation.isGenerating) {
      return Math.max(defaultDelayMs, 450);
    }
    return defaultDelayMs;
  }

  protected override shouldEnforceIdleTimeout(
    observation: GeminiResponseObservation,
  ): boolean {
    return !observation.isGenerating;
  }

  protected override resolveGeneratingStallTimeoutMs(
    observation: GeminiResponseObservation,
  ): number | undefined {
    if (!observation.isGenerating) return undefined;
    // Khi nút Stop kẹt nhưng hoàn toàn chưa có ký tự nào -> ngắt sớm sau 60s thay vì treo 300s.
    // Nếu đã có nội dung nhưng đứng im hoàn toàn quá 120s -> ngắt và cứu phần text đã có.
    return observation.text.trim().length === 0 ? 60_000 : 120_000;
  }

  protected override onWaitTimeout(
    _error: BrowserHardTimeoutError | BrowserIdleTimeoutError,
    lastObservation: GeminiResponseObservation | undefined,
  ): GeminiResponseObservation | undefined {
    if (lastObservation?.text.trim()) {
      return { ...lastObservation, timedOut: true };
    }
    return undefined;
  }

  protected override async beforeObserveResponse(
    page: Page,
    baseline: GeminiResponseBaseline,
    options: GeminiBrowserRunOptions,
  ): Promise<void> {
    const state = this.getRuntimeState(page);
    state.attempts += 1;
    const now = Date.now();
    const captureFullWhileGenerating =
      options.streamIncremental === true &&
      now - state.lastStreamSnapshotAt >= 650;
    const status = await this.domObserver.captureStatus(page, baseline, {
      captureFullWhileGenerating,
    });
    if (captureFullWhileGenerating && status.isGenerating && status.hasNewResponse) {
      state.lastStreamSnapshotAt = now;
    }
    state.pendingStatus = status;
  }

  protected override async observeResponse(
    page: Page,
    baseline: GeminiResponseBaseline,
  ): Promise<GeminiResponseObservation> {
    const state = this.getRuntimeState(page);
    const pending = state.pendingStatus;
    if (!pending) {
      throw new Error("Gemini observeResponse missing captured status");
    }
    state.pendingStatus = null;
    return this.domObserver.applyStatus(state, baseline, pending);
  }

  protected override async extractCompletedResponse(
    page: Page,
    context: BrowserCompletionContext<
      GeminiResponseBaseline,
      GeminiResponseObservation
    >,
    options: GeminiBrowserRunOptions,
  ): Promise<string> {
    const copied = await this.clipboardSalvage
      .extractCopiedResponse(page, context.baseline)
      .catch(() => null);
    const domMarkdown = context.observation.text.trim();
    const { rawResponse, source } = selectPreferredGeminiResponse(
      copied,
      domMarkdown,
    );

    const state = this.runtimeStates.get(page);
    console.log(
      `[gemini-worker] [extract] source=${source} len=${rawResponse.length} copiedLen=${copied?.length ?? 0} domLen=${domMarkdown.length} attempts=${state?.attempts ?? 0}`,
    );

    if (!rawResponse) {
      throw new Error(
        "[Gemini] Không nhận được nội dung phản hồi từ Gemini Web.",
      );
    }

    if (options.signal?.aborted) {
      throw new DOMException("Gemini turn aborted", "AbortError");
    }

    return rawResponse;
  }

  protected override async resolveConversationId(
    page: Page,
    options: GeminiBrowserRunOptions,
  ): Promise<string | undefined> {
    const immediateId = parseGeminiConversationId(page.url());
    if (options.retain === false) {
      await this.capabilityPicker.invalidateDocumentCache(page);
      return (
        immediateId ||
        this.retainedConversationIds.get(page) ||
        options.existingConversationId
      );
    }

    const knownId =
      immediateId ||
      this.retainedConversationIds.get(page) ||
      options.existingConversationId;
    const resolved =
      knownId ||
      (await waitForGeminiConversationId(
        page,
        GEMINI_CONVERSATION_ID_WAIT_TIMEOUT_MS,
        options.signal,
      ));

    if (resolved) {
      this.retainedConversationIds.set(page, resolved);
      if (options.conversationKey && !options.signal?.aborted) {
        await this.capabilityPicker.commitDocumentCache(
          page,
          options.conversationKey,
          resolved,
        );
      } else {
        await this.capabilityPicker.invalidateDocumentCache(page);
      }
    } else {
      await this.capabilityPicker.invalidateDocumentCache(page);
      console.warn(
        "[gemini-worker] Gemini did not expose /app/{id} URL yet; keeping launcher tab retained in-session.",
      );
    }
    return resolved;
  }

  protected override async stopGeneration(page: Page): Promise<boolean> {
    const stopBtn = await this.findVisibleLocator(
      page,
      GEMINI_SELECTORS.stopButton,
    );
    if (!stopBtn) return false;
    return await stopBtn
      .click({ timeout: 1_500 })
      .then(() => true)
      .catch(async () => {
        return await stopBtn
          .click({ force: true, timeout: 1_000 })
          .then(() => true)
          .catch(() => false);
      });
  }

  private getRuntimeState(page: Page): GeminiObserverRuntimeState {
    let state = this.runtimeStates.get(page);
    if (!state) {
      state = this.domObserver.createRuntimeState();
      this.runtimeStates.set(page, state);
    }
    return state;
  }

  private async waitForVisibleComposer(
    page: Page,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new DOMException("Gemini turn aborted", "AbortError");
      }
      const visible = await this.findVisibleLocator(
        page,
        GEMINI_SELECTORS.composer,
      );
      if (visible) return;
      await page.waitForTimeout(100);
    }
    throw new Error(
      `[gemini-worker] Không tìm thấy ô nhập liệu Gemini hiển thị sau ${timeoutMs}ms.`,
    );
  }

  private async waitForComposerIdle(page: Page): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const stopBtn = await this.findVisibleLocator(
        page,
        GEMINI_SELECTORS.stopButton,
      );
      if (!stopBtn) return;
      await page.waitForTimeout(250);
    }
  }
}
