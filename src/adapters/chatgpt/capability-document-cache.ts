import { randomUUID } from "node:crypto";
import type { Page } from "playwright-core";
import { CHATGPT_SELECTORS } from "./selectors";

// Identifies the current gateway process, not an account or an authentication token.
const CACHE_EPOCH = randomUUID();

export interface ChatGptCapabilityCacheScope {
  readonly conversationKey: string;
  readonly existingConversationId?: string;
  readonly launcherReused: boolean;
}

type CacheOperation = "read" | "arm" | "commit" | "clear";

interface CacheCommand {
  operation: CacheOperation;
  epoch: string;
  scope: string;
  key: string;
  effort: string;
  conversationId: string;
  triggerSelector: string;
  menuSelector: string;
}

/**
 * A capability verification belongs to the actual browser document, rather
 * than an HTTP request, worker instance or Playwright CDP connection.
 *
 * The record is provisional until the corresponding turn completes.
 * Unknown or invalidated state always requires normal picker verification.
 */
export class ChatGptCapabilityDocumentCache {
  public async consume(
    page: Page,
    scope: ChatGptCapabilityCacheScope,
    key: string,
    effort: string,
  ): Promise<boolean> {
    if (!scope.launcherReused || !scope.existingConversationId) return false;
    return this.run(page, "read", scope.conversationKey, key, effort, scope.existingConversationId);
  }

  public async arm(
    page: Page,
    scope: ChatGptCapabilityCacheScope,
    key: string,
    effort: string,
  ): Promise<boolean> {
    if (!scope.conversationKey || !effort) return false;
    return this.run(page, "arm", scope.conversationKey, key, effort);
  }

  public async commit(
    page: Page,
    conversationKey: string,
    conversationId: string,
  ): Promise<boolean> {
    if (!conversationKey || !conversationId) return false;
    return this.run(page, "commit", conversationKey, "", "", conversationId);
  }

  public async clear(page: Page): Promise<void> {
    await this.run(page, "clear");
  }

  private async run(
    page: Page,
    operation: CacheOperation,
    scope = "",
    key = "",
    effort = "",
    conversationId = "",
  ): Promise<boolean> {
    if (typeof page.evaluate !== "function") return false;
    const command: CacheCommand = {
      operation,
      epoch: CACHE_EPOCH,
      scope,
      key,
      effort,
      conversationId,
      triggerSelector: CHATGPT_SELECTORS.modelPickerTrigger,
      menuSelector: CHATGPT_SELECTORS.openPickerMenu,
    };
    return page.evaluate(executeCapabilityCacheCommand, command)
      .then(result => result === true)
      .catch(() => false);
  }
}

/**
 * Executed inside the ChatGPT document. Must remain self-contained because
 * Playwright serializes this function across CDP.
 */
