import {
  type ChatGptEffortActivation,
  activateChatGptModelRow,
  activateChatGptSliderlessModelRow,
  chatGptModelOption,
  chatGptLockedEffortPanel,
  chatGptSliderlessAdvancedView,
  expandChatGptOlderModelRows,
  openChatGptModelRows,
  parseChatGptEffortSliderState,
  parseChatGptModelAnnouncement,
  readChatGptModelAnnouncements,
} from "../../chatgpt-ui/model-picker";
import type { ChatGptWebAdapterEffort, ChatGptWebModelFamily } from "../../chatgpt-web-models";
import { ChatGptWebAdapterError } from "./adapter-error";

type EffortMenu = ChatGptEffortActivation;

function familyError(family: ChatGptWebModelFamily, cause?: unknown): ChatGptWebAdapterError {
  return new ChatGptWebAdapterError(
    `ChatGPT model ${family} could not be selected and verified. The pending message was not sent. Check the model in the browser; if ChatGPT uses an unsupported language, select English in Settings → General → Language and reload it.`,
    { status: 400, errorType: "invalid_request_error", code: "model_version_unavailable", retryable: false, cause },
  );
}

function familyOption(menu: EffortMenu, family: ChatGptWebModelFamily, effort?: ChatGptWebAdapterEffort) {
  return chatGptModelOption(menu.menu, {
    version: family, name: family === "6" && effort === "max" ? "astra" : "sol",
  });
}

async function isSliderlessAdvancedMenu(menu: EffortMenu): Promise<boolean> {
  if (!menu.sliderContainer) return false;
  if (await menu.sliderContainer.isVisible().catch(() => false)) return false;
  return await chatGptSliderlessAdvancedView(menu.menu).isVisible().catch(() => false);
}

