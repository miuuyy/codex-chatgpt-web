import type { Locator, Page } from "playwright-core";
import { ModelConfigStore } from "../../models/model-config-store";
import { clickResilient } from "./ai-studio-human-timing";
import {
  AiStudioModelProvider,
  type AiStudioModelRouteDefinition,
  type AiStudioThinkingLevel,
} from "./model-provider";

export interface AiStudioCapabilityTarget {
  readonly modelSlug: string;
  readonly remoteModelId: string;
  readonly displayName: string;
  readonly thinkingLevel: AiStudioThinkingLevel;
}

export interface AiStudioCapabilityResult {
  readonly modelSelected: boolean;
  readonly thinkingSelected: boolean;
  readonly toolsDisabled?: boolean;
  readonly disabledTools?: readonly string[];
  readonly reason?: string;
}

export interface AiStudioToolToggleSpec {
  readonly key: string;
  readonly label: string;
  readonly selectors: readonly string[];
}

export interface AiStudioToolsDisableResult {
  readonly toolsPanelFound: boolean;
  readonly checkedCount: number;
  readonly disabledTools: readonly string[];
  readonly skippedDisabledTools: readonly string[];
  readonly failedTools: readonly string[];
}

export const AI_STUDIO_DEFAULT_DISABLED_TOOLS: readonly AiStudioToolToggleSpec[] = [
  {
    key: "structured_outputs",
    label: "Structured outputs",
    selectors: [
      '[data-test-id="structuredOutputTooltip"] button[role="switch"]',
      ".structured-output-toggle button[role=\"switch\"]",
      'button[role="switch"][aria-label="Structured outputs"]',
    ],
  },
  {
    key: "code_execution",
    label: "Code execution",
    selectors: [
      '[data-test-id="codeExecutionTooltip"] button[role="switch"]',
      ".code-execution-toggle button[role=\"switch\"]",
      'button[role="switch"][aria-label="Code execution"]',
    ],
  },
  {
    key: "function_calling",
    label: "Function calling",
    selectors: [
      '[data-test-id="functionCallingTooltip"] button[role="switch"]',
      ".function-calling-toggle button[role=\"switch\"]",
      'button[role="switch"][aria-label="Function calling"]',
    ],
  },
  {
    key: "grounding_google_search",
    label: "Grounding with Google Search",
    selectors: [
      '[data-test-id="searchAsAToolTooltip"] button[role="switch"]',
      ".search-as-a-tool-toggle button[role=\"switch\"]",
      'button[role="switch"][aria-label="Grounding with Google Search"]',
    ],
  },
  {
    key: "url_context",
    label: "URL context",
    selectors: [
      '[data-test-id="browseAsAToolTooltip"] button[role="switch"]',
      'ms-browse-as-a-tool button[role="switch"]',
      'button[role="switch"][aria-label="Browse the url context"]',
    ],
  },
] as const;

const TOOLS_EXPAND_BUTTON_SELECTOR = 'button[aria-label="Expand or collapse tools"]';
const TOOLS_GROUP_HEADER_SELECTOR =
  '.settings-group-header:has(button[aria-label="Expand or collapse tools"]), .settings-group-header:has(.group-title:text-is("Tools"))';
const RUN_SETTINGS_TOGGLE_SELECTORS = [
  'button[aria-label="Toggle run settings"]',
  'button[aria-label="Open run settings"]',
  'button[aria-label="Run settings"]',
] as const;

const MODEL_SELECTOR_TRIGGERS = [
  "ms-model-selector button.model-selector-card",
  "button.model-selector-card",
  "ms-model-selector button",
] as const;

const MODEL_CAROUSEL_OPTIONS = [
  "ms-model-carousel .model-options-container button.content-button",
  "ms-model-carousel button.content-button",
  ".cdk-overlay-pane .model-list-container button.content-button",
  "ms-model-selector-modal [data-model-id]",
  '[role="listbox"] [role="option"]',
].join(", ");

const THINKING_LEVEL_SELECT =
  'mat-select[role="combobox"][aria-label="Thinking Level"], #mat-select-0[aria-label="Thinking Level"]';
const SELECT_OPTION_SELECTOR =
  '.mat-mdc-select-panel [role="option"], [role="listbox"] [role="option"]';

