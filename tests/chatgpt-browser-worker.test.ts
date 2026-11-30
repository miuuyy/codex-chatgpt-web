import { describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import {
  ChatGptAttachments,
  ChatGptBrowserWorker,
  ChatGptCapabilityPicker,
  ChatGptClipboardSalvage,
  ChatGptDomObserver,
  isChatGptGenerationRequest,
  normalizeCopiedChatGptSnippet,
  selectPreferredChatGptResponse,
  type ChatGptResponseBaseline,
} from "../src/adapters/chatgpt";
import { BaseWebBrowserWorker } from "../src/adapters/web/browser";
import { PerformanceTurnContext } from "../src/adapters/web/execution/performance-turn-context";

class TestableChatGptWorker extends ChatGptBrowserWorker {
  public async callNavigate(
    page: Page,
    options: Parameters<ChatGptBrowserWorker["navigate"]>[1],
  ): Promise<void> {
    return this.navigate(page, options);
  }

  public async callSubmitPrompt(
    page: Page,
    options: Parameters<ChatGptBrowserWorker["submitPrompt"]>[1],
  ): Promise<void> {
    return this.submitPrompt(page, options);
  }

  public async callResolveConversationId(
    page: Page,
    options: Parameters<ChatGptBrowserWorker["resolveConversationId"]>[1],
  ): Promise<string | undefined> {
    return this.resolveConversationId(page, options);
  }
}

describe("ChatGptBrowserWorker, DomObserver, ClipboardSalvage & CapabilityPicker", () => {
  test("ChatGptBrowserWorker kế thừa BaseWebBrowserWorker và nhận diện đúng HTTP generation request", () => {
    const worker = new ChatGptBrowserWorker();
    expect(worker).toBeInstanceOf(BaseWebBrowserWorker);

    expect(
      isChatGptGenerationRequest("https://chatgpt.com/backend-api/conversation", "POST"),
    ).toBe(true);
    expect(
      isChatGptGenerationRequest("https://chatgpt.com/backend-api/f/conversation?v=1", "POST"),
    ).toBe(true);
    expect(
      isChatGptGenerationRequest("https://chatgpt.com/backend-api/conversation", "GET"),
    ).toBe(false);
    expect(
      isChatGptGenerationRequest("https://chatgpt.com/backend-api/composer/items/interactions", "POST"),
    ).toBe(false);
  });

  test("ChatGptDomObserver chuyển tiếp đúng qua thinking/streaming, hoàn tất khi turnState=complete và phát hiện rate limit", () => {
    const observer = new ChatGptDomObserver();
    const state = observer.createRuntimeState();
    const baseline: ChatGptResponseBaseline = {
      assistantIds: ["msg-old"],
      assistantCount: 1,
      initialLatestText: "Previous answer",
      previousLatestText: "Previous answer",
      hasSeenGenerating: false,
      stableCount: 0,
    };

    const streaming = observer.applyStatus(
      state,
      baseline,
      {
        isGenerating: true,
        hasNewResponse: true,
        responseId: "msg-new",
        turnState: "streaming",
        hasCopyControl: false,
        rawHtml: "",
        rawText: "",
        singleCodeBlockText: null,
        lightweightLength: 42,
      },
      true,
    );
    expect(streaming.isGenerating).toBe(true);
    expect(streaming.isCompleted).toBe(false);
    expect(baseline.hasSeenGenerating).toBe(true);

    const firstCompletePoll = observer.applyStatus(
      state,
      baseline,
      {
        isGenerating: false,
        hasNewResponse: true,
        responseId: "msg-new",
        turnState: "complete",
        hasCopyControl: true,
        rawHtml: "<p>PONG</p>",
        rawText: "PONG",
        singleCodeBlockText: null,
      },
      false,
    );
    expect(firstCompletePoll.isGenerating).toBe(false);
    expect(firstCompletePoll.isCompleted).toBe(false);

    const settledCompletePoll = observer.applyStatus(
      state,
      baseline,
      {
        isGenerating: false,
        hasNewResponse: true,
        responseId: "msg-new",
        turnState: "complete",
        hasCopyControl: true,
        rawHtml: "<p>PONG</p>",
        rawText: "PONG",
        singleCodeBlockText: null,
      },
      false,
    );
    expect(settledCompletePoll.isGenerating).toBe(false);
    expect(settledCompletePoll.isCompleted).toBe(true);
    expect(settledCompletePoll.text).toBe("PONG");

    expect(() =>
      observer.applyStatus(state, baseline, {
        isGenerating: false,
        hasNewResponse: false,
        hasCopyControl: false,
        rawHtml: "",
        rawText: "",
        singleCodeBlockText: null,
        detectedWebError: "You've reached your usage limit for GPT-6.2.",
      }),
    ).toThrow(/\[ChatGPT Web Error\]/);
  });

  test("ChatGptClipboardSalvage chuẩn hóa snippet code block và fallback DOM khi clipboard thiếu </webResponse>", () => {
    expect(
      normalizeCopiedChatGptSnippet("<webResponse><final_answer>OK</final_answer></webResponse>"),
    ).toBe("````markdown\n<webResponse><final_answer>OK</final_answer></webResponse>\n````");
    expect(
      normalizeCopiedChatGptSnippet("markdown\n<webResponse>PONGSOL</webResponse>"),
    ).toBe("````markdown\n<webResponse>PONGSOL</webResponse>\n````");
    expect(
      normalizeCopiedChatGptSnippet(
        "\\`\\`\\`\\`markdown\n\\<webResponse>\nPONG6_PLUS\n\\</webResponse>\n\\`\\`\\`\\`",
      ),
    ).toBe("````markdown\n<webResponse>\nPONG6_PLUS\n</webResponse>\n````");

    const domFull = "<webResponse><final_answer>Full</final_answer></webResponse>";
    expect(selectPreferredChatGptResponse("partial text", domFull)).toEqual({
      rawResponse: `\`\`\`\`markdown\n${domFull}\n\`\`\`\``,
      source: "dom",
    });
    expect(
      selectPreferredChatGptResponse(
        "partial text",
        "markdown\n<webResponse>PONGSOL</webResponse>",
      ),
    ).toEqual({
      rawResponse: "````markdown\n<webResponse>PONGSOL</webResponse>\n````",
      source: "dom",
    });
    expect(
      selectPreferredChatGptResponse(
        "````markdown\n<webResponse><final_answer>Copied</final_answer></webResponse>\n````",
        domFull,
      ).source,
    ).toBe("clipboard");
  });

  test("ClipboardSalvage không copy riêng code block khi câu trả lời có nội dung giải thích", async () => {
    const baseline: ChatGptResponseBaseline = {
      assistantIds: [],
      assistantCount: 0,
      initialLatestText: "",
      previousLatestText: "",
      hasSeenGenerating: true,
      stableCount: 0,
    };
    const code = "npm run build";
    const full = `Hướng dẫn build:\n\n\`\`\`bash\n${code}\n\`\`\`\n\nKiểm tra kết quả sau khi chạy.`;
    const transport = "<webResponse>OK</webResponse>";

    for (const scenario of [
      { singleTransportBlock: false, assistantVisible: true, expectedButton: "assistant", expected: full },
      { singleTransportBlock: false, assistantVisible: false, expectedButton: null, expected: null },
      { singleTransportBlock: true, assistantVisible: true, expectedButton: "code", expected: normalizeCopiedChatGptSnippet(transport) },
    ]) {
      const clicked: string[] = [];
      let evaluations = 0;
      let copied: string | null = null;
      const page = {
        async evaluate() {
          evaluations += 1;
          if (evaluations === 1) {
            return {
              marked: true,
              singleCodeBlock: true,
              singleTransportBlock: scenario.singleTransportBlock,
            };
          }
          return copied;
        },
        locator() {
          return {
            locator(selector: string) {
              const kind = selector.includes("Copy code") ? "code" : "assistant";
              const button = {
                last() { return button; },
                async isVisible() {
                  return kind === "code" || scenario.assistantVisible;
                },
                async scrollIntoViewIfNeeded() {},
                async click() {
                  clicked.push(kind);
                  copied = kind === "assistant"
                    ? full
                    : scenario.singleTransportBlock ? transport : code;
                },
              };
              return button;
            },
          };
        },
        async waitForTimeout() {},
      } as unknown as Page;

      const result = await new ChatGptClipboardSalvage().extractCopiedResponse(page, baseline);
      expect(result).toBe(scenario.expected);
      expect(clicked).toEqual(scenario.expectedButton ? [scenario.expectedButton] : []);
    }
  });

  test("ChatGptCapabilityPicker chuyển model và chỉnh thanh trượt Instant/Medium/High qua DOM", async () => {
    const picker = new ChatGptCapabilityPicker();
    let menuOpen = false;
    let viewMode: "simple" | "models" = "simple";
    let currentModel = "GPT-6.2";
    let sliderValue = 1;
    let forceModelListVerification = false;
    let triggerClicks = 0;
    let hiddenSliderClicks = 0;
    let powerMode = false;
    let powerFocused = false;
    let powerEnabled = true;
    let powerIgnoresInput = false;
    const effortNames = ["none", "medium", "high"] as const;
    const pressedKeys: string[] = [];

    const makeLocator = (kind: string): any => ({
      first() { return makeLocator(kind); },
      last() { return makeLocator(kind); },
      nth(index: number) { return makeLocator(`${kind}:${index}`); },
      async count() {
        if (kind === "radios") return 3;
        if (kind === "power") return powerMode ? 1 : 0;
        return 1;
      },
      async isVisible() {
        if (kind === "trigger") return true;
        if (kind === "menu") return menuOpen;
        if (kind === "toggle") return menuOpen && viewMode === "simple";
        // Live UI keeps the slider mounted and geometrically visible behind
        // model radios, but marks it aria-hidden.
        if (kind === "sliderRow") return menuOpen;
        return menuOpen;
      },
      async click() {
        if (kind === "trigger") {
          triggerClicks += 1;
          menuOpen = true;
        }
        if (kind === "toggle") {
          viewMode = "models";
          powerFocused = false;
        }
        if (kind === "sliderRow" && (viewMode === "models" || powerMode)) {
          hiddenSliderClicks += 1;
          throw new Error("Model radio intercepts slider pointer events");
        }
        if (kind === "radios:1") {
          currentModel = "GPT-6";
          viewMode = "simple";
        }
      },
      async waitFor() {},
      async focus() {
        if (kind === "power" && powerMode && powerEnabled) {
          powerFocused = true;
        }
      },
      async getAttribute(name: string) {
        if (kind === "trigger" && name === "data-selected-reasoning-effort") {
          return effortNames[sliderValue];
        }
        if (kind === "sliderThumb" && name === "aria-valuenow") {
          return String(sliderValue);
        }
        if (kind === "sliderThumb" && name === "aria-hidden") {
          return viewMode === "models" || powerMode ? "true" : null;
        }
        if (kind.startsWith("radios:") && name === "aria-checked") {
          const idx = Number(kind.split(":")[1]);
          const models = ["GPT-6.2", "GPT-6", "GPT-5.6 Sol"];
          return String(models[idx] === currentModel);
        }
        return null;
      },
      async innerText() {
        if (kind === "radios:0") return "GPT-6.2";
        if (kind === "radios:1") return "GPT-6";
        if (kind === "radios:2") return "GPT-5.6 Sol";
        return "";
      },
      async evaluate(fn?: (el: unknown, arg?: unknown) => unknown, arg?: unknown) {
        if (kind === "power") {
          return powerMode && powerEnabled && menuOpen && viewMode === "simple" &&
            (arg !== true || powerFocused);
        }
        if (kind === "sliderThumb") {
          return { min: 0, max: 2, now: sliderValue };
        }
        if (kind === "menu" && arg && typeof arg === "object") {
          const params = arg as { radioSel?: string; expectedLabel?: string };
          if (powerMode && params.radioSel && powerEnabled && viewMode === "simple") {
            return params.expectedLabel === currentModel;
          }
          if (forceModelListVerification) return false;
          const typed = arg as { expectedShort?: string; isDefault?: boolean };
          if (typed.isDefault && currentModel === "GPT-6.2") return true;
          return typed.expectedShort === "6" && currentModel === "GPT-6";
        }
        return fn ? false : undefined;
      },
      locator(selector: string) {
        if (selector.includes('aria-label="Power"')) return makeLocator("power");
        if (selector.includes("model-picker-view-toggle")) return makeLocator("toggle");
        if (selector.includes("menuitemradio")) return makeLocator("radios");
        if (selector.includes("data-reasoning-slider")) return makeLocator("sliderRow");
        if (selector.includes('role="slider"')) return makeLocator("sliderThumb");
        return makeLocator("unknown");
      },
    });

    const fakePage = {
      locator(selector: string) {
        if (selector.includes("Select ChatGPT model")) return makeLocator("trigger");
        if (selector.includes('role="menu"')) return makeLocator("menu");
        return makeLocator("unknown");
      },
      keyboard: {
        async press(key: string) {
          pressedKeys.push(key);
          const canAdjust = powerMode
            ? powerFocused && powerEnabled && !powerIgnoresInput && viewMode === "simple"
            : viewMode === "simple";
          if (canAdjust && key === "ArrowRight") {
            sliderValue = Math.min(2, sliderValue + 1);
          }
          if (canAdjust && key === "ArrowLeft") {
            sliderValue = Math.max(0, sliderValue - 1);
          }
          if (key === "Escape") {
            menuOpen = false;
            // The new UI preserves the model track across close/reopen.
            if (!powerMode) viewMode = "simple";
            powerFocused = false;
          }
        },
      },
      async waitForTimeout() {},
    } as unknown as Page;

    const ok = await picker.ensureCapability(fakePage, {
      modelSlug: "chatgpt/gpt-6",
      modelLabel: "GPT-6",
      shortUiVersion: "6",
      isAccountDefault: false,
      thinkingEffort: "high",
    });

    expect(ok).toBe(true);
    expect(currentModel).toBe("GPT-6");
    expect(sliderValue).toBe(2);
    expect(pressedKeys).toContain("ArrowRight");
    expect(menuOpen).toBe(false);

    // Regression from the live B03 probe: the requested model is already
    // checked in radio view, while the old high-effort slider is aria-hidden.
    picker.clearCache(fakePage);
    forceModelListVerification = true;
    triggerClicks = 0;
    pressedKeys.length = 0;

    const lowResult = await picker.ensureCapabilityDetailed(fakePage, {
      modelSlug: "chatgpt/gpt-6",
      modelLabel: "GPT-6",
      shortUiVersion: "6",
      isAccountDefault: false,
      thinkingEffort: "none",
    });

    expect(lowResult).toEqual({ modelSelected: true, effortAdjusted: true });
    expect(sliderValue).toBe(0);
    expect(triggerClicks).toBe(2);
    expect(hiddenSliderClicks).toBe(0);
    expect(pressedKeys.filter(key => key === "ArrowLeft")).toHaveLength(2);
    expect(menuOpen).toBe(false);

    // Current production UI: the aria-hidden thumb is only visual.
    // Keyboard input must target the accessible Power menu item.
    powerMode = true;
    sliderValue = 2;
    triggerClicks = 0;
    pressedKeys.length = 0;
    picker.clearCache(fakePage);

    const lowTarget = {
      modelSlug: "chatgpt/gpt-6",
      modelLabel: "GPT-6",
      shortUiVersion: "6",
      isAccountDefault: false,
      thinkingEffort: "none" as const,
    };

    expect(await picker.ensureCapabilityDetailed(fakePage, lowTarget))
      .toEqual({ modelSelected: true, effortAdjusted: true });
    expect(sliderValue).toBe(0);
    expect(triggerClicks).toBe(1);
    expect(hiddenSliderClicks).toBe(0);
    expect(pressedKeys.filter(key => key === "ArrowLeft")).toHaveLength(2);
    expect(viewMode).toBe("simple");

    // Reverse direction must also be verified.
    picker.clearCache(fakePage);
    pressedKeys.length = 0;
    expect(await picker.ensureCapabilityDetailed(fakePage, {
      ...lowTarget,
      thinkingEffort: "high",
    })).toEqual({ modelSelected: true, effortAdjusted: true });
    expect(sliderValue).toBe(2);
    expect(pressedKeys.filter(key => key === "ArrowRight")).toHaveLength(2);

    // Missing postcondition: stop after one input, never repeat blindly.
    picker.clearCache(fakePage);
    powerIgnoresInput = true;
    pressedKeys.length = 0;
    const unchanged = await picker.ensureCapabilityDetailed(fakePage, lowTarget);
    expect(unchanged.modelSelected).toBe(true);
    expect(unchanged.effortAdjusted).toBe(false);
    expect(sliderValue).toBe(2);
    expect(pressedKeys.filter(key => key === "ArrowLeft")).toHaveLength(1);

    // Disabled Power must not receive input or fall back to the hidden thumb.
    picker.clearCache(fakePage);
    powerEnabled = false;
    powerIgnoresInput = false;
    pressedKeys.length = 0;
    const disabled = await picker.ensureCapabilityDetailed(fakePage, lowTarget);
    expect(disabled.effortAdjusted).toBe(false);
    expect(sliderValue).toBe(2);
    expect(pressedKeys.filter(key => key.startsWith("Arrow"))).toHaveLength(0);
    expect(hiddenSliderClicks).toBe(0);
  });

  test("ChatGptBrowserWorker bỏ qua chờ /c/{id} khi retain=false và chặn retained conversation mismatch", async () => {
    const worker = new TestableChatGptWorker();
    const pageAtHome = {
      url: () => "https://chatgpt.com/",
      waitForTimeout: async () => {},
    } as unknown as Page;

    const ephemeralId = await worker.callResolveConversationId(pageAtHome, {
      prompt: "Title",
      retain: false,
    });
    expect(ephemeralId).toBeUndefined();

    const pageWrongConv = {
      url: () => "https://chatgpt.com/c/6afae1f3-e4f0-83ec-8aca-7c8649cfde1c",
    } as unknown as Page;
    await expect(
      worker.callNavigate(pageWrongConv, {
        prompt: "Hi",
        existingConversationId: "6ad45b09-8c18-83ec-9b69-e6f03ab77b6b",
        launcherReused: true,
      }),
    ).rejects.toThrow(/retained conversation mismatch/i);

    const pageLogin = {
      url: () => "https://auth.openai.com/u/login",
    } as unknown as Page;
    await expect(
      worker.callNavigate(pageLogin, { prompt: "Hi", isNewConversation: true }),
    ).rejects.toThrow(/hết hạn/i);
  });

  test("ChatGptCapabilityPicker tự bật/tắt nút Think trên tài khoản Free khi không có model picker", async () => {
    const picker = new ChatGptCapabilityPicker();
    let thinkPressed = "false";
    let hiddenClicks = 0;

    const fakePage = {
      waitForTimeout: async () => {},
      locator: (selector: string) => {
        if (selector.includes("thinkToggleButton") || selector.includes('aria-pressed')) {
          return {
            count: async () => 2,
            nth: (index: number) => ({
              isVisible: async () => index === 1,
              isDisabled: async () => false,
              getAttribute: async (attr: string) =>
                attr === "aria-pressed" ? (index === 0 ? "false" : thinkPressed) : null,
              click: async () => {
                if (index === 0) {
                  hiddenClicks += 1;
                  return;
                }
                thinkPressed = thinkPressed === "true" ? "false" : "true";
              },
            }),
          };
        }
        return {
          first: () => ({
            isVisible: async () => false,
          }),
        };
      },
    } as unknown as Page;

    const enabled = await picker.ensureCapability(fakePage, {
      modelSlug: "chatgpt/gpt-6.2",
      modelLabel: "GPT-6.2",
      isAccountDefault: true,
      thinkingEffort: "high",
    });
    expect(enabled).toBe(true);
    expect(thinkPressed).toBe("true");
    expect(hiddenClicks).toBe(0);

    const disabled = await picker.ensureCapability(fakePage, {
      modelSlug: "chatgpt/gpt-6.2",
      modelLabel: "GPT-6.2",
      isAccountDefault: true,
      thinkingEffort: "none",
    });
    expect(disabled).toBe(true);
    expect(thinkPressed).toBe("false");

    // Khi SSR trigger hiện lúc đầu rồi biến mất sang Think toggle lúc hydrate
    let triggerChecks = 0;
    const hydratingPage = {
      waitForTimeout: async () => {},
      locator: (selector: string) => {
        if (selector.includes("Select ChatGPT model")) {
          return {
            first: () => ({
              isVisible: async () => {
                triggerChecks += 1;
                return triggerChecks === 1;
              },
              getAttribute: async () => "",
              click: async () => {},
            }),
          };
        }
        if (selector.includes('role="menu"')) {
          return {
            first: () => ({ isVisible: async () => false }),
            last: () => ({ waitFor: async () => { throw new Error("timeout"); } }),
          };
        }
        return fakePage.locator(selector);
      },
    } as unknown as Page;

    const hydratedOk = await picker.ensureCapability(hydratingPage, {
      modelSlug: "chatgpt/gpt-6.2",
      modelLabel: "GPT-6.2",
      isAccountDefault: true,
      thinkingEffort: "high",
    });
    expect(hydratedOk).toBe(true);
    expect(thinkPressed).toBe("true");
  });

  test("ChatGptCapabilityPicker không suy diễn account-default khi capability chưa xác minh", async () => {
    const target = {
      modelSlug: "chatgpt/gpt-6.2",
      modelLabel: "GPT-6.2",
      isAccountDefault: true,
      thinkingEffort: "none" as const,
    };
    for (const scenario of ["missing", "ambiguous", "disabled", "invalid-state"]) {
      let clicks = 0;
      const page = {
        async waitForTimeout() {},
        locator(selector: string) {
          if (selector.includes("aria-pressed")) {
            return {
              count: async () => scenario === "missing" ? 0 : scenario === "ambiguous" ? 2 : 1,
              nth: () => ({
                isVisible: async () => true,
                isDisabled: async () => scenario === "disabled",
                getAttribute: async (name: string) =>
                  name === "aria-pressed" && scenario !== "invalid-state" ? "false" : null,
                click: async () => { clicks += 1; },
              }),
            };
          }
          return { first: () => ({ isVisible: async () => false }) };
        },
      } as unknown as Page;
      const result = await new ChatGptCapabilityPicker().ensureCapabilityDetailed(page, target, {
        readyTimeoutMs: 0,
      });
      expect(result.modelSelected).toBe(false);
      expect(result.effortAdjusted).toBe(false);
      expect(clicks).toBe(0);
    }
  });

  test("ChatGptCapabilityPicker không click Think lần hai khi postcondition chưa đạt", async () => {
    let clicks = 0;
    const page = {
      async waitForTimeout() {},
      locator(selector: string) {
        if (selector.includes("aria-pressed")) {
          return {
            count: async () => 1,
            nth: () => ({
              isVisible: async () => true,
              isDisabled: async () => false,
              getAttribute: async (name: string) => name === "aria-pressed" ? "false" : null,
              click: async () => {
                clicks += 1;
                throw new Error("Click timeout");
              },
            }),
          };
        }
        return { first: () => ({ isVisible: async () => false }) };
      },
    } as unknown as Page;
    const result = await new ChatGptCapabilityPicker().ensureCapabilityDetailed(page, {
      modelSlug: "chatgpt/gpt-6.2",
      modelLabel: "GPT-6.2",
      isAccountDefault: true,
      thinkingEffort: "high",
    });
    expect(result.effortAdjusted).toBe(false);
    expect(clicks).toBe(1);
  });

  test("ChatGptCapabilityPicker & prepareProvider chờ Model Switcher thoát disabled và fail-closed nếu vẫn disabled", async () => {
    const picker = new ChatGptCapabilityPicker();
    let readinessChecks = 0;
    let triggerClicks = 0;
    let menuOpen = false;
    let viewMode: "simple" | "models" = "simple";
    let currentModel = "GPT-6.2";

    const makeDelayedPage = (alwaysDisabled: boolean): Page => {
      const makeLocator = (kind: string): any => ({
        first() {
          return makeLocator(kind);
        },
        last() {
          return makeLocator(kind);
        },
        nth(index: number) {
          return makeLocator(`${kind}:${index}`);
        },
        async count() {
          if (kind === "radios") return 2;
          return 1;
        },
        async isVisible() {
          if (kind === "trigger") return true;
          if (kind === "menu") return menuOpen;
          if (kind === "toggle") return menuOpen && viewMode === "simple";
          if (kind === "sliderRow") return menuOpen && viewMode === "simple";
          return menuOpen;
        },
        async isDisabled() {
          if (kind !== "trigger") return false;
          if (alwaysDisabled) return true;
          return readinessChecks < 3;
        },
        async getAttribute(name: string) {
          if (kind === "trigger" && name === "aria-disabled") {
            if (alwaysDisabled) return "true";
            readinessChecks += 1;
            return readinessChecks === 1 ? "true" : "false";
          }
          if (kind === "trigger" && name === "data-selected-reasoning-effort") {
            return "medium";
          }
          if (kind.startsWith("radios:") && name === "aria-checked") {
            const idx = Number(kind.split(":")[1]);
            return String((idx === 0 ? "GPT-6.2" : "GPT-6") === currentModel);
          }
          return null;
        },
        async click() {
          if (kind === "trigger") {
            triggerClicks += 1;
            menuOpen = true;
          }
          if (kind === "toggle") viewMode = "models";
          if (kind === "radios:1") {
            currentModel = "GPT-6";
            viewMode = "simple";
          }
        },
        async waitFor() {},
        async innerText() {
          if (kind === "radios:0") return "GPT-6.2";
          if (kind === "radios:1") return "GPT-6";
          return "";
        },
        async evaluate(_fn?: unknown, arg?: unknown) {
          if (kind === "sliderThumb") return { min: 0, max: 2, now: 1 };
          if (kind === "menu" && arg && typeof arg === "object") {
            return (arg as { expectedShort?: string }).expectedShort === "6" && currentModel === "GPT-6";
          }
          return false;
        },
        locator(selector: string) {
          if (selector.includes("model-picker-view-toggle")) return makeLocator("toggle");
          if (selector.includes("menuitemradio")) return makeLocator("radios");
          if (selector.includes("data-reasoning-slider")) return makeLocator("sliderRow");
          if (selector.includes('role="slider"')) return makeLocator("sliderThumb");
          return makeLocator("unknown");
        },
      });

      return {
        url: () => "https://chatgpt.com/c/6afae1f3-e4f0-83ec-8aca-7c8649cfde1c",
        waitForTimeout: async () => {},
        keyboard: {
          press: async (key: string) => {
            if (key === "Escape") menuOpen = false;
          },
        },
        locator(selector: string) {
          if (selector.includes("Select ChatGPT model")) return makeLocator("trigger");
          if (selector.includes('role="menu"')) return makeLocator("menu");
          return makeLocator("unknown");
        },
      } as unknown as Page;
    };

    const recoveringPage = makeDelayedPage(false);
    const recovered = await picker.ensureCapabilityDetailed(recoveringPage, {
      modelSlug: "chatgpt/gpt-6",
      modelLabel: "GPT-6",
      shortUiVersion: "6",
      isAccountDefault: false,
      thinkingEffort: "medium",
    });
    expect(recovered.modelSelected).toBe(true);
    expect(recovered.effortAdjusted).toBe(true);
    expect(triggerClicks).toBe(1);
    expect(currentModel).toBe("GPT-6");

    triggerClicks = 0;
    const stuckDisabledPage = makeDelayedPage(true);
    const stuckResult = await picker.ensureCapabilityDetailed(stuckDisabledPage, {
      modelSlug: "chatgpt/gpt-6",
      modelLabel: "GPT-6",
      shortUiVersion: "6",
      isAccountDefault: false,
      thinkingEffort: "medium",
    });
    expect(stuckResult.modelSelected).toBe(false);
    expect(stuckResult.reason).toMatch(/vô hiệu hóa|chưa sẵn sàng/i);
    expect(triggerClicks).toBe(0);

    const worker = new ChatGptBrowserWorker();
    const helper = worker as unknown as {
      prepareProvider: (p: Page, o: Record<string, unknown>) => Promise<void>;
      clipboardSalvage: { setupHook: (p: Page) => Promise<void> };
      waitForVisibleComposer: (p: Page, t: number) => Promise<void>;
      waitForComposerIdle: (p: Page) => Promise<void>;
    };
    helper.clipboardSalvage = { setupHook: async () => {} };
    helper.waitForVisibleComposer = async () => {};
    helper.waitForComposerIdle = async () => {};

    await expect(
      helper.prepareProvider(stuckDisabledPage, {
        modelSlug: "chatgpt/gpt-6",
        reasoning: "medium",
      }),
    ).rejects.toThrow(/Không thể chuyển sang model/);

    readinessChecks = 0;
    currentModel = "GPT-6.2";
    menuOpen = false;
    viewMode = "simple";
    await helper.prepareProvider(makeDelayedPage(false), {
      modelSlug: "chatgpt/gpt-6",
      reasoning: "medium",
    });
    expect(currentModel).toBe("GPT-6");
  });

  test("ChatGptCapabilityPicker không click lại radio đã checked và cache đúng khi thiếu attr effort", async () => {
    const picker = new ChatGptCapabilityPicker();
    let menuOpen = false;
    let viewMode: "simple" | "models" = "simple";
    let triggerClicks = 0;
    let radioClicks = 0;
    let hasEffortAttr = true;

    const makeLocator = (kind: string): any => ({
      first() {
        return makeLocator(kind);
      },
      last() {
        return makeLocator(kind);
      },
      nth(index: number) {
        return makeLocator(`${kind}:${index}`);
      },
      async count() {
        if (kind === "radios") return 2;
        return 1;
      },
      async isVisible() {
        if (kind === "trigger") return true;
        if (kind === "menu") return menuOpen;
        if (kind === "toggle") return menuOpen && viewMode === "simple";
        if (kind === "sliderRow") return hasEffortAttr && menuOpen && viewMode === "simple";
        return menuOpen;
      },
      async click() {
        if (kind === "trigger") {
          triggerClicks += 1;
          menuOpen = true;
        }
        if (kind === "toggle") viewMode = "models";
        if (kind.startsWith("radios:")) {
          radioClicks += 1;
        }
      },
      async waitFor() {},
      async getAttribute(name: string) {
        if (kind === "trigger" && name === "data-selected-reasoning-effort") {
          return hasEffortAttr ? "medium" : null;
        }
        if (kind.startsWith("radios:") && name === "aria-checked") {
          return kind === "radios:1" ? "true" : "false";
        }
        return null;
      },
      async innerText() {
        if (kind === "radios:0") return "GPT-6.2";
        if (kind === "radios:1") return "GPT-6";
        return "";
      },
      async evaluate() {
        if (kind === "sliderThumb") return { min: 0, max: 2, now: 1 };
        return false;
      },
      locator(selector: string) {
        if (selector.includes("model-picker-view-toggle")) return makeLocator("toggle");
        if (selector.includes("menuitemradio")) return makeLocator("radios");
        if (selector.includes("data-reasoning-slider")) return makeLocator("sliderRow");
        if (selector.includes('role="slider"')) return makeLocator("sliderThumb");
        return makeLocator("unknown");
      },
    });

    const pageWithCheckedRadio = {
      waitForTimeout: async () => {},
      keyboard: {
        press: async (key: string) => {
          if (key === "Escape") menuOpen = false;
        },
      },
      locator(selector: string) {
        if (selector.includes("Select ChatGPT model")) return makeLocator("trigger");
        if (selector.includes('role="menu"')) return makeLocator("menu");
        return makeLocator("unknown");
      },
    } as unknown as Page;

    const target = {
      modelSlug: "chatgpt/gpt-6",
      modelLabel: "GPT-6",
      shortUiVersion: "6",
      isAccountDefault: false,
      thinkingEffort: "medium" as const,
    };

    const first = await picker.ensureCapabilityDetailed(pageWithCheckedRadio, target);
    expect(first).toEqual({ modelSelected: true, effortAdjusted: true });
    expect(radioClicks).toBe(0);
    expect(triggerClicks).toBe(1);

    // Lượt thứ 2 cùng model/effort dùng cache, không mở lại menu
    const second = await picker.ensureCapabilityDetailed(pageWithCheckedRadio, target);
    expect(second).toEqual({ modelSelected: true, effortAdjusted: true });
    expect(triggerClicks).toBe(1);

    // Thiếu slider và effort attribute: không báo thành công hoặc cache kết quả chưa xác minh.
    picker.clearCache(pageWithCheckedRadio);
    hasEffortAttr = false;
    viewMode = "simple";
    triggerClicks = 0;

    const sliderless1 = await picker.ensureCapabilityDetailed(pageWithCheckedRadio, target);
    const clicksAfterSliderless1 = triggerClicks;
    const sliderless2 = await picker.ensureCapabilityDetailed(pageWithCheckedRadio, target);
    expect(sliderless1).toEqual({ modelSelected: true, effortAdjusted: false });
    expect(sliderless2).toEqual({ modelSelected: true, effortAdjusted: false });
    expect(radioClicks).toBe(0);
    expect(clicksAfterSliderless1).toBe(2);
    expect(triggerClicks).toBeGreaterThan(clicksAfterSliderless1);

    // Kiểm tra telemetry từ picker thật, mô phỏng document cache qua Page.evaluate.
    picker.clearCache(pageWithCheckedRadio);
    hasEffortAttr = true;
    viewMode = "simple";
    menuOpen = false;
    triggerClicks = 0;
    let armed = false;
    let committed = false;
    Object.assign(pageWithCheckedRadio, {
      evaluate: async (_fn: unknown, command: { operation: string }) => {
        switch (command.operation) {
          case "clear":
            armed = false;
            committed = false;
            return true;
          case "arm":
            armed = true;
            committed = false;
            return true;
          case "commit":
            committed = armed;
            return committed;
          case "read": {
            const hit = armed && committed;
            committed = false;
            return hit;
          }
          default:
            throw new Error("Unexpected cache operation");
        }
      },
    });
    const conversationKey = "telemetry-test-key";
    const conversationId = "telemetry-test-conversation";
    const coldMetrics = PerformanceTurnContext.attach(pageWithCheckedRadio, performance.now());
    try {
      expect(await picker.ensureCapabilityDetailed(pageWithCheckedRadio, target, {
        cacheScope: { conversationKey, launcherReused: false },
      })).toEqual({ modelSelected: true, effortAdjusted: true });
      await picker.commitDocumentCache(pageWithCheckedRadio, conversationKey, conversationId);
      expect(coldMetrics.snapshot()).toMatchObject({
        capabilityCache: "miss",
        capabilityCacheMissReason: "cold-allocation",
        capabilityCacheArmed: true,
        capabilityCacheCommitted: true,
      });
      expect(triggerClicks).toBe(1);
    } finally {
      PerformanceTurnContext.detach(pageWithCheckedRadio, coldMetrics);
    }

    const retainedMetrics = PerformanceTurnContext.attach(pageWithCheckedRadio, performance.now());
    try {
      expect(await picker.ensureCapabilityDetailed(pageWithCheckedRadio, target, {
        cacheScope: {
          conversationKey,
          existingConversationId: conversationId,
          launcherReused: true,
        },
      })).toEqual({ modelSelected: true, effortAdjusted: true });
      await picker.commitDocumentCache(pageWithCheckedRadio, conversationKey, conversationId);
      expect(retainedMetrics.snapshot()).toMatchObject({
        capabilityCache: "hit",
        capabilityCacheCommitted: true,
      });
      expect(retainedMetrics.snapshot().capabilityCacheMissReason).toBeUndefined();
      expect(retainedMetrics.snapshot().capabilityCacheArmed).toBeUndefined();
      expect(triggerClicks).toBe(1);
    } finally {
      PerformanceTurnContext.detach(pageWithCheckedRadio, retainedMetrics);
    }
  });

  test("ChatGptAttachments không nuốt lỗi timeout/fatal upload error và resolve true khi upload settled", async () => {
    const attachments = new ChatGptAttachments();
    const sampleImages = [
      {
        ref: "web-img-1",
        name: "shot.png",
        mimeType: "image/png",
        dataUrl: "data:image/png;base64,AAAA",
        buffer: Buffer.from("png-bytes"),
      },
    ];

    let setInputCalls = 0;
    const makeAttachmentPage = (
      evaluateImpl: () => Promise<unknown>,
    ): Page =>
      ({
        isClosed: () => false,
        waitForTimeout: async () => {},
        evaluate: evaluateImpl,
        locator: (selector: string) => {
          if (selector.includes('input[type="file"]')) {
            return {
              first: () => ({
                count: async () => 1,
                setInputFiles: async () => {
                  setInputCalls += 1;
                },
              }),
            };
          }
          return {
            first: () => ({
              isVisible: async () => false,
            }),
          };
        },
      }) as unknown as Page;

    // 1. Timeout / còn uploading mãi -> phải throw lỗi, không được im lặng trả về true
    await expect(
      attachments.attachImages(
        makeAttachmentPage(async () => ({
          settled: false,
          reason: "uploading",
        })),
        sampleImages,
        undefined,
        { settlementTimeoutMs: 50, pollIntervalMs: 5 },
      ),
    ).rejects.toThrow(/Không thể xác nhận upload ảnh đính kèm/);
    expect(setInputCalls).toBe(1);

    // 2. Fatal error banner trong form -> fail fast với thông báo lỗi
    await expect(
      attachments.attachImages(
        makeAttachmentPage(async () => ({
          settled: false,
          fatalError: "File upload failed: unsupported image",
        })),
        sampleImages,
        undefined,
        { settlementTimeoutMs: 50, pollIntervalMs: 5 },
      ),
    ).rejects.toThrow(/File upload failed: unsupported image/);

    // 3. Thiếu cả file input lẫn nút đính kèm -> throw lỗi rõ ràng
    const missingUiPage = {
      locator: () => ({
        first: () => ({
          count: async () => 0,
          isVisible: async () => false,
        }),
      }),
    } as unknown as Page;
    await expect(
      attachments.attachImages(missingUiPage, sampleImages),
    ).rejects.toThrow(/Không tìm thấy thẻ input ảnh hoặc nút đính kèm/);

    // 4. Chuyển từ uploading sang settled -> trả về true
    let pollStep = 0;
    const settledOk = await attachments.attachImages(
      makeAttachmentPage(async () => {
        pollStep += 1;
        return pollStep < 2
          ? { settled: false, reason: "uploading" }
          : { settled: true };
      }),
      sampleImages,
      undefined,
      { settlementTimeoutMs: 500, pollIntervalMs: 5 },
    );
    expect(settledOk).toBe(true);
    expect(pollStep).toBe(2);
  });

  test("ChatGptAttachments loại input camera và yêu cầu multiple khi upload nhiều ảnh", async () => {
    const attachments = new ChatGptAttachments();
    const images = ["first.png", "second.png", "third.png"].map((name) => ({
      ref: name,
      name,
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,AAAA",
      buffer: Buffer.from(name),
    }));
    const uploaded: string[][] = [];
    const selectors: string[] = [];
    const page = {
      isClosed: () => false,
      waitForTimeout: async () => {},
      evaluate: async () => ({ settled: true }),
      locator: (selector: string) => {
        selectors.push(selector);
        return {
          first: () => ({
            count: async () => 1,
            setInputFiles: async (payloads: Array<{ name: string }>) => {
              uploaded.push(payloads.map(payload => payload.name));
            },
          }),
        };
      },
    } as unknown as Page;
    for (const count of [1, 2, 3]) {
      expect(await attachments.attachImages(
        page,
        images.slice(0, count),
        undefined,
        { settlementTimeoutMs: 100, pollIntervalMs: 5 },
      )).toBe(true);
      const candidates = selectors[count - 1]!.split(", ");
      for (const candidate of candidates) {
        expect(candidate).toContain(":not([capture])");
        expect(candidate).toContain(':not([aria-label="Take a photo"])');
        expect(candidate).toContain(":not([disabled])");
        expect(candidate.endsWith("[multiple]")).toBe(count > 1);
      }
    }
    expect(uploaded).toEqual([
      ["first.png"],
      ["first.png", "second.png"],
      ["first.png", "second.png", "third.png"],
    ]);
  });

  test("ChatGptAttachments từ chối file chooser single-file khi upload nhiều ảnh", async () => {
    const attachments = new ChatGptAttachments();
    let setFilesCalls = 0;
    let settlementCalls = 0;
    const page = {
      locator: (selector: string) => {
        if (selector.includes('input[type="file"]')) {
          return { first: () => ({ count: async () => 0 }) };
        }
        return {
          first: () => ({
            isVisible: async () => true,
            click: async () => {},
          }),
          filter: () => ({
            first: () => ({ click: async () => {} }),
          }),
        };
      },
      waitForEvent: async () => ({
        isMultiple: () => false,
        setFiles: async () => { setFilesCalls += 1; },
      }),
      evaluate: async () => {
        settlementCalls += 1;
        return { settled: true };
      },
    } as unknown as Page;
    const images = ["first.png", "second.png"].map(name => ({
      ref: name,
      name,
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,AAAA",
      buffer: Buffer.from(name),
    }));
    await expect(attachments.attachImages(page, images))
      .rejects.toThrow(/File chooser không hỗ trợ đính kèm nhiều ảnh/);
    expect(setFilesCalls).toBe(0);
    expect(settlementCalls).toBe(0);
  });

  test("ChatGptBrowserWorker.insertPrompt không nuốt lỗi khi đính kèm ảnh thất bại", async () => {
    const worker = new ChatGptBrowserWorker();
    const helper = worker as unknown as {
      attachments: { attachImages: (...args: unknown[]) => Promise<boolean> };
      insertPrompt: (
        page: Page,
        promptText: string,
        options: Record<string, unknown>,
      ) => Promise<void>;
    };
    let composerLookupCalled = false;
    helper.attachments = {
      attachImages: async () => {
        throw new Error("[chatgpt-attachments] Upload failed");
      },
    };
    const fakePage = {
      locator: () => {
        composerLookupCalled = true;
        return { count: async () => 0 };
      },
    } as unknown as Page;

    await expect(
      helper.insertPrompt(fakePage, "Mô tả ảnh", {
        prompt: "Mô tả ảnh",
        images: [
          {
            ref: "web-img-1",
            name: "shot.png",
            mimeType: "image/png",
            dataUrl: "data:image/png;base64,AAAA",
            buffer: Buffer.from("png"),
          },
        ],
      }),
    ).rejects.toThrow(/Upload failed/);
    expect(composerLookupCalled).toBe(false);
  });

  test("ChatGptBrowserWorker.submitPrompt không gửi lần hai khi click timeout nhưng generation đã bắt đầu", async () => {
    const worker = new TestableChatGptWorker();
    let clicks = 0;
    let trials = 0;
    let generating = false;
    const helper = worker as unknown as {
      findVisibleLocator: (page: Page, selector: string) => Promise<unknown>;
      hasInFlightGeneration: (page: Page) => boolean;
    };
    helper.hasInFlightGeneration = () => generating;
    helper.findVisibleLocator = async (_page, selector) => {
      if (selector.includes("ProseMirror")) {
        return { textContent: async () => "Test prompt" };
      }
      if (selector.includes("send-button")) {
        return {
          isEnabled: async () => true,
          click: async (options?: { trial?: boolean }) => {
            if (options?.trial) {
              trials += 1;
              if (trials === 1) throw new Error("Actionability timeout before dispatch");
              return;
            }
            clicks += 1;
            generating = true;
            throw new Error("Click timeout after dispatch");
          },
        };
      }
      return undefined;
    };
    const page = { waitForTimeout: async () => {} } as unknown as Page;
    await worker.callSubmitPrompt(page, { prompt: "Test prompt" } as Parameters<TestableChatGptWorker["callSubmitPrompt"]>[1]);
    expect(trials).toBe(2);
    expect(clicks).toBe(1);
  });

  test("ChatGptBrowserWorker.submitPrompt phân biệt lỗi đọc composer với nội dung trống", async () => {
    const worker = new TestableChatGptWorker();
    let reads = 0;
    let clicks = 0;
    let generating = false;
    const helper = worker as unknown as {
      findVisibleLocator: (page: Page, selector: string) => Promise<unknown>;
      hasInFlightGeneration: (page: Page) => boolean;
    };
    helper.hasInFlightGeneration = () => generating;
    helper.findVisibleLocator = async (_page, selector) => {
      if (selector.includes("ProseMirror")) {
        return {
          textContent: async () => {
            reads += 1;
            if (reads === 1) throw new Error("Composer remounted");
            if (reads === 2) return "";
            if (reads === 4) return "Unexpected draft after trial";
            return "Test prompt";
          },
        };
      }
      if (selector.includes("send-button")) {
        return {
          isEnabled: async () => true,
          click: async (options?: { trial?: boolean }) => {
            if (options?.trial) return;
            expect(reads).toBeGreaterThanOrEqual(6);
            clicks += 1;
            generating = true;
          },
        };
      }
      return undefined;
    };
    const page = { waitForTimeout: async () => {} } as unknown as Page;
    await worker.callSubmitPrompt(page, { prompt: "Test prompt" } as Parameters<TestableChatGptWorker["callSubmitPrompt"]>[1]);
    expect(clicks).toBe(1);
    expect(reads).toBeGreaterThanOrEqual(6);
  });

  test("ChatGptBrowserWorker.insertPrompt focus composer mà không click chuột bị BelowComposer chặn", async () => {
    const worker = new ChatGptBrowserWorker();
    const helper = worker as unknown as {
      insertPrompt: (
        page: Page,
        promptText: string,
        options: Record<string, unknown>,
      ) => Promise<void>;
      waitForVisibleComposer: (page: Page, timeoutMs: number) => Promise<void>;
      findVisibleLocator: (page: Page, selector: string) => Promise<unknown>;
    };
    let focusCount = 0;
    let clickCount = 0;
    let evaluateCount = 0;
    let composerText = "";
    const composer = {
      async evaluate(_callback: unknown, text: string) {
        evaluateCount += 1;
        composerText = text;
      },
      async textContent() {
        return composerText;
      },
      async focus() {
        focusCount += 1;
      },
      async click() {
        clickCount += 1;
        throw new Error("BelowComposer intercepts pointer events");
      },
    };
    helper.waitForVisibleComposer = async () => {};
    helper.findVisibleLocator = async (_page, selector) =>
      selector.includes("ProseMirror") ? composer : undefined;

    const fakePage = {
      async evaluate() {
        evaluateCount += 1;
      },
      async waitForTimeout() {},
      keyboard: {
        async press() {},
      },
    } as unknown as Page;

    await helper.insertPrompt(fakePage, "x".repeat(1_501), {});

    expect(clickCount).toBe(0);
    expect(focusCount).toBeGreaterThan(0);
    expect(evaluateCount).toBe(1);
    expect(composerText).toBe("x".repeat(1_501));
  });
});