/** Model and effort are separate browser controls; a generic Pro label proves neither family. */
export async function selectChatGptModelFamily(
  menu: EffortMenu,
  family: ChatGptWebModelFamily,
  activate: () => Promise<EffortMenu>,
  effort?: ChatGptWebAdapterEffort,
): Promise<EffortMenu> {
  try {
    let activeMenu = menu;
    let option = await familyOption(activeMenu, family, effort);
    if (await option.count() > 1) throw familyError(family);
    if (await option.count() === 1 && await option.getAttribute("aria-checked") === "true") {
      if (!await isSliderlessAdvancedMenu(activeMenu)) return activeMenu;
      // 2026-12-15: the requested family is already checked in a sliderless inline-default
      // advanced view (no effort slider attached). First try activating it directly; if Radix
      // RadioGroup ignores re-selecting the checked item, pivot through another enabled family
      // row so the picker exits inline-default mode before re-selecting the requested family.
      await activateChatGptModelRow(option);
      activeMenu = await activate();
      if (!await isSliderlessAdvancedMenu(activeMenu)) {
        const confirmed = await familyOption(activeMenu, family, effort);
        if (await confirmed.count() === 1 && await confirmed.getAttribute("aria-checked") === "true") {
          return activeMenu;
        }
      }
      if (!await activateChatGptSliderlessModelRow(activeMenu.menu, { excludeVersion: family })) {
        throw familyError(family);
      }
      activeMenu = await activate();
      option = await familyOption(activeMenu, family, effort);
      if (await option.count() > 1) throw familyError(family);
    }
    await openChatGptModelRows(activeMenu.menu);
    try {
      await option.waitFor({ state: "visible", timeout: 1_500 });
    } catch (hidden) {
      // #1035: a collapsed "Older models" group keeps the row hidden. Expand it only after
      // the advanced list has had time to appear; the group may mount its rows on expansion.
      if (!(hidden instanceof Error) || hidden.name !== "TimeoutError") throw hidden;
      if (await expandChatGptOlderModelRows(activeMenu.menu)) {
        option = await familyOption(activeMenu, family, effort);
        if (await option.count() > 1) throw familyError(family);
        await option.waitFor({ state: "visible", timeout: 5_000 });
      } else {
        await option.waitFor({ state: "visible", timeout: 3_500 });
      }
    }
    // The Radix picker can place a popover over the row while leaving it
    // keyboard-accessible. Use the menu item's native Enter activation.
    await activateChatGptModelRow(option);
    // Choosing a family returns the open picker to its slider. Keep that surface:
    // Escape followed by an immediate reopen races the outgoing menu's cleanup.
    // Activation reuses the open menu and verifies its owner before returning it.
    const selected = await activate();
    const deadline = Date.now() + 1_000;
    do {
      const current = await familyOption(selected, family, effort);
      if (await current.count() > 1) throw familyError(family);
      if (await current.count() === 1 && await current.getAttribute("aria-checked") === "true") return selected;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    throw familyError(family);
  } catch (cause) {
    if (cause instanceof ChatGptWebAdapterError) throw cause;
    throw familyError(family, cause);
  }
}

export function chatGptModelFamilyMatches(
  descriptions: readonly string[],
  family: ChatGptWebModelFamily,
  effort: ChatGptWebAdapterEffort,
): boolean {
  // GPT-6 uses Sol below Pro and Astra at Pro. An old Latest picker can still use
  // 5.6 at lower efforts; that is not proof of an explicitly requested GPT-6 turn.
  const expectedName = family === "6" && effort === "max" ? "astra" : "sol";
  const expectedMode = { low: "instant", medium: "medium", high: "high", xhigh: "extra high", max: "pro" }[effort];
  const states = descriptions.flatMap(text => {
    const state = parseChatGptModelAnnouncement(text);
    return state ? [state] : [];
  });
  return states.length > 0 && states.every(state => state.version === family
    && (!state.name || state.name === expectedName)
    && (state.mode.toLowerCase() === expectedMode
      || family === "6" && effort === "max" && state.name === "astra" && /^max$/i.test(state.mode)));
}

/** #993: the selected family is active; its fixed Instant announcement lives in the inert slider view. */
export async function hasConfirmedLockedInstant(
  menu: EffortMenu,
  family: "6" | "6.2" = "6",
): Promise<boolean> {
  const panel = chatGptLockedEffortPanel(menu.menu);
  if (await panel.count() !== 1) return false;
  const option = await chatGptModelOption(panel, { version: family, name: "sol" });
  if (await option.count() !== 1 || await option.getAttribute("aria-checked") !== "true") return false;
  const fixed = panel.locator('..').locator(
    ':scope > [inert][data-active="false"][aria-hidden="true"] [role="menuitem"][aria-disabled="true"][data-reasoning-slider]'
    + ':has([data-model-picker-power-slider] [aria-disabled="true"][data-orientation="horizontal"]'
    + ' [role="slider"][aria-valuemin="0"][aria-valuemax="1"][aria-valuenow="0"])',
  );
  const descriptions = await fixed.evaluateAll(items => {
    if (items.length !== 1) return [];
    const item = items[0]!;
    const layer = item.closest("[inert]");
    return (item.getAttribute("aria-describedby") ?? "").split(/\s+/)
      .map(id => item.ownerDocument.getElementById(id))
      .filter(node => node?.getAttribute("role") === "status" && layer?.contains(node))
      .map(node => node!.textContent ?? "");
  });
  return descriptions.length === 1 && chatGptModelFamilyMatches(descriptions, family, "low");
}

export async function assertChatGptModelFamily(
  menu: EffortMenu,
  family: ChatGptWebModelFamily,
  effort: ChatGptWebAdapterEffort,
  effortIndex: number,
  settleMs = 0,
): Promise<void> {
  const deadline = Date.now() + settleMs;
  do {
    const option = await familyOption(menu, family, effort);
    const checked = await option.count() === 1 && await option.getAttribute("aria-checked") === "true";
    const state = parseChatGptEffortSliderState(
      await menu.slider.getAttribute("aria-valuemin"), await menu.slider.getAttribute("aria-valuemax"),
      await menu.slider.getAttribute("aria-valuenow"),
    );
    const descriptions = await readChatGptModelAnnouncements(menu.slider);
    if (checked && state && state.value === state.min + effortIndex && chatGptModelFamilyMatches(descriptions, family, effort)) return;
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (true);
  throw familyError(family);
}