function normalizeToken(value?: string): string {
  return (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

function normalizeRemoteId(value?: string): string {
  return (value ?? "")
    .trim()
    .replace(/^models\//i, "")
    .replace(/^ai-studio\//i, "")
    .toLowerCase();
}

/**
 * Điều khiển bộ chọn Model (`ms-model-selector`) và Thinking Level trên Google AI Studio
 * để cho phép đổi model ngay trên URL `/prompts/{id}` đang mở (fail-closed khi đổi model thất bại).
 */
export class AiStudioCapabilityPicker {
  private readonly appliedByPage = new WeakMap<Page, string>();
  private readonly toolsDisabledPages = new WeakSet<Page>();

  public clearCache(page: Page): void {
    this.appliedByPage.delete(page);
    this.toolsDisabledPages.delete(page);
  }

  public resolveTarget(
    modelId = "ai-studio/gemini-4-hydrogen",
    requestedEffort?: string,
  ): AiStudioCapabilityTarget {
    const provider = AiStudioModelProvider.getInstance();
    const resolved =
      (ModelConfigStore.getInstance().findResolvedRoute(
        provider,
        modelId,
      ) as AiStudioModelRouteDefinition | undefined) ??
      provider.findRoute(modelId);
    const cleanModel = normalizeRemoteId(
      resolved?.remoteModelId || modelId || "gemini-4-hydrogen",
    );
    const displayName = resolved?.displayName || cleanModel;
    const thinkingLevel = provider.resolveThinkingLevel(modelId, requestedEffort);
    return {
      modelSlug: resolved?.slug || (modelId.startsWith("ai-studio/") ? modelId : `ai-studio/${cleanModel}`),
      remoteModelId: cleanModel,
      displayName,
      thinkingLevel,
    };
  }

  public async ensureCapabilityDetailed(
    page: Page,
    target: AiStudioCapabilityTarget,
  ): Promise<AiStudioCapabilityResult> {
    const cacheKey = `${target.remoteModelId}:${target.thinkingLevel}`;
    const alreadyActiveModel = await this.isModelAlreadyActive(page, target);
    if (this.appliedByPage.get(page) === cacheKey && alreadyActiveModel) {
      if (this.toolsDisabledPages.has(page)) {
        return { modelSelected: true, thinkingSelected: true, toolsDisabled: true };
      }
      const toolsOutcome = await this.ensureToolsDisabled(page).catch(() => undefined);
      return {
        modelSelected: true,
        thinkingSelected: true,
        toolsDisabled: Boolean(toolsOutcome && toolsOutcome.failedTools.length === 0),
        ...(toolsOutcome && toolsOutcome.disabledTools.length > 0
          ? { disabledTools: toolsOutcome.disabledTools }
          : {}),
      };
    }

    const modelOutcome = alreadyActiveModel
      ? { selected: true }
      : await this.ensureModelSelected(page, target);

    if (!modelOutcome.selected) {
      return {
        modelSelected: false,
        thinkingSelected: false,
        reason: modelOutcome.reason,
      };
    }

    if (!alreadyActiveModel) {
      // Đổi model trên AI Studio có thể reset các tool toggles mặc định về trạng thái bật.
      this.toolsDisabledPages.delete(page);
    }

    const thinkingSelected = await this.ensureThinkingLevel(
      page,
      target.thinkingLevel,
    ).catch(() => false);

    const toolsOutcome = this.toolsDisabledPages.has(page)
      ? undefined
      : await this.ensureToolsDisabled(page).catch(() => undefined);

    if (thinkingSelected) {
      this.appliedByPage.set(page, cacheKey);
    }
    return {
      modelSelected: true,
      thinkingSelected,
      toolsDisabled: Boolean(
        this.toolsDisabledPages.has(page) ||
          (toolsOutcome && toolsOutcome.failedTools.length === 0),
      ),
      ...(toolsOutcome && toolsOutcome.disabledTools.length > 0
        ? { disabledTools: toolsOutcome.disabledTools }
        : {}),
    };
  }

  private async isModelAlreadyActive(
    page: Page,
    target: AiStudioCapabilityTarget,
  ): Promise<boolean> {
    const currentUrl = typeof page.url === "function" ? page.url() : "";
    if (currentUrl) {
      try {
        const parsed = new URL(currentUrl);
        const urlModel = normalizeRemoteId(parsed.searchParams.get("model") || undefined);
        if (urlModel && urlModel === target.remoteModelId) {
          return true;
        }
      } catch {
        // Bỏ qua URL không hợp lệ
      }
    }

    if (typeof page.evaluate !== "function") return false;
    return await page
      .evaluate(
        ({ targetId, targetName }) => {
          const cards = Array.from(
            document.querySelectorAll<HTMLElement>(
              "ms-model-selector button.model-selector-card, button.model-selector-card",
            ),
          );
          const card = cards.find((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          });
          if (!card) return false;
          const attrId = (
            card.getAttribute("data-model-id") ||
            card.getAttribute("data-value") ||
            ""
          )
            .replace(/^models\//i, "")
            .trim()
            .toLowerCase();
          if (attrId && attrId === targetId) return true;
          const text = (card.innerText || card.textContent || "")
            .replace(/\s+/g, " ")
            .trim()
            .toLowerCase();
          if (!text) return false;
          if (targetId && text.includes(targetId)) return true;
          return Boolean(targetName) && text.includes(targetName);
        },
        {
          targetId: target.remoteModelId,
          targetName: normalizeToken(target.displayName),
        },
      )
      .catch(() => false);
  }

  private async findVisibleTrigger(page: Page) {
    if (typeof page.locator !== "function") return undefined;
    for (const selector of MODEL_SELECTOR_TRIGGERS) {
      const loc = page.locator(selector).first();
      if (await loc.isVisible().catch(() => false)) {
        return loc;
      }
    }
    return undefined;
  }

  private async ensureModelSelected(
    page: Page,
    target: AiStudioCapabilityTarget,
  ): Promise<{ selected: boolean; reason?: string }> {
    const trigger = await this.findVisibleTrigger(page);
    if (!trigger) {
      return {
        selected: false,
        reason: `Không tìm thấy bộ chọn model (ms-model-selector) trên Google AI Studio để chuyển sang '${target.displayName}'.`,
      };
    }

    let openedPanel = false;
    try {
      await trigger.click({ timeout: 3_000 });
      openedPanel = true;
      await page
        .locator("ms-model-carousel, .cdk-overlay-pane .model-categories-container, ms-model-selector-modal")
        .first()
        .waitFor({ state: "visible", timeout: 5_000 })
        .catch(() => {});

      const allChip = page
        .locator(".model-categories-container button.ms-button-filter-chip")
        .filter({ hasText: /^All$/i })
        .first();
      const geminiChip = page
        .locator(".model-categories-container button.ms-button-filter-chip")
        .filter({ hasText: /^Gemini$/i })
        .first();
      if (await allChip.isVisible().catch(() => false)) {
        await allChip.click({ timeout: 2_000 }).catch(() => {});
        await page.waitForTimeout(200);
      } else if (await geminiChip.isVisible().catch(() => false)) {
        await geminiChip.click({ timeout: 2_000 }).catch(() => {});
        await page.waitForTimeout(200);
      }

      const options = page.locator(MODEL_CAROUSEL_OPTIONS);
      await options.first().waitFor({ state: "visible", timeout: 4_000 }).catch(() => {});
      const count = await options.count().catch(() => 0);
      if (count === 0) {
        return {
          selected: false,
          reason: "Không đọc được danh sách model trong panel chọn model của Google AI Studio.",
        };
      }

      const targetId = target.remoteModelId;
      const targetName = normalizeToken(target.displayName);
      let matchedIndex = -1;
      let fallbackNameIndex = -1;

      for (let index = 0; index < count; index += 1) {
        const opt = options.nth(index);
        if (!(await opt.isVisible().catch(() => false))) continue;
        const attrId = normalizeRemoteId(
          (await opt.getAttribute("data-model-id").catch(() => null)) ||
            (await opt.getAttribute("data-value").catch(() => null)) ||
            undefined,
        );
        const text = normalizeToken(await opt.innerText().catch(() => ""));
        if (attrId && attrId === targetId) {
          matchedIndex = index;
          break;
        }
        if (targetId && text.includes(targetId)) {
          matchedIndex = index;
          break;
        }
        if (
          fallbackNameIndex < 0 &&
          targetName &&
          (text === targetName || text.startsWith(`${targetName} `) || text.includes(targetName))
        ) {
          fallbackNameIndex = index;
        }
      }

      const chosenIndex = matchedIndex >= 0 ? matchedIndex : fallbackNameIndex;
      if (chosenIndex < 0) {
        return {
          selected: false,
          reason: `Không tìm thấy model '${target.displayName}' (${target.remoteModelId}) trong danh sách AI Studio.`,
        };
      }

      const chosen = options.nth(chosenIndex);
      const ariaDisabled = await chosen.getAttribute("aria-disabled").catch(() => null);
      const disabled = ariaDisabled === "true" || (await chosen.isDisabled().catch(() => false));
      if (disabled) {
        return {
          selected: false,
          reason: `Model '${target.displayName}' (${target.remoteModelId}) đang bị khóa/vô hiệu hóa trên AI Studio.`,
        };
      }

      await chosen.click({ timeout: 3_000 });
      openedPanel = false;
      await page.waitForTimeout(300);

      const confirmed = await this.isModelAlreadyActive(page, target);
      if (!confirmed) {
        await page.waitForTimeout(350);
      }
      return { selected: true };
    } catch (error) {
      return {
        selected: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (openedPanel) {
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(100);
      }
    }
  }

  public async ensureThinkingLevel(
    page: Page,
    targetLevel: AiStudioThinkingLevel,
  ): Promise<boolean> {
    if (typeof page.locator !== "function") return true;
    const select = page.locator(THINKING_LEVEL_SELECT).first();
    if (!(await select.isVisible().catch(() => false))) return true;

    const currentText = ((await select.innerText().catch(() => "")) || "").trim().toLowerCase();
    const firstLine = currentText.split(/\r?\n/)[0]?.trim() || "";
    if (currentText === targetLevel.toLowerCase() || firstLine === targetLevel.toLowerCase()) {
      return true;
    }

    await select.click({ timeout: 3_000 });
    await page.waitForTimeout(240);
    const options = page.locator(SELECT_OPTION_SELECTOR);
    await options.first().waitFor({ state: "visible", timeout: 3_000 });
    const count = await options.count();
    for (let i = 0; i < count; i += 1) {
      const opt = options.nth(i);
      const label = ((await opt.innerText().catch(() => "")) || "").trim();
      if (label.toLowerCase() === targetLevel.toLowerCase()) {
        await opt.click({ timeout: 2_000 });
        await page.waitForTimeout(260);
        return true;
      }
    }
    await page.keyboard.press("Escape").catch(() => {});
    return false;
  }

  /**
   * Đảm bảo 5 tool mặc định trong nhóm Tools (`Structured outputs`, `Code execution`,
   * `Function calling`, `Grounding with Google Search`, `URL context`) đều ở trạng thái TẮT
   * khi vào trang lần đầu hoặc sau khi điều hướng / đổi model.
   */
  public async ensureToolsDisabled(
    page: Page,
    tools: readonly AiStudioToolToggleSpec[] = AI_STUDIO_DEFAULT_DISABLED_TOOLS,
  ): Promise<AiStudioToolsDisableResult> {
    if (typeof page.locator !== "function") {
      return {
        toolsPanelFound: false,
        checkedCount: 0,
        disabledTools: [],
        skippedDisabledTools: [],
        failedTools: [],
      };
    }

    await this.ensureToolsSectionVisible(page);

    let checkedCount = 0;
    const disabledTools: string[] = [];
    const skippedDisabledTools: string[] = [];
    const failedTools: string[] = [];

    for (const tool of tools) {
      const switchLoc = await this.findVisibleSwitch(page, tool.selectors);
      if (!switchLoc) continue;
      checkedCount += 1;

      const isDisabled = await this.isSwitchControlDisabled(switchLoc);
      if (isDisabled) {
        skippedDisabledTools.push(tool.label);
        continue;
      }

      const checkedBefore = await this.isSwitchChecked(switchLoc);
      if (!checkedBefore) continue;

      let turnedOff = await this.clickToolSwitchOff(page, switchLoc);
      if (!turnedOff) {
        // Thử lại 1 lần nếu Angular Material vừa kịp nhận focus nhưng chưa đổi trạng thái
        turnedOff = await this.clickToolSwitchOff(page, switchLoc);
      }
      if (turnedOff) {
        disabledTools.push(tool.label);
      } else {
        failedTools.push(tool.label);
      }
    }

    const toolsPanelFound = checkedCount > 0;
    if (toolsPanelFound && failedTools.length === 0) {
      this.toolsDisabledPages.add(page);
    }

    return {
      toolsPanelFound,
      checkedCount,
      disabledTools,
      skippedDisabledTools,
      failedTools,
    };
  }

  private async ensureToolsSectionVisible(page: Page): Promise<void> {
    const hasAnyVisibleSwitch = await this.hasAnyVisibleToolSwitch(page);
    if (hasAnyVisibleSwitch) return;

    const expandBtn = page.locator(TOOLS_EXPAND_BUTTON_SELECTOR).first();
    const headerLoc = page.locator(TOOLS_GROUP_HEADER_SELECTOR).first();
    const expandVisible = await expandBtn.isVisible().catch(() => false);
    if (!expandVisible) {
      // Trên viewport hẹp, sidebar Run settings có thể đang đóng trong drawer
      for (const toggleSel of RUN_SETTINGS_TOGGLE_SELECTORS) {
        const panelToggle = page.locator(toggleSel).first();
        if (await panelToggle.isVisible().catch(() => false)) {
          await this.clickLocatorSafely(panelToggle);
          await page.waitForTimeout?.(220);
          break;
        }
      }
    }

    if (await expandBtn.isVisible().catch(() => false)) {
      const headerClass =
        (await headerLoc.getAttribute?.("class").catch(() => null)) ?? "";
      const isCollapsed =
        !headerClass.includes("expanded") || !(await this.hasAnyVisibleToolSwitch(page));
      if (isCollapsed) {
        await this.clickLocatorSafely(expandBtn);
        await page.waitForTimeout?.(180);
      }
    }
  }

  private async hasAnyVisibleToolSwitch(page: Page): Promise<boolean> {
    for (const tool of AI_STUDIO_DEFAULT_DISABLED_TOOLS) {
      if (await this.findVisibleSwitch(page, tool.selectors)) {
        return true;
      }
    }
    return false;
  }

  private async findVisibleSwitch(
    page: Page,
    selectors: readonly string[],
  ): Promise<Locator | undefined> {
    for (const selector of selectors) {
      const loc = page.locator(selector).first();
      if (await loc.isVisible().catch(() => false)) {
        return loc;
      }
    }
    return undefined;
  }

  private async isSwitchControlDisabled(switchLoc: Locator): Promise<boolean> {
    const ariaDisabled = await switchLoc
      .getAttribute?.("aria-disabled")
      .catch(() => null);
    if (ariaDisabled === "true") return true;
    return await switchLoc.isDisabled?.().catch(() => false) ?? false;
  }

  private async isSwitchChecked(switchLoc: Locator): Promise<boolean> {
    const ariaChecked = await switchLoc
      .getAttribute?.("aria-checked")
      .catch(() => null);
    if (ariaChecked === "true") return true;
    if (ariaChecked === "false") return false;
    const className =
      (await switchLoc.getAttribute?.("class").catch(() => null)) ?? "";
    return (
      className.includes("mdc-switch--selected") ||
      className.includes("mat-mdc-slide-toggle-checked")
    );
  }

  private async clickToolSwitchOff(
    page: Page,
    switchLoc: Locator,
  ): Promise<boolean> {
    await this.clickLocatorSafely(switchLoc);
    await page.waitForTimeout?.(140);
    return !(await this.isSwitchChecked(switchLoc));
  }

  private async clickLocatorSafely(locator: Locator): Promise<void> {
    const maybeWithPage = locator as unknown as { page?: () => Page };
    if (typeof maybeWithPage.page === "function") {
      try {
        await clickResilient(locator, 2_000);
        return;
      } catch {
        // Thử tiếp fallback click trực tiếp bên dưới
      }
    }
    try {
      await locator.click({ timeout: 2_000 });
    } catch {
      try {
        await locator.click({ force: true, timeout: 1_500 });
      } catch {
        await locator
          .evaluate?.((el) => {
            (el as HTMLElement).click?.();
          })
          .catch(() => {});
      }
    }
  }
}
