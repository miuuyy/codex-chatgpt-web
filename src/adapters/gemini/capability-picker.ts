import type { Locator, Page } from "playwright-core";
import { PerformanceTurnContext } from "../web/execution/performance-turn-context";
import {
  clickWithVerifiedCdpFallback,
  type VerifiedClickState,
} from "../web/browser/verified-cdp-click";
import {
  GeminiCapabilityDocumentCache,
  type GeminiCapabilityCacheScope,
} from "./capability-document-cache";
import { GEMINI_SELECTORS } from "./selectors";
import type {
  GeminiCapabilityTarget,
  GeminiThinkingEffort,
} from "./model-provider";

const EFFORT_LABELS: Record<GeminiThinkingEffort, RegExp> = {
  low: /^(?:low|fast|thấp|nhanh)\b/i,
  medium: /^(?:medium|thinking|trung\s*bình)\b/i,
  high: /^(?:high|pro|cao)\b/i,
};

const DEFAULT_SELECTOR_READY_TIMEOUT_MS = 10_000;
const SELECTOR_READY_POLL_MS = 150;
const MAX_INSTANT_MOCK_POLLS = 5;
const PICKER_READ_TIMEOUT_MS = 1_500;
const THINKING_HOVER_TIMEOUT_MS = 1_000;

export interface GeminiCapabilityResult {
  readonly modelSelected: boolean;
  readonly thinkingSelected: boolean;
  readonly reason?: string;
}

export interface GeminiCapabilityEnsureOptions {
  readonly readyTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly cacheScope?: GeminiCapabilityCacheScope;
}

/**
 * Điều khiển Mode Picker, Thinking level submenu và Temporary Chat trên Gemini Web (`gemini.google.com`).
 */
export class GeminiCapabilityPicker {
  private readonly appliedByPage = new WeakMap<Page, string>();
  private readonly documentCache = new GeminiCapabilityDocumentCache();

  public clearCache(page: Page): void {
    this.appliedByPage.delete(page);
  }

  public async invalidateDocumentCache(page: Page): Promise<void> {
    this.clearCache(page);
    await this.documentCache.clear(page);
  }

  public async commitDocumentCache(
    page: Page,
    conversationKey: string,
    conversationId: string,
  ): Promise<void> {
    const committed = await this.documentCache.commit(page, conversationKey, conversationId);
    PerformanceTurnContext.get(page)?.setCapabilityCacheCommitted(committed);
  }

  /**
   * Bật Temporary Chat (best-effort) cho các lượt ephemeral (`retain: false`)
   * để không lưu rác vào lịch sử hội thoại Gemini.
   */
  public async ensureTemporaryChat(page: Page): Promise<boolean> {
    const alreadyOff = await page
      .locator(GEMINI_SELECTORS.tempChatOffButton)
      .first()
      .isVisible()
      .catch(() => false);
    if (alreadyOff) return true;

    const turnOnBtn = page.locator(GEMINI_SELECTORS.tempChatOnButton).first();
    if (!(await turnOnBtn.isVisible().catch(() => false))) {
      return false;
    }

    await turnOnBtn.click({ timeout: 2_000 }).catch(() => {});
    const confirmed = await page
      .locator(GEMINI_SELECTORS.tempChatOffButton)
      .first()
      .waitFor({ state: "visible", timeout: 2_000 })
      .then(() => true)
      .catch(() => false);
    return confirmed;
  }

  public async ensureCapability(
    page: Page,
    target: GeminiCapabilityTarget,
    options?: GeminiCapabilityEnsureOptions,
  ): Promise<boolean> {
    const result = await this.ensureCapabilityDetailed(page, target, options);
    return result.modelSelected && result.thinkingSelected;
  }

