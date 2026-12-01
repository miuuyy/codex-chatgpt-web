import type { Page } from "playwright-core";
import { PerformanceTurnContext } from "../web/execution/performance-turn-context";
import {
  clickWithVerifiedCdpFallback,
  type VerifiedClickState,
} from "../web/browser/verified-cdp-click";
import type {
  ChatGptCapabilityTarget,
  ChatGptThinkingEffort,
} from "./model-provider";
import { CHATGPT_SELECTORS } from "./selectors";
import {
  ChatGptCapabilityDocumentCache,
  type ChatGptCapabilityCacheScope,
} from "./capability-document-cache";

const EFFORT_TO_SLIDER_STEP: Record<ChatGptThinkingEffort, number> = {
  none: 0,
  medium: 1,
  high: 2,
};

const DEFAULT_SELECTOR_READY_TIMEOUT_MS = 10_000;
const SELECTOR_READY_POLL_MS = 150;
const MAX_INSTANT_MOCK_POLLS = 5;

export interface ChatGptCapabilityResult {
  readonly modelSelected: boolean;
  readonly effortAdjusted: boolean;
  readonly reason?: string;
}

export interface ChatGptCapabilityEnsureOptions {
  readonly readyTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly cacheScope?: ChatGptCapabilityCacheScope;
}

interface CachedCapabilityState {
  readonly key: string;
}

/**
 * Điều khiển popover Model Switcher & Power/Thinking Slider của ChatGPT Web (`chatgpt.com`).
 */
export class ChatGptCapabilityPicker {
  private readonly appliedByPage = new WeakMap<Page, CachedCapabilityState>();
  private readonly documentCache = new ChatGptCapabilityDocumentCache();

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

  public async ensureCapability(
    page: Page,
    target: ChatGptCapabilityTarget,
    options?: ChatGptCapabilityEnsureOptions,
  ): Promise<boolean> {
    const result = await this.ensureCapabilityDetailed(page, target, options);
    return result.modelSelected && result.effortAdjusted;
  }

