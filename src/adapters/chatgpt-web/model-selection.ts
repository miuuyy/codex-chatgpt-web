import {
  type ChatGptEffortActivation,
  type ChatGptEffortSliderState,
  chatGptModelOption,
  chatGptLockedEffortPanel,
  expandChatGptOlderModelRows,
  EXPLICIT_GPT62_ROW,
  openChatGptModelRows,
  parseChatGptEffortSliderState,
  parseChatGptModelAnnouncement,
  CHATGPT_ACTIVE_EFFORT_SLIDER_SELECTOR,
  readChatGptExplicitGpt62State,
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

/** Model and effort are separate browser controls; a generic Pro label proves neither family. */
export async function selectChatGptModelFamily(
  menu: EffortMenu,
  family: ChatGptWebModelFamily,
  activate: () => Promise<EffortMenu>,
  effort?: ChatGptWebAdapterEffort,
): Promise<EffortMenu> {
  try {
    let option = await familyOption(menu, family, effort);
    if (await option.count() > 1) throw familyError(family);
    if (await option.count() === 1 && await option.getAttribute("aria-checked") === "true") return menu;
    await openChatGptModelRows(menu.menu);
    try {
      await option.waitFor({ state: "visible", timeout: 1_500 });
    } catch (hidden) {
      // #1035: a collapsed "Older models" group keeps the row hidden. Expand it only after
      // the advanced list has had time to appear; the group may mount its rows on expansion.
      if (!(hidden instanceof Error) || hidden.name !== "TimeoutError") throw hidden;
      if (await expandChatGptOlderModelRows(menu.menu)) {
        option = await familyOption(menu, family, effort);
        if (await option.count() > 1) throw familyError(family);
        await option.waitFor({ state: "visible", timeout: 5_000 });
      } else {
        await option.waitFor({ state: "visible", timeout: 3_500 });
      }
    }
    // The Radix picker can place a popover over the row while leaving it
    // keyboard-accessible. Use the menu item's native Enter activation.
    if (await option.getAttribute("data-radix-collection-item") !== null) {
      if (!await option.isEnabled()) throw familyError(family);
      await option.press("Enter", { timeout: 5_000 });
    } else {
      await option.click({ timeout: 5_000 });
    }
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

function matchesEffortOnlyPicker(
  descriptions: readonly string[],
  effort: ChatGptWebAdapterEffort,
  state: ChatGptEffortSliderState,
): boolean {
  const expected = { low: "instant", medium: "medium", high: "high", xhigh: "extra high", max: "pro" }[effort];
  let matched = false;
  for (const description of descriptions) {
    const label = description.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
    if (!label || /^use (?:the )?left and right arrow keys\b/.test(label)) continue;
    const match = /^(instant|medium|high|extra high|pro)(?:, (\d+) of (\d+)\.?)?$/.exec(label);
    if (!match || match[1] !== expected) return false;
    if (match[2] && (Number(match[2]) !== state.value - state.min + 1
      || Number(match[3]) !== state.max - state.min + 1)) return false;
    matched = true;
  }
  return matched;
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
    console.log("[assertFamily] familyOption");
    const option = await familyOption(menu, family, effort);
    console.log("[assertFamily] optionCount", await option.count());
    const checked = await option.count() === 1 && await option.getAttribute("aria-checked") === "true";
    console.log("[assertFamily] checked", checked);
    const state = parseChatGptEffortSliderState(
      await menu.slider.getAttribute("aria-valuemin"), await menu.slider.getAttribute("aria-valuemax"),
      await menu.slider.getAttribute("aria-valuenow"),
    );
    console.log("[assertFamily] sliderState", state);
    const descriptions = await readChatGptModelAnnouncements(menu.slider, menu.page, CHATGPT_ACTIVE_EFFORT_SLIDER_SELECTOR);
    console.log("[assertFamily] descriptions", descriptions.length, descriptions.slice(0, 2));
    if (checked && state && state.value === state.min + effortIndex) {
      if (chatGptModelFamilyMatches(descriptions, family, effort)) {
        console.log("[assertFamily] matched");
        return;
      }
      // The split GPT-6.2 picker can announce only "High" in its slider view.
      // The explicit checked row proves the family; Latest alone never does.
      // Do not use this path for ambiguous or conflicting model/effort evidence.
      if (family === "6.2" && effort !== "max" && matchesEffortOnlyPicker(descriptions, effort, state)) {
        const explicit = await readChatGptExplicitGpt62State(
          menu.page,
          CHATGPT_ACTIVE_EFFORT_SLIDER_SELECTOR,
          EXPLICIT_GPT62_ROW.source,
        );
        console.log("[assertFamily] explicitCount", explicit.count);
        if (explicit.count === 1 && explicit.checked && explicit.soleChecked) {
          console.log("[assertFamily] explicit matched");
          return;
        }
      }
    }
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (true);
  throw familyError(family);
}