  public async ensureCapabilityDetailed(
    page: Page,
    target: GeminiCapabilityTarget,
    options?: GeminiCapabilityEnsureOptions,
  ): Promise<GeminiCapabilityResult> {
    const scope = options?.cacheScope;
    const metrics = PerformanceTurnContext.get(page);
    const readiness = await this.waitForTriggerReady(page, options);
    if (!readiness.trigger) {
      metrics?.setCapabilityCacheOutcome(
        scope ? "miss" : "not-applicable",
        scope ? "picker-unavailable" : "unmanaged",
      );
      if (scope) {
        await this.invalidateDocumentCache(page);
      } else {
        this.clearCache(page);
      }
      if (target.isAccountDefault && !target.remoteModelId) {
        return { modelSelected: true, thinkingSelected: false };
      }
      return {
        modelSelected: false,
        thinkingSelected: false,
        reason: `Không tìm thấy nút Mode Picker trên giao diện Gemini để chọn '${target.modelLabel || target.modelSlug}'.`,
      };
    }

    if (readiness.disabled) {
      metrics?.setCapabilityCacheOutcome(
        scope ? "miss" : "not-applicable",
        scope ? "picker-disabled" : "unmanaged",
      );
      if (scope) {
        await this.invalidateDocumentCache(page);
      } else {
        this.clearCache(page);
      }
      return {
        modelSelected: false,
        thinkingSelected: false,
        reason: `Mode Picker của Gemini chưa sẵn sàng hoặc đang bị vô hiệu hóa để chọn '${target.modelLabel || target.modelSlug}'.`,
      };
    }

    const cacheKey = `${target.modelSlug}:${target.remoteModelId ?? ""}:${target.thinkingEffort}`;
    const expectedLabel = target.modelLabel || "";
    if (scope) {
      metrics?.setCapabilityCacheOutcome(
        "miss",
        !scope.launcherReused
          ? "cold-allocation"
          : !scope.existingConversationId
            ? "missing-conversation"
            : "document-guard-rejected",
      );
      if (await this.documentCache.consume(page, scope, cacheKey, expectedLabel)) {
        if (options?.signal?.aborted) {
          await this.invalidateDocumentCache(page);
          throw new DOMException("Gemini capability selection aborted", "AbortError");
        }
        console.debug("[gemini-capability] document cache hit; picker skipped");
        metrics?.setCapabilityCacheOutcome("hit");
        return { modelSelected: true, thinkingSelected: true };
      }
      await this.invalidateDocumentCache(page);
      console.debug("[gemini-capability] document cache miss; verifying picker");
      metrics?.setCapabilityCacheArmed(false);
    } else {
      metrics?.setCapabilityCacheOutcome("not-applicable", "unmanaged");
    }

    if (!scope && this.appliedByPage.get(page) === cacheKey) {
      return { modelSelected: true, thinkingSelected: true };
    }

    try {
      await this.openPicker(page, readiness.trigger, 2_500, options?.signal);

      const modelOutcome = await this.ensureModelOrModeSelected(
        page,
        target,
        options?.signal,
      );
      const thinkingSelected = modelOutcome.selected
        ? await this.ensureThinkingLevel(
            page,
            target.thinkingEffort,
            options?.signal,
          ).catch((error) => {
            if (options?.signal?.aborted) throw error;
            return false;
          })
        : false;

      await this.closePickerIfOpen(page);
      if (modelOutcome.selected && thinkingSelected && modelOutcome.verifiedModel) {
        if (scope) {
          const armed = await this.documentCache.arm(page, scope, cacheKey, expectedLabel);
          metrics?.setCapabilityCacheArmed(armed);
        } else {
          this.appliedByPage.set(page, cacheKey);
        }
      } else {
        this.clearCache(page);
      }
      return {
        modelSelected: modelOutcome.selected,
        thinkingSelected,
        ...(modelOutcome.reason ? { reason: modelOutcome.reason } : {}),
      };
    } catch (error) {
      if (scope) {
        await this.invalidateDocumentCache(page);
      } else {
        this.clearCache(page);
      }
      await this.closePickerIfOpen(page);
      if (options?.signal?.aborted) {
        throw new DOMException("Gemini capability selection aborted", "AbortError");
      }
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[gemini-capability] Không thể chuyển model='${target.modelSlug}' effort='${target.thinkingEffort}':`,
        error,
      );
      return {
        modelSelected: false,
        thinkingSelected: false,
        reason: message,
      };
    }
  }

  private async waitBriefly(page: Page, ms: number): Promise<number> {
    if (typeof page.waitForTimeout !== "function") {
      return -1;
    }
    const before = Date.now();
    await page.waitForTimeout(ms);
    return Date.now() - before;
  }

  private async findVisibleTrigger(page: Page): Promise<Locator | undefined> {
    const loc = page.locator(GEMINI_SELECTORS.modePickerTrigger);
    const first = loc.first?.();
    if (first && (await first.isVisible().catch(() => false))) {
      return first;
    }
    if (typeof loc.count === "function") {
      const count = await loc.count().catch(() => 0);
      for (let index = 1; index < count; index += 1) {
        const candidate = loc.nth(index);
        if (await candidate.isVisible().catch(() => false)) {
          return candidate;
        }
      }
    }
    return undefined;
  }

  private async waitForTriggerReady(
    page: Page,
    options?: GeminiCapabilityEnsureOptions,
  ): Promise<{ trigger?: Locator; disabled: boolean }> {
    const timeoutMs = options?.readyTimeoutMs ?? DEFAULT_SELECTOR_READY_TIMEOUT_MS;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let instantPolls = 0;
    let lastDisabledTrigger: Locator | undefined;

    while (true) {
      if (options?.signal?.aborted) {
        throw new DOMException("Gemini capability selection aborted", "AbortError");
      }

      const trigger = await this.findVisibleTrigger(page);
      if (trigger) {
        const disabled = await this.isItemDisabled(trigger);
        if (!disabled) {
          return { trigger, disabled: false };
        }
        lastDisabledTrigger = trigger;
      }

      if (timeoutMs <= 0 || Date.now() >= deadline) {
        break;
      }

      const elapsed = await this.waitBriefly(page, SELECTOR_READY_POLL_MS);
      if (elapsed < 0) {
        break;
      }
      if (elapsed < 15) {
        instantPolls += 1;
        if (instantPolls >= MAX_INSTANT_MOCK_POLLS) {
          break;
        }
      } else {
        instantPolls = 0;
      }
    }

    if (lastDisabledTrigger && (await lastDisabledTrigger.isVisible().catch(() => false))) {
      return {
        trigger: lastDisabledTrigger,
        disabled: await this.isItemDisabled(lastDisabledTrigger),
      };
    }

    return { disabled: false };
  }

  private async openPicker(
    page: Page,
    trigger: Locator,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const menu = page.locator(GEMINI_SELECTORS.modeMenu).first();
    const result = await clickWithVerifiedCdpFallback(page, trigger, {
      timeoutMs,
      fallbackTimeoutMs: 4_000,
      signal,
      verifyPlaywright: () => menu.waitFor({ state: "visible", timeout: timeoutMs }),
      readState: () =>
        trigger.evaluate(
          (element, selectors): VerifiedClickState => {
            const visible = (el: Element) => {
              const rect = el.getBoundingClientRect();
              const style = getComputedStyle(el);
              return (
                rect.width > 0 &&
                rect.height > 0 &&
                style.display !== "none" &&
                style.visibility === "visible"
              );
            };
            const triggers = Array.from(document.querySelectorAll(selectors.trigger)).filter(visible);
            if (triggers.length !== 1 || triggers[0] !== element || !element.isConnected) {
              return "unsafe";
            }
            const menus = Array.from(document.querySelectorAll(selectors.menu)).filter(visible);
            const expanded = element.getAttribute("aria-expanded");
            if (menus.length === 1 && (expanded === null || expanded === "true")) {
              const controls = element.getAttribute("aria-controls");
              if (controls && menus[0]?.id && menus[0].id !== controls) return "unsafe";
              return "satisfied";
            }
            if (
              expanded === "true" ||
              menus.length !== 0 ||
              element.closest(':disabled, [aria-disabled="true"], [inert]')
            ) {
              return "unsafe";
            }
            return "ready";
          },
          {
            trigger: GEMINI_SELECTORS.modePickerTrigger,
            menu: GEMINI_SELECTORS.modeMenu,
          },
          { timeout: 1_000 },
        ),
    });
    if (result !== "playwright") {
      console.debug(`[gemini-capability] picker open recovered via ${result}`);
    }
  }

  private createTimeoutError(message: string): Error {
    const err = new Error(message);
    err.name = "TimeoutError";
    return err;
  }

  private async clickMenuItemWithFallback(
    page: Page,
    item: Locator,
    options: {
      readonly menuSelector: string;
      readonly signal?: AbortSignal;
      readonly expectChecked?: boolean;
    },
  ): Promise<void> {
    const rawMenu = page.locator(options.menuSelector);
    const menu = typeof rawMenu.first === "function" ? rawMenu.first() : rawMenu;
    const canEvaluate = typeof item.evaluate === "function";

    const isSatisfied = async (): Promise<boolean> => {
      const checked =
        typeof item.getAttribute === "function"
          ? await item
              .getAttribute("aria-checked", { timeout: PICKER_READ_TIMEOUT_MS })
              .catch(() => null)
          : null;
      if (checked === "true") return true;
      if (options.expectChecked !== true) {
        const menuVisible = await menu.isVisible().catch(() => false);
        if (!menuVisible) return true;
      }
      return false;
    };

    await clickWithVerifiedCdpFallback(page, item, {
      timeoutMs: 2_000,
      fallbackTimeoutMs: 4_000,
      signal: options.signal,
      verifyPlaywright: async () => {
        if (!canEvaluate) return;
        const deadline = Date.now() + 1_500;
        while (Date.now() < deadline) {
          options.signal?.throwIfAborted();
          if (await isSatisfied()) return;
          const elapsed = await this.waitBriefly(page, 100);
          if (elapsed < 0) return;
        }
        if (!(await isSatisfied())) {
          throw this.createTimeoutError("Gemini menu item postcondition timed out");
        }
      },
      readState: async (): Promise<VerifiedClickState> => {
        if (!canEvaluate) return "satisfied";
        return await item.evaluate(
          (element, selectors): VerifiedClickState => {
            const visible = (el: Element) => {
              const rect = el.getBoundingClientRect();
              const style = getComputedStyle(el);
              return (
                rect.width > 0 &&
                rect.height > 0 &&
                style.display !== "none" &&
                style.visibility === "visible"
              );
            };
            const menus = Array.from(document.querySelectorAll(selectors.menu)).filter(visible);
            if (element.getAttribute("aria-checked") === "true") {
              return "satisfied";
            }
            if (!selectors.expectChecked && menus.length === 0) {
              return "satisfied";
            }
            if (
              !element.isConnected ||
              !visible(element) ||
              menus.length !== 1 ||
              element.closest(':disabled, [aria-disabled="true"], [inert]')
            ) {
              return "unsafe";
            }
            return "ready";
          },
          {
            menu: options.menuSelector,
            expectChecked: options.expectChecked === true,
          },
          { timeout: 1_000 },
        );
      },
    });
  }

  private async isItemDisabled(item: Locator): Promise<boolean> {
    if (typeof item.getAttribute === "function") {
      const ariaDisabled = await item
        .getAttribute("aria-disabled", { timeout: PICKER_READ_TIMEOUT_MS })
        .catch(() => null);
      if (ariaDisabled === "true") return true;
      const disabledAttr = await item
        .getAttribute("disabled", { timeout: PICKER_READ_TIMEOUT_MS })
        .catch(() => null);
      if (disabledAttr !== null && disabledAttr !== "false") return true;
    }
    if (typeof item.isDisabled === "function") {
      return await item.isDisabled({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => false);
    }
    return false;
  }

  private async ensureModelOrModeSelected(
    page: Page,
    target: GeminiCapabilityTarget,
    signal?: AbortSignal,
  ): Promise<{ selected: boolean; verifiedModel: boolean; reason?: string }> {
    const menu = page.locator(GEMINI_SELECTORS.modeMenu).first();
    const hasThinkingSubmenu = await menu
      .locator(GEMINI_SELECTORS.thinkingLevelTrigger)
      .first()
      .isVisible()
      .catch(() => false);

    // Nếu dùng slug mặc định `gemini` trên giao diện có submenu Thinking level (vd 4 Hydrogen / 4 Neon),
    // giữ model hiện tại (trừ khi đang đứng ở "Auto" không có submenu Thinking level) và để bước Thinking level chỉnh độ sâu.
    if (
      target.isAccountDefault &&
      !target.remoteModelId &&
      !target.modelLabel &&
      hasThinkingSubmenu
    ) {
      return { selected: true, verifiedModel: true };
    }

    const items = menu.locator(GEMINI_SELECTORS.modeRadioItem);
    const count = await items.count();
    if (count === 0) {
      if (target.isAccountDefault && !target.remoteModelId) {
        return { selected: true, verifiedModel: true };
      }
      return {
        selected: false,
        verifiedModel: false,
        reason: "Menu Mode Picker của Gemini không có lựa chọn model nào.",
      };
    }

    // Nếu có remoteModelId (data-mode-id từ Auto-Discovery), ưu tiên khớp chính xác.
    if (target.remoteModelId) {
      const byId = menu
        .locator(`gem-menu-item[data-mode-id="${target.remoteModelId}"]`)
        .first();
      if (await byId.isVisible().catch(() => false)) {
        const checked = await byId
          .getAttribute("aria-checked", { timeout: PICKER_READ_TIMEOUT_MS })
          .catch(() => "");
        if (checked !== "true") {
          if (await this.isItemDisabled(byId)) {
            return {
              selected: false,
              verifiedModel: false,
              reason: `Model '${target.modelLabel || target.modelSlug}' đang bị khóa/vô hiệu hóa trên tài khoản Gemini.`,
            };
          }
          await this.clickMenuItemWithFallback(page, byId, {
            menuSelector: GEMINI_SELECTORS.modeMenu,
            signal,
          });
          await this.waitBriefly(page, 250);
          await this.reopenMenuIfClosed(page, signal);
        }
        return { selected: true, verifiedModel: true };
      }
    }

    // Nếu có modelLabel cụ thể (vd "4 Neon", "4 Hydrogen", "Deeper analysis", "Pro")
    const normalizedLabel = target.modelLabel?.trim().toLowerCase();
    if (normalizedLabel) {
      for (let i = 0; i < count; i += 1) {
        const item = items.nth(i);
        const text = ((await item.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        if (text.includes(normalizedLabel)) {
          const checked = await item
            .getAttribute("aria-checked", { timeout: PICKER_READ_TIMEOUT_MS })
            .catch(() => "");
          if (checked !== "true") {
            if (await this.isItemDisabled(item)) {
              return {
                selected: false,
                verifiedModel: false,
                reason: `Model '${target.modelLabel}' đang bị khóa/vô hiệu hóa trên tài khoản Gemini.`,
              };
            }
            await this.clickMenuItemWithFallback(page, item, {
              menuSelector: GEMINI_SELECTORS.modeMenu,
              signal,
            });
            await this.waitBriefly(page, 250);
            await this.reopenMenuIfClosed(page, signal);
          }
          return { selected: true, verifiedModel: true };
        }
      }
    }

    // Fallback UI Gemini dạng Fast / Thinking / Pro (không có submenu thinking_level)
    if (!hasThinkingSubmenu) {
      const effortRegex = EFFORT_LABELS[target.thinkingEffort];
      for (let i = 0; i < count; i += 1) {
        const item = items.nth(i);
        const text = ((await item.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || "")
          .replace(/\s+/g, " ")
          .trim();
        if (effortRegex.test(text)) {
          const checked = await item
            .getAttribute("aria-checked", { timeout: PICKER_READ_TIMEOUT_MS })
            .catch(() => "");
          if (checked !== "true") {
            if (await this.isItemDisabled(item)) {
              return {
                selected: false,
                verifiedModel: false,
                reason: `Chế độ '${text}' đang bị khóa/vô hiệu hóa trên tài khoản Gemini.`,
              };
            }
            await this.clickMenuItemWithFallback(page, item, {
              menuSelector: GEMINI_SELECTORS.modeMenu,
              signal,
            });
            await this.waitBriefly(page, 250);
          }
          return { selected: true, verifiedModel: true };
        }
      }
    }

    return {
      selected: false,
      verifiedModel: false,
      reason: `Không tìm thấy model '${target.modelLabel || target.modelSlug}' trong menu Gemini Web.`,
    };
  }

  private async ensureThinkingLevel(
    page: Page,
    effort: GeminiThinkingEffort,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const menu = page.locator(GEMINI_SELECTORS.modeMenu).first();
    if (!(await menu.isVisible().catch(() => false))) {
      await this.reopenMenuIfClosed(page, signal);
    }
    const thinkingTrigger = menu
      .locator(GEMINI_SELECTORS.thinkingLevelTrigger)
      .first();
    if (!(await thinkingTrigger.isVisible().catch(() => false))) {
      return true;
    }

    const submenuId = await thinkingTrigger
      .getAttribute("aria-controls", { timeout: PICKER_READ_TIMEOUT_MS })
      .catch(() => null);
    if (await menu.isVisible().catch(() => false)) {
      await thinkingTrigger.hover({ timeout: THINKING_HOVER_TIMEOUT_MS }).catch(() => {});
      await this.waitBriefly(page, 220);
    }

    const submenuSelector = submenuId
      ? `#${submenuId}`
      : ".submenu-container gem-menu";
    const submenu = submenuId
      ? page.locator(`#${submenuId}`)
      : page.locator(".submenu-container gem-menu").last();

    if (!(await submenu.isVisible().catch(() => false))) {
      await clickWithVerifiedCdpFallback(page, thinkingTrigger, {
        timeoutMs: 1_500,
        fallbackTimeoutMs: 3_000,
        signal,
        verifyPlaywright: () => submenu.waitFor({ state: "visible", timeout: 1_500 }),
        readState: () =>
          thinkingTrigger.evaluate(
            (element, subSel): VerifiedClickState => {
              const visible = (el: Element) => {
                const rect = el.getBoundingClientRect();
                const style = getComputedStyle(el);
                return (
                  rect.width > 0 &&
                  rect.height > 0 &&
                  style.display !== "none" &&
                  style.visibility === "visible"
                );
              };
              const sub = Array.from(document.querySelectorAll(subSel)).find(visible);
              if (sub) return "satisfied";
              if (
                !element.isConnected ||
                !visible(element) ||
                element.closest(':disabled, [aria-disabled="true"], [inert]')
              ) {
                return "unsafe";
              }
              return "ready";
            },
            submenuSelector,
            { timeout: 1_000 },
          ),
      }).catch(() => {});
      await this.waitBriefly(page, 180);
    }

    if (!(await submenu.isVisible().catch(() => false))) {
      return false;
    }

    const subItems = submenu.locator('gem-menu-item[role="menuitemradio"]');
    const subCount = await subItems.count();
    const matcher = EFFORT_LABELS[effort];
    for (let i = 0; i < subCount; i += 1) {
      const item = subItems.nth(i);
      const text = ((await item.innerText({ timeout: PICKER_READ_TIMEOUT_MS }).catch(() => "")) || "")
        .replace(/\s+/g, " ")
        .trim();
      if (!matcher.test(text)) continue;

      const checked = await item
        .getAttribute("aria-checked", { timeout: PICKER_READ_TIMEOUT_MS })
        .catch(() => "");
      if (checked !== "true") {
        if (await this.isItemDisabled(item)) {
          return false;
        }
        await this.clickMenuItemWithFallback(page, item, {
          menuSelector: submenuSelector,
          signal,
        });
        await this.waitBriefly(page, 200);
      }
      return true;
    }

    return false;
  }

  private async reopenMenuIfClosed(page: Page, signal?: AbortSignal): Promise<void> {
    const menu = page.locator(GEMINI_SELECTORS.modeMenu).first();
    if (await menu.isVisible().catch(() => false)) return;
    const trigger = await this.findVisibleTrigger(page);
    if (trigger && !(await this.isItemDisabled(trigger))) {
      await this.openPicker(page, trigger, 2_000, signal).catch(() => {});
    }
  }

  private async closePickerIfOpen(page: Page): Promise<void> {
    const menu = page.locator(GEMINI_SELECTORS.modeMenu).first();
    if (await menu.isVisible().catch(() => false)) {
      await page.keyboard.press("Escape").catch(() => {});
      await this.waitBriefly(page, 120);
    }
  }
}