export function executeCapabilityCacheCommand(command: CacheCommand): boolean {
  interface Guard {
    epoch: string;
    scope: string;
    key: string;
    effort: string;
    pathname: string;
    committed: boolean;
    invalidated: boolean;
    dispose(): void;
  }

  const slot = "__codexChatGptCapabilityGuardV1";
  const host = window as Window & {
    [slot]?: Guard;
    navigation?: EventTarget;
  };
  const clear = (): void => {
    host[slot]?.dispose();
    delete host[slot];
  };
  const currentPath = (): string => location.pathname.replace(/\/+$/, "") || "/";
  const conversationPath = (id: string): string => `/c/${id}`;
  const isVisible = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility === "visible"
      && style.display !== "none";
  };
  const pickerMatches = (expectedEffort: string): boolean => {
    const triggers = [...document.querySelectorAll<HTMLButtonElement>(command.triggerSelector)]
      .filter(isVisible);
    if (triggers.length !== 1) return false;
    const trigger = triggers[0]!;
    return !trigger.disabled
      && trigger.getAttribute("aria-disabled") !== "true"
      && trigger.getAttribute("aria-expanded") === "false"
      && trigger.getAttribute("data-selected-reasoning-effort") === expectedEffort
      && ![...document.querySelectorAll(command.menuSelector)].some(isVisible);
  };

  if (command.operation === "clear") {
    clear();
    return true;
  }
  if (location.origin !== "https://chatgpt.com") return false;

  if (command.operation === "read" || command.operation === "commit") {
    const guard = host[slot];
    const valid = guard
      && !guard.invalidated
      && guard.epoch === command.epoch
      && guard.scope === command.scope
      && guard.pathname === conversationPath(command.conversationId)
      && currentPath() === guard.pathname
      && pickerMatches(guard.effort);
    if (!valid || !guard) {
      clear();
      return false;
    }
    if (command.operation === "commit") {
      guard.committed = true;
      return true;
    }
    if (!guard.committed || guard.key !== command.key || guard.effort !== command.effort) {
      clear();
      return false;
    }
    // A failed or cancelled turn cannot leave a committed verification behind.
    guard.committed = false;
    return true;
  }

  clear();
  // Navigation API observes same-document SPA navigation as well as reloads.
  // Do not cache on environments where that continuity cannot be monitored.
  const navigation = host.navigation;
  if (!navigation || !pickerMatches(command.effort)) return false;
  const pathname = currentPath();
  if (pathname !== "/" && !/^\/c\/[^/]+$/.test(pathname)) return false;

  const guard: Guard = {
    epoch: command.epoch,
    scope: command.scope,
    key: command.key,
    effort: command.effort,
    pathname,
    committed: false,
    invalidated: false,
    dispose: () => {
      observer.disconnect();
      navigation.removeEventListener("navigate", onNavigate);
      window.removeEventListener("pagehide", invalidate);
      window.removeEventListener("popstate", invalidate);
      document.removeEventListener("pointerdown", onInteraction, true);
      document.removeEventListener("click", onInteraction, true);
      document.removeEventListener("keydown", onInteraction, true);
    },
  };
  const invalidate = (): void => {
    guard.invalidated = true;
    guard.committed = false;
  };
  const onNavigate = (event: Event): void => {
    const destination = (event as Event & { destination?: { url: string } }).destination;
    if (!destination) return invalidate();
    try {
      const url = new URL(destination.url);
      const next = url.pathname.replace(/\/+$/, "") || "/";
      if (url.origin !== location.origin) return invalidate();
      if (next === guard.pathname) return;
      // Initial successful submission can replace "/" with "/c/{id}".
      // Commit still requires the conversation ID resolved by the worker.
      if (!guard.committed && guard.pathname === "/" && /^\/c\/[^/]+$/.test(next)) {
        guard.pathname = next;
        return;
      }
      invalidate();
    } catch {
      invalidate();
    }
  };
  const onInteraction = (event: Event): void => {
    const element = event.target instanceof Element ? event.target : null;
    if (element?.closest(`${command.triggerSelector}, [role="menu"], [role="menuitem"], [role="menuitemradio"]`)) {
      invalidate();
    }
  };
  const observer = new MutationObserver(records => {
    if (guard.invalidated) return;
    for (const record of records) {
      if (record.type !== "attributes" || !(record.target instanceof Element)) continue;
      const element = record.target;
      if (element.matches(command.triggerSelector)) {
        if (record.attributeName === "aria-expanded"
          && (record.oldValue === "true" || element.getAttribute("aria-expanded") === "true")) {
          return invalidate();
        }
        if (record.attributeName === "data-selected-reasoning-effort") {
          const current = element.getAttribute("data-selected-reasoning-effort");
          if ((current && current !== guard.effort)
            || (record.oldValue && record.oldValue !== guard.effort)) {
            return invalidate();
          }
        }
      }
      if (element.matches('[role="menu"]') && record.attributeName === "data-state"
        && (record.oldValue === "open" || element.getAttribute("data-state") === "open")) {
        return invalidate();
      }
    }
    // Includes menus mounted directly in the open state, including account menus.
    if (document.querySelector('[role="menu"][data-state="open"]')) invalidate();
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: ["aria-expanded", "data-selected-reasoning-effort", "data-state"],
  });
  navigation.addEventListener("navigate", onNavigate);
  window.addEventListener("pagehide", invalidate);
  window.addEventListener("popstate", invalidate);
  document.addEventListener("pointerdown", onInteraction, true);
  document.addEventListener("click", onInteraction, true);
  document.addEventListener("keydown", onInteraction, true);
  host[slot] = guard;
  return true;
}
