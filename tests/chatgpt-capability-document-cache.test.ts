import { describe, expect, test } from "bun:test";
import {
  ChatGptCapabilityDocumentCache,
  executeCapabilityCacheCommand,
} from "../src/adapters/chatgpt/capability-document-cache";
import type { Page } from "playwright-core";
import { CHATGPT_SELECTORS } from "../src/adapters/chatgpt/selectors";

type Command = Parameters<typeof executeCapabilityCacheCommand>[0];

const conversationId = "test-conversation-001";
const conversationKey = "test-conversation-key";
const key = "chatgpt/gpt-6.2:high";
const triggerSelector = CHATGPT_SELECTORS.modelPickerTrigger;
const menuSelector = CHATGPT_SELECTORS.openPickerMenu;

class TestElement extends EventTarget {
  disabled = false;
  attributes = new Map<string, string>([
    ["aria-expanded", "false"],
    ["data-selected-reasoning-effort", "high"],
  ]);

  getBoundingClientRect() {
    return { width: 84, height: 36 };
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  matches(selector: string) {
    return selector === triggerSelector;
  }

  closest(selector: string) {
    return selector.includes(triggerSelector) ? this : null;
  }
}

function withDocument(run: (fixture: {
  trigger: TestElement;
  page: Page;
  navigation: EventTarget;
  navigate: (pathname: string) => void;
  mutate: (attributeName: string, oldValue: string) => void;
  reload: () => void;
  hide: () => void;
  openMenu: () => void;
  closeMenu: () => void;
  execute: (operation: Command["operation"], changes?: Partial<Command>) => boolean;
}) => Promise<void> | void): Promise<void> {
  const trigger = new TestElement();
  const navigation = new EventTarget();
  const location = { origin: "https://chatgpt.com", pathname: "/" };
  let menuOpen = false;
  let observerCallback: ((records: unknown[]) => void) | undefined;
  let host = Object.assign(new EventTarget(), { navigation });
  const document = Object.assign(new EventTarget(), {
    documentElement: {},
    querySelectorAll(selector: string) {
      if (selector === triggerSelector) return [trigger];
      if (selector === menuSelector || selector === '[role="menu"][data-state="open"]') {
        return menuOpen ? [new TestElement()] : [];
      }
      return [];
    },
    querySelector(selector: string) {
      return selector === '[role="menu"][data-state="open"]' && menuOpen
        ? new TestElement()
        : null;
    },
  });
  class TestMutationObserver {
    constructor(callback: (records: unknown[]) => void) {
      observerCallback = callback;
    }
    observe() {}
    disconnect() {
      observerCallback = undefined;
    }
  }
  const globals: Record<string, unknown> = {
    window: host,
    document,
    location,
    Element: TestElement,
    MutationObserver: TestMutationObserver,
    getComputedStyle: () => ({ display: "flex", visibility: "visible" }),
  };
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(globals)) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const page = {
    evaluate: async (fn: (input: Command) => boolean, input: Command) => fn(input),
  } as unknown as Page;
  const execute = (operation: Command["operation"], changes: Partial<Command> = {}) =>
    executeCapabilityCacheCommand({
      operation,
      epoch: "test-epoch",
      scope: conversationKey,
      key,
      effort: "high",
      conversationId,
      triggerSelector,
      menuSelector,
      ...changes,
    });
  return Promise.resolve().then(() => run({
    trigger,
    page,
    navigation,
    execute,
    navigate(pathname) {
      const event = new Event("navigate");
      Object.defineProperty(event, "destination", {
        value: { url: `https://chatgpt.com${pathname}` },
      });
      navigation.dispatchEvent(event);
      location.pathname = pathname;
    },
    mutate(attributeName, oldValue) {
      observerCallback?.([{ type: "attributes", target: trigger, attributeName, oldValue }]);
    },
    reload() {
      host.dispatchEvent(new Event("pagehide"));
      observerCallback = undefined;
      host = Object.assign(new EventTarget(), { navigation });
      Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: host });
    },
    hide() {
      host.dispatchEvent(new Event("pagehide"));
    },
    openMenu() {
      menuOpen = true;
      observerCallback?.([{ type: "childList" }]);
    },
    closeMenu() {
      menuOpen = false;
      observerCallback?.([{ type: "childList" }]);
    },
  })).finally(() => {
    try {
      execute("clear");
    } finally {
      for (const [name, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  });
}

describe("ChatGPT capability document cache", () => {
  test("survives picker instances and CDP Page wrapper replacement after successful turn", async () => {
    await withDocument(async ({ page, navigate }) => {
      const coldScope = { conversationKey, launcherReused: false };
      const retainedScope = {
        conversationKey,
        existingConversationId: conversationId,
        launcherReused: true,
      };
      const first = new ChatGptCapabilityDocumentCache();
      expect(await first.arm(page, coldScope, key, "high")).toBe(true);
      navigate(`/c/${conversationId}`);
      expect(await first.commit(page, conversationKey, conversationId)).toBe(true);

      const second = new ChatGptCapabilityDocumentCache();
      const reconnectedPage = { evaluate: page.evaluate } as unknown as Page;
      expect(await second.consume(reconnectedPage, retainedScope, key, "high")).toBe(true);
      expect(await second.commit(reconnectedPage, conversationKey, conversationId)).toBe(true);
      expect(await first.consume(page, retainedScope, key, "high")).toBe(true);
    });
  });

  test("requires a successful commit and consumes it once per turn", async () => {
    await withDocument(({ execute, navigate }) => {
      navigate(`/c/${conversationId}`);
      expect(execute("arm")).toBe(true);
      expect(execute("read")).toBe(false);
      expect(execute("arm")).toBe(true);
      expect(execute("commit")).toBe(true);
      expect(execute("read")).toBe(true);
      expect(execute("read")).toBe(false);
      expect(execute("commit")).toBe(false);
    });
  });

  test("rejects a new tab, missing conversation identity or failed evaluation", async () => {
    await withDocument(async ({ page, navigate }) => {
      const cache = new ChatGptCapabilityDocumentCache();
      navigate(`/c/${conversationId}`);
      const scope = { conversationKey, launcherReused: true, existingConversationId: conversationId };
      expect(await cache.arm(page, scope, key, "high")).toBe(true);
      expect(await cache.commit(page, conversationKey, conversationId)).toBe(true);
      expect(await cache.consume(page, { ...scope, launcherReused: false }, key, "high")).toBe(false);
      expect(await cache.consume(page, { ...scope, existingConversationId: undefined }, key, "high")).toBe(false);
      const disconnected = { evaluate: async () => { throw new Error("CDP disconnected"); } } as unknown as Page;
      expect(await cache.consume(disconnected, scope, key, "high")).toBe(false);
    });
  });

  test("rejects mismatched model, effort, conversation scope and gateway epoch", async () => {
    await withDocument(({ execute, navigate }) => {
      navigate(`/c/${conversationId}`);
      const mismatches: Partial<Command>[] = [
        { key: "chatgpt/gpt-6:high" },
        { effort: "medium" },
        { scope: "different-conversation-key" },
        { conversationId: "different-conversation-id" },
        { epoch: "restarted-gateway" },
      ];
      for (const changes of mismatches) {
        expect(execute("arm")).toBe(true);
        expect(execute("commit")).toBe(true);
        expect(execute("read", changes)).toBe(false);
      }
    });
  });

  test("invalidates on picker opening even if the picker closes again", async () => {
    await withDocument(({ execute, navigate, trigger, mutate }) => {
      navigate(`/c/${conversationId}`);
      expect(execute("arm")).toBe(true);
      expect(execute("commit")).toBe(true);
      trigger.attributes.set("aria-expanded", "true");
      mutate("aria-expanded", "false");
      trigger.attributes.set("aria-expanded", "false");
      mutate("aria-expanded", "true");
      expect(execute("read")).toBe(false);
    });
  });

  test("invalidates when another menu opens and closes", async () => {
    await withDocument(({ execute, navigate, openMenu, closeMenu }) => {
      navigate(`/c/${conversationId}`);
      expect(execute("arm")).toBe(true);
      expect(execute("commit")).toBe(true);
      openMenu();
      closeMenu();
      expect(execute("read")).toBe(false);
    });
  });

  test("invalidates an effort change even when the original value returns", async () => {
    await withDocument(({ execute, navigate, trigger, mutate }) => {
      navigate(`/c/${conversationId}`);
      expect(execute("arm")).toBe(true);
      expect(execute("commit")).toBe(true);
      trigger.attributes.set("data-selected-reasoning-effort", "medium");
      mutate("data-selected-reasoning-effort", "high");
      trigger.attributes.set("data-selected-reasoning-effort", "high");
      mutate("data-selected-reasoning-effort", "medium");
      expect(execute("read")).toBe(false);
    });
  });

  test("rejects disabled, missing effort and open picker states", async () => {
    await withDocument(({ execute, navigate, trigger, openMenu }) => {
      navigate(`/c/${conversationId}`);
      trigger.disabled = true;
      expect(execute("arm")).toBe(false);
      trigger.disabled = false;
      trigger.attributes.delete("data-selected-reasoning-effort");
      expect(execute("arm")).toBe(false);
      trigger.attributes.set("data-selected-reasoning-effort", "high");
      openMenu();
      expect(execute("arm")).toBe(false);
    });
  });

  test("invalidates on conversation navigation, pagehide and reload", async () => {
    await withDocument(({ execute, navigate, hide, reload }) => {
      navigate(`/c/${conversationId}`);
      expect(execute("arm")).toBe(true);
      expect(execute("commit")).toBe(true);
      navigate("/c/another-conversation");
      navigate(`/c/${conversationId}`);
      expect(execute("read")).toBe(false);
      expect(execute("arm")).toBe(true);
      expect(execute("commit")).toBe(true);
      hide();
      expect(execute("read")).toBe(false);
      expect(execute("arm")).toBe(true);
      expect(execute("commit")).toBe(true);
      reload();
      expect(execute("read")).toBe(false);
    });
  });
});