  public async ensureCapabilityDetailed(
    page: Page,
    target: ChatGptCapabilityTarget,
    options?: ChatGptCapabilityEnsureOptions,
  ): Promise<ChatGptCapabilityResult> {
    const scope = options?.cacheScope;
    const metrics = PerformanceTurnContext.get(page);
    const readiness = await this.waitForSelectorReady(page, options);
    if (readiness.kind !== "picker") {
      metrics?.setCapabilityCacheOutcome(
        scope ? "miss" : "not-applicable",
        scope ? "picker-unavailable" : "unmanaged",
      );
      if (scope) await this.invalidateDocumentCache(page);
      if (readiness.kind !== "think-only") {
        return {
          modelSelected: false,
          effortAdjusted: false,
          reason: "Không xác minh được Model Switcher hoặc Think Toggle của ChatGPT.",
        };
      }
      if (!target.isAccountDefault) {
        return {
          modelSelected: false,
          effortAdjusted: false,
          reason: `Tài khoản ChatGPT hiện tại không hiển thị Model Switcher để chuyển sang '${target.modelLabel}'.`,
        };
      }
      const effortAdjusted = await this.ensureFreeThinkToggle(page, target.thinkingEffort, options?.signal);
      // Think-only verifies the account-default route and binary thinking state.
      // It does not verify the backend model version or individual medium/high levels.
      return { modelSelected: true, effortAdjusted };
    }

    const trigger = readiness.trigger;
    if (readiness.disabled) {
      metrics?.setCapabilityCacheOutcome(
        scope ? "miss" : "not-applicable",
        scope ? "picker-disabled" : "unmanaged",
      );
      if (scope) await this.invalidateDocumentCache(page);
      return {
        modelSelected: false,
        effortAdjusted: false,
        reason: `Model Switcher của ChatGPT chưa sẵn sàng hoặc đang bị vô hiệu hóa để chuyển sang '${target.modelLabel}'.`,
      };
    }

    const cacheKey = `${target.modelSlug}:${target.thinkingEffort}`;
    const currentEffortAttr = await this.readReasoningEffortAttr(trigger);
    const cached = this.appliedByPage.get(page);
    if (scope) {
      metrics?.setCapabilityCacheOutcome(
        "miss",
        !scope.launcherReused ? "cold-allocation"
          : !scope.existingConversationId ? "missing-conversation"
          : currentEffortAttr !== target.thinkingEffort ? "effort-mismatch"
          : "document-guard-rejected",
      );
      if (
        currentEffortAttr === target.thinkingEffort &&
        await this.documentCache.consume(page, scope, cacheKey, target.thinkingEffort)
      ) {
        if (options?.signal?.aborted) {
          await this.invalidateDocumentCache(page);
          throw new DOMException("ChatGPT capability selection aborted", "AbortError");
        }
        console.debug("[chatgpt-capability] document cache hit; picker skipped");
        metrics?.setCapabilityCacheOutcome("hit");
        return { modelSelected: true, effortAdjusted: true };
      }
      // Never fall back to the instance-local cache for a managed browser turn.
      await this.invalidateDocumentCache(page);
      console.debug("[chatgpt-capability] document cache miss; verifying picker");
      metrics?.setCapabilityCacheArmed(false);
    } else {
      metrics?.setCapabilityCacheOutcome("not-applicable", "unmanaged");
    }
    if (
      !scope &&
      cached &&
      cached.key === cacheKey &&
      currentEffortAttr === target.thinkingEffort
    ) {
      return { modelSelected: true, effortAdjusted: true };
    }

    try {
      await this.openPicker(page, trigger, 2_000, options?.signal);

      const modelOutcome = await this.ensureModelSelected(page, target);
      const effortAdjusted = modelOutcome.selected
        ? await this.ensureThinkingEffort(page, target.thinkingEffort, {
            switchedModel: Boolean(modelOutcome.switchedModel),
            inRadioListView: Boolean(modelOutcome.inRadioListView),
            signal: options?.signal,
          }).catch((error) => {
            if (options?.signal?.aborted) throw error;
            return false;
          })
        : false;

      await this.closePickerMenuIfOpen(page);
      if (modelOutcome.selected && effortAdjusted) {
        const latestEffortAttr = await this.readReasoningEffortAttr(trigger);
        if (scope) {
          // A model switch is not yet independently verified by the current
          // picker implementation. Recheck it on the next turn before caching.
          if (modelOutcome.verifiedModel === true && latestEffortAttr === target.thinkingEffort) {
            const armed = await this.documentCache.arm(page, scope, cacheKey, latestEffortAttr);
            metrics?.setCapabilityCacheArmed(armed);
          }
        } else if (latestEffortAttr === target.thinkingEffort) {
          this.appliedByPage.set(page, {
            key: cacheKey,
          });
        }
      }
      return {
        modelSelected: modelOutcome.selected,
        effortAdjusted,
        ...(modelOutcome.reason ? { reason: modelOutcome.reason } : {}),
      };
    } catch (error) {
      if (scope) await this.invalidateDocumentCache(page);
      await this.closePickerMenuIfOpen(page);
      if (options?.signal?.aborted) {
        throw new DOMException("ChatGPT capability selection aborted", "AbortError");
      }
      if (!(await this.findVisibleTrigger(page)) && await this.hasVisibleThinkToggle(page)) {
        if (!target.isAccountDefault) {
          return {
            modelSelected: false,
            effortAdjusted: false,
            reason: `Không thể mở Model Switcher để chuyển sang '${target.modelLabel}'.`,
          };
        }
        const effortAdjusted = await this.ensureFreeThinkToggle(page, target.thinkingEffort, options?.signal);
        return { modelSelected: true, effortAdjusted };
      }
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[chatgpt-capability] Không thể chuyển model='${target.modelLabel}' effort='${target.thinkingEffort}':`,
        error,
      );
      return {
        modelSelected: false,
        effortAdjusted: false,
        reason: message,
      };
    }
  }

  private async openPicker(
    page: Page,
    trigger: ReturnType<Page["locator"]>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const result = await clickWithVerifiedCdpFallback(page, trigger, {
      timeoutMs,
      fallbackTimeoutMs: 4_000,
      signal,
      verifyPlaywright: () => page.locator(CHATGPT_SELECTORS.openPickerMenu)
        .last()
        .waitFor({ state: "visible", timeout: timeoutMs }),
      readState: () => trigger.evaluate(
        (element, selectors): VerifiedClickState => {
          const visible = (el: Element) => {
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            return rect.width > 0 && rect.height > 0 &&
              style.display !== "none" && style.visibility === "visible";
          };
          const triggers = Array.from(document.querySelectorAll(selectors.trigger))
            .filter(visible);
          if (triggers.length !== 1 || triggers[0] !== element ||
              !element.isConnected) return "unsafe";
          const menus = Array.from(document.querySelectorAll(selectors.menu))
            .filter(visible);
          const expanded = element.getAttribute("aria-expanded");
          if (expanded === "true" && menus.length === 1) {
            const controls = element.getAttribute("aria-controls");
            if (controls && menus[0]?.id !== controls) return "unsafe";
            return "satisfied";
          }
          if (expanded !== "false" || menus.length !== 0 ||
              element.closest(':disabled, [aria-disabled="true"], [inert]')) {
            return "unsafe";
          }
          return "ready";
        },
        {
          trigger: CHATGPT_SELECTORS.modelPickerTrigger,
          menu: CHATGPT_SELECTORS.openPickerMenu,
        },
        { timeout: 1_000 },
      ),
    });
    if (result !== "playwright") {
      console.debug(`[chatgpt-capability] picker open recovered via ${result}`);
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

  private async readReasoningEffortAttr(
    trigger: ReturnType<Page["locator"]>,
  ): Promise<string> {
    if (typeof trigger.getAttribute !== "function") return "";
    return (
      (await trigger.getAttribute("data-selected-reasoning-effort").catch(() => "")) ||
      ""
    )
      .trim()
      .toLowerCase();
  }

  private async isLocatorDisabled(
    locator: ReturnType<Page["locator"]>,
  ): Promise<boolean> {
    const ariaDisabled =
      typeof locator.getAttribute === "function"
        ? await locator.getAttribute("aria-disabled").catch(() => null)
        : null;
    if (ariaDisabled === "true") return true;
    if (typeof locator.isDisabled === "function") {
      return await locator.isDisabled().catch(() => false);
    }
    return false;
  }

  private async findVisibleTrigger(
    page: Page,
  ): Promise<ReturnType<Page["locator"]> | undefined> {
    const loc = page.locator(CHATGPT_SELECTORS.modelPickerTrigger);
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

  private async findReadyThinkToggle(page: Page): Promise<ReturnType<Page["locator"]> | undefined> {
    const buttons = page.locator(CHATGPT_SELECTORS.thinkToggleButton);
    if (typeof buttons.count !== "function") return undefined;
    const count = await buttons.count().catch(() => 0);
    let visible: ReturnType<Page["locator"]> | undefined;
    for (let index = 0; index < count; index += 1) {
      const candidate = buttons.nth(index);
      if (!(await candidate.isVisible().catch(() => false))) continue;
      if (visible) return undefined;
      visible = candidate;
    }
    if (!visible || await this.isLocatorDisabled(visible)) return undefined;
    const pressed = await visible.getAttribute("aria-pressed", { timeout: 1_000 }).catch(() => null);
    return pressed === "true" || pressed === "false" ? visible : undefined;
  }

  private async hasVisibleThinkToggle(page: Page): Promise<boolean> {
    return Boolean(await this.findReadyThinkToggle(page));
  }

  private async waitForSelectorReady(
    page: Page,
    options?: ChatGptCapabilityEnsureOptions,
  ): Promise<
    | { kind: "picker"; trigger: ReturnType<Page["locator"]>; disabled: boolean }
    | { kind: "think-only" }
    | { kind: "none" }
  > {
    const timeoutMs = options?.readyTimeoutMs ?? DEFAULT_SELECTOR_READY_TIMEOUT_MS;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let instantPolls = 0;
    let lastDisabledTrigger: ReturnType<Page["locator"]> | undefined;

    while (true) {
      if (options?.signal?.aborted) {
        throw new DOMException("ChatGPT capability selection aborted", "AbortError");
      }

      const trigger = await this.findVisibleTrigger(page);
      if (trigger) {
        const disabled = await this.isLocatorDisabled(trigger);
        if (!disabled) {
          return { kind: "picker", trigger, disabled: false };
        }
        lastDisabledTrigger = trigger;
      } else if (await this.hasVisibleThinkToggle(page)) {
        return { kind: "think-only" };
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
        kind: "picker",
        trigger: lastDisabledTrigger,
        disabled: await this.isLocatorDisabled(lastDisabledTrigger),
      };
    }

    return { kind: "none" };
  }

  private async ensureModelSelected(
    page: Page,
    target: ChatGptCapabilityTarget,
  ): Promise<{
    selected: boolean;
    switchedModel?: boolean;
    inRadioListView?: boolean;
    verifiedModel?: boolean;
    reason?: string;
  }> {
    const menu = page.locator(CHATGPT_SELECTORS.openPickerMenu).last();

    // Kiểm tra nhanh khi đang ở view simple:
    // Chỉ skip bước mở danh sách radio nếu text model hiện trên toggle thực sự khớp model đích
    // (không dựa vào việc thiếu nút "Reset to default", tránh nhận nhầm khi tài khoản/thread đang ở 5.6).
    const quickMatch = await menu
      .evaluate(
        (menuEl, { toggleSel, radioSel, expectedShort, expectedLabel }) => {
          // The new picker mounts both tracks. Its toggle displays the
          // reasoning effort ("High"), not the selected model name.
          // Read the explicit, unique checked radio before changing views.
          // Opening the model track unnecessarily disables Power, and
          // closing/reopening the menu can preserve that disabled view.
          const checkedRadios = Array.from(
            menuEl.querySelectorAll<HTMLElement>(radioSel),
          ).filter((radio) => radio.getAttribute("aria-checked") === "true");
          const powers = menuEl.querySelectorAll<HTMLElement>(
            '[role="menuitem"][aria-label="Power"]',
          );
          if (checkedRadios.length === 1 && powers.length === 1) {
            const power = powers[0];
            const thumb = power.querySelector('[role="slider"][aria-hidden="true"]');
            const radio = checkedRadios[0];
            const checkedLabel = (radio.innerText || radio.textContent || "")
              .replace(/\s+/g, " ")
              .trim()
              .toLowerCase();
            const expected = expectedLabel.trim().toLowerCase();
            const rect = power.getBoundingClientRect();
            const hit = document.elementFromPoint(
              rect.left + rect.width / 2,
              rect.top + rect.height / 2,
            );
            if (
              thumb &&
              power.isConnected &&
              rect.width > 0 &&
              rect.height > 0 &&
              !power.closest('[aria-hidden="true"], [aria-disabled="true"], [inert], :disabled') &&
              hit && power.contains(hit) &&
              expected &&
              (checkedLabel === expected || checkedLabel.startsWith(`${expected} `))
            ) {
              return true;
            }
          }

          const toggle = menuEl.querySelector<HTMLElement>(toggleSel);
          if (!toggle) return false;
          const firstLine = (toggle.innerText || toggle.textContent || "")
            .trim()
            .split(/\r?\n/)[0]
            ?.trim()
            .toLowerCase();
          if (!firstLine) return false;
          const shortLower = expectedShort.trim().toLowerCase();
          const labelLower = expectedLabel.trim().toLowerCase();
          const strippedGpt = labelLower.replace(/^gpt[- ]?/i, "");
          if (shortLower && firstLine === shortLower) return true;
          if (labelLower && (firstLine === labelLower || (strippedGpt && firstLine === strippedGpt))) {
            return true;
          }
          return false;
        },
        {
          toggleSel: CHATGPT_SELECTORS.modelViewToggle,
          radioSel: CHATGPT_SELECTORS.modelRadioItem,
          expectedShort: target.shortUiVersion ?? "",
          expectedLabel: target.modelLabel,
        },
      )
      .catch(() => false);

    if (quickMatch) {
      return { selected: true, switchedModel: false, inRadioListView: false, verifiedModel: true };
    }

    const viewToggle = menu.locator(CHATGPT_SELECTORS.modelViewToggle).first();
    const radios = menu.locator(CHATGPT_SELECTORS.modelRadioItem);
    let visibleRadio = false;
    const initialRadioCount = await radios.count().catch(() => 0);
    for (let index = 0; index < initialRadioCount; index += 1) {
      if (await radios.nth(index).isVisible().catch(() => false)) {
        visibleRadio = true;
        break;
      }
    }
    if (await viewToggle.isVisible().catch(() => false)) {
      await viewToggle.click({ timeout: 2_500 });
      await this.waitBriefly(page, 180);
    } else if (!visibleRadio) {
      return {
        selected: false,
        reason: `Không tìm thấy danh sách chuyển model trong menu ChatGPT để chọn '${target.modelLabel}'.`,
      };
    }

    await radios.first().waitFor({ state: "visible", timeout: 2_500 }).catch(() => {});

    const normalizedTarget = target.modelLabel.trim().toLowerCase();
    const findMatchedRadio = async (): Promise<{
      matchedIndex: number;
      alreadyChecked: boolean;
      targetRadio: ReturnType<typeof radios.nth> | null;
    }> => {
      const count = await radios.count();
      for (let index = 0; index < count; index += 1) {
        const radio = radios.nth(index);
        const label = ((await radio.innerText().catch(() => "")) || "")
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        if (!label) continue;
        if (label === normalizedTarget || label.startsWith(`${normalizedTarget} `)) {
          return {
            matchedIndex: index,
            alreadyChecked: (await radio.getAttribute("aria-checked").catch(() => "")) === "true",
            targetRadio: radio,
          };
        }
      }
      return { matchedIndex: -1, alreadyChecked: false, targetRadio: null };
    };

    let matched = await findMatchedRadio();
    if (matched.matchedIndex < 0) {
      const legacyTrigger = menu
        .locator('[role="menuitem"]:has-text("Legacy"), [role="menuitem"]:has-text("More models")')
        .first();
      if (await legacyTrigger.isVisible().catch(() => false)) {
        await legacyTrigger.hover().catch(() => {});
        await legacyTrigger.click({ timeout: 1_500 }).catch(() => {});
        await this.waitBriefly(page, 240);
        const activeMenu = page.locator(CHATGPT_SELECTORS.openPickerMenu).last();
        const subRadios = activeMenu.locator(CHATGPT_SELECTORS.modelRadioItem);
        const subCount = await subRadios.count().catch(() => 0);
        for (let index = 0; index < subCount; index += 1) {
          const radio = subRadios.nth(index);
          const label = ((await radio.innerText().catch(() => "")) || "")
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
          if (label === normalizedTarget || label.startsWith(`${normalizedTarget} `)) {
            matched = {
              matchedIndex: index,
              alreadyChecked: (await radio.getAttribute("aria-checked").catch(() => "")) === "true",
              targetRadio: radio,
            };
            break;
          }
        }
      }
    }

    if (matched.matchedIndex < 0 || !matched.targetRadio) {
      console.warn(
        `[chatgpt-capability] Không tìm thấy model '${target.modelLabel}' trong danh sách ChatGPT.`,
      );
      return {
        selected: false,
        reason: `Không tìm thấy model '${target.modelLabel}' trong danh sách ChatGPT.`,
      };
    }

    const { targetRadio, alreadyChecked } = matched;
    if (alreadyChecked) {
      // Không đưa kết quả fuzzy matching vào cache xuyên turn.
      // Ví dụ: "GPT-6.2" chứa "GPT-6" nhưng là hai model khác nhau.
      const actualLabel = ((await targetRadio.innerText().catch(() => "")) || "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
      const verifiedModel = actualLabel === normalizedTarget
        || actualLabel.startsWith(`${normalizedTarget} `);
      return {
        selected: true,
        switchedModel: false,
        inRadioListView: true,
        verifiedModel,
      };
    }

    if (await this.isLocatorDisabled(targetRadio)) {
      return {
        selected: false,
        reason: `Model '${target.modelLabel}' đang bị khóa/vô hiệu hóa trên tài khoản ChatGPT hiện tại.`,
      };
    }

    await targetRadio.click({ timeout: 2_500 });
    // Verify selection after the click instead of assuming it succeeded.
    for (let poll = 0; poll < 5; poll += 1) {
      await this.waitBriefly(page, 100);
      if (!(await menu.isVisible().catch(() => false))) break;
      const actualLabel = ((await targetRadio.innerText({ timeout: 500 }).catch(() => "")) || "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
      const checked = await targetRadio.getAttribute("aria-checked", { timeout: 500 }).catch(() => null);
      if (checked === "true" &&
          (actualLabel === normalizedTarget || actualLabel.startsWith(`${normalizedTarget} `))) {
        return {
          selected: true,
          switchedModel: true,
          inRadioListView: false,
          verifiedModel: true,
        };
      }
    }

    const actualTrigger = await this.findVisibleTrigger(page);
    if (actualTrigger && !(await this.isLocatorDisabled(actualTrigger))) {
      const activeMenu = page.locator(CHATGPT_SELECTORS.openPickerMenu).last();
      if (!(await activeMenu.isVisible().catch(() => false))) {
        await this.openPicker(page, actualTrigger, 2_000);
      }
      const verified = await activeMenu.evaluate(
        (element, { selector, expected }) => {
          const checked = Array.from(element.querySelectorAll<HTMLElement>(selector))
            .filter(radio => radio.getAttribute("aria-checked") === "true");
          if (checked.length !== 1) return false;
          const label = (checked[0].innerText || checked[0].textContent || "")
            .replace(/\s+/g, " ").trim().toLowerCase();
          return label === expected || label.startsWith(`${expected} `);
        },
        { selector: CHATGPT_SELECTORS.modelRadioItem, expected: normalizedTarget },
        { timeout: 1_000 },
      ).catch(() => false);
      if (verified) {
        return {
          selected: true,
          switchedModel: true,
          inRadioListView: false,
          verifiedModel: true,
        };
      }
    }
    return {
      selected: false,
      reason: `Không xác minh được model '${target.modelLabel}' sau khi chuyển model.`,
    };
  }

  private async ensureThinkingEffort(
    page: Page,
    targetEffort: ChatGptThinkingEffort,
    context: { switchedModel: boolean; inRadioListView: boolean; signal?: AbortSignal },
  ): Promise<boolean> {
    const trigger = await this.findVisibleTrigger(page);
    const currentAttr = trigger ? await this.readReasoningEffortAttr(trigger) : "";
    if (!context.switchedModel && currentAttr === targetEffort) {
      return true;
    }

    const menu = page.locator(CHATGPT_SELECTORS.openPickerMenu).last();
    if (!(await menu.isVisible().catch(() => false))) {
      if (currentAttr === targetEffort) {
        return true;
      }
      if (!trigger) return false;
      await this.openPicker(page, trigger, 2_500, context.signal);
      if (!(await menu.isVisible().catch(() => false))) {
        return false;
      }
    }

    const sliderRow = menu.locator(CHATGPT_SELECTORS.reasoningSliderItem).first();
    const sliderThumb = menu.locator(CHATGPT_SELECTORS.reasoningSliderThumb).first();
    const isSliderHidden = async (): Promise<boolean> =>
      (await sliderThumb.isVisible().catch(() => false)) &&
      (await sliderThumb.getAttribute("aria-hidden", { timeout: 1_000 }).catch(() => "true")) === "true";

    // The current ChatGPT UI exposes an aria-hidden visual slider inside
    // the accessible Power menu item. Live probing confirmed that ArrowLeft
    // and ArrowRight work when Power itself owns keyboard focus.
    const adjustPowerControl = async (): Promise<boolean | undefined> => {
      if (!(await isSliderHidden())) return undefined;

      const power = menu.locator('[role="menuitem"][aria-label="Power"]');
      if (await power.count().catch(() => 0) !== 1) return undefined;

      const isReady = (requireFocus: boolean) => power.evaluate(
        (element, requireFocus) => {
          if (!element.isConnected ||
              element.getAttribute("role") !== "menuitem" ||
              element.getAttribute("aria-label") !== "Power" ||
              element.closest('[aria-hidden="true"], [aria-disabled="true"], [inert], :disabled') ||
              !element.closest('[role="menu"][data-state="open"]') ||
              !element.querySelector('[role="slider"]')) {
            return false;
          }
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          if (rect.width <= 0 || rect.height <= 0 ||
              style.visibility !== "visible" || style.display === "none") {
            return false;
          }
          const x = rect.left + rect.width / 2;
          const y = rect.top + rect.height / 2;
          const hit = document.elementFromPoint(x, y);
          return Boolean(hit && element.contains(hit)) &&
            (!requireFocus || (document.hasFocus() && document.activeElement === element));
        },
        requireFocus,
        { timeout: 1_000 },
      ).catch(() => false);

      if (!(await isReady(false))) return undefined;
      if (!trigger) return false;

      context.signal?.throwIfAborted();
      await power.focus({ timeout: 1_500 });

      for (let step = 0; step < 3; step += 1) {
        context.signal?.throwIfAborted();
        const actual = await this.readReasoningEffortAttr(trigger);
        if (actual === targetEffort) return true;
        if (actual !== "none" && actual !== "medium" && actual !== "high") {
          return false;
        }
        if (!(await isReady(true))) return false;

        const actualStep = EFFORT_TO_SLIDER_STEP[actual];
        const targetStep = EFFORT_TO_SLIDER_STEP[targetEffort];
        const direction = actualStep < targetStep ? 1 : -1;
        context.signal?.throwIfAborted();
        await page.keyboard.press(direction === 1 ? "ArrowRight" : "ArrowLeft");

        // Verify the actual provider attribute after each input. Do not
        // repeat a key when its result is missing, unexpected or ambiguous.
        const expected = actualStep + direction;
        let changed = false;
        for (let poll = 0; poll < 4; poll += 1) {
          context.signal?.throwIfAborted();
          await this.waitBriefly(page, 100);
          const updated = await this.readReasoningEffortAttr(trigger);
          if (updated === actual) continue;
          if (updated !== "none" && updated !== "medium" && updated !== "high") {
            return false;
          }
          if (EFFORT_TO_SLIDER_STEP[updated] !== expected) return false;
          changed = true;
          break;
        }
        if (!changed) return false;
      }
      return (await this.readReasoningEffortAttr(trigger)) === targetEffort;
    };

    const initialPowerResult = await adjustPowerControl();
    if (initialPowerResult !== undefined) return initialPowerResult;

    // Legacy model list view may cover the slider. Reopen once, then
    // inspect the active control again instead of assuming visibility.
    if (
      (context.inRadioListView && !(await sliderRow.isVisible().catch(() => false))) ||
      await isSliderHidden()
    ) {
      await this.closePickerMenuIfOpen(page);
      const reopenedTrigger = await this.findVisibleTrigger(page);
      if (reopenedTrigger) {
        context.signal?.throwIfAborted();
        await this.openPicker(page, reopenedTrigger, 2_500, context.signal);
      }
    }

    const reopenedPowerResult = await adjustPowerControl();
    if (reopenedPowerResult !== undefined) return reopenedPowerResult;

    // Never send keyboard or pointer input to the hidden visual slider.
    if (await isSliderHidden()) return false;

    if (!(await sliderRow.isVisible().catch(() => false))) {
      const actualTrigger = await this.findVisibleTrigger(page);
      return Boolean(actualTrigger && await this.readReasoningEffortAttr(actualTrigger) === targetEffort);
    }

    if (!(await sliderThumb.isVisible().catch(() => false))) return false;
    const bounds = await sliderThumb
      .evaluate((el) => ({
        min: Number(el.getAttribute("aria-valuemin") ?? Number.NaN),
        max: Number(el.getAttribute("aria-valuemax") ?? Number.NaN),
        now: Number(el.getAttribute("aria-valuenow") ?? Number.NaN),
      }))
      .catch(() => null);

    const desired = EFFORT_TO_SLIDER_STEP[targetEffort];
    if (!bounds ||
        ![bounds.min, bounds.max, bounds.now].every(Number.isInteger) ||
        bounds.min !== 0 || bounds.max !== 2 ||
        bounds.now < bounds.min || bounds.now > bounds.max) {
      return false;
    }
    const verifyEffort = async (): Promise<boolean> => {
      const actualTrigger = await this.findVisibleTrigger(page);
      const attr = actualTrigger ? await this.readReasoningEffortAttr(actualTrigger) : "";
      return !attr || attr === targetEffort;
    };
    if (bounds.now === desired) return await verifyEffort();

    context.signal?.throwIfAborted();
    if (await this.isLocatorDisabled(sliderThumb)) return false;
    const clicked = await sliderRow.click({ timeout: 2_000 })
      .then(() => true).catch(() => false);
    if (!clicked) return false;
    const readSliderValue = async (): Promise<number> =>
      sliderThumb.getAttribute("aria-valuenow", { timeout: 500 })
        .then(value => value === null || value.trim() === "" ? Number.NaN : Number(value))
        .catch(() => Number.NaN);

    for (let step = 0; step < 5; step += 1) {
      context.signal?.throwIfAborted();
      const nowValue = await readSliderValue();
      if (nowValue === desired) return await verifyEffort();
      if (!Number.isInteger(nowValue) || nowValue < bounds.min || nowValue > bounds.max) return false;
      if (await isSliderHidden()) return false;
      const key = nowValue < desired ? "ArrowRight" : "ArrowLeft";
      await page.keyboard.press(key);
      await this.waitBriefly(page, 90);
      const expected = nowValue + (key === "ArrowRight" ? 1 : -1);
      if (await readSliderValue() !== expected) return false;
    }

    return await readSliderValue() === desired && await verifyEffort();
  }

  private async closePickerMenuIfOpen(page: Page): Promise<void> {
    const menu = page.locator(CHATGPT_SELECTORS.openPickerMenu).first();
    if (await menu.isVisible().catch(() => false)) {
      await page.keyboard.press("Escape").catch(() => {});
      await this.waitBriefly(page, 100);
    }
  }

  private async ensureFreeThinkToggle(
    page: Page,
    targetEffort: ChatGptThinkingEffort,
    signal?: AbortSignal,
  ): Promise<boolean> {
    signal?.throwIfAborted();
    if (await this.findVisibleTrigger(page)) return false;
    const btn = await this.findReadyThinkToggle(page);
    if (!btn) return false;
    const currentPressed = await btn.getAttribute("aria-pressed", { timeout: 1_000 }).catch(() => null);
    if (currentPressed !== "true" && currentPressed !== "false") return false;
    const desiredPressed = targetEffort === "none" ? "false" : "true";
    if (currentPressed === desiredPressed) return true;
    signal?.throwIfAborted();
    await btn.click({ timeout: 2_000 }).catch(() => {});
    // A timed-out click may already have reached the page. Observe only.
    for (let poll = 0; poll < 5; poll += 1) {
      signal?.throwIfAborted();
      await this.waitBriefly(page, 100);
      if (await this.findVisibleTrigger(page)) return false;
      const current = await this.findReadyThinkToggle(page);
      if (!current) continue;
      const updatedPressed = await current.getAttribute("aria-pressed", { timeout: 1_000 }).catch(() => null);
      if (updatedPressed === desiredPressed) return true;
    }
    return false;
  }
}
