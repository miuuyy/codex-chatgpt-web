import type { Locator, Page } from "playwright-core";
import { installInPageClipboardHook } from "../web/browser/in-page-clipboard-hook";
import {
  normalizeCopiedChatGptSnippet,
  type ChatGptResponseBaseline,
} from "./chatgpt-dom-observer";
import { CHATGPT_SELECTORS } from "./selectors";

export { normalizeCopiedChatGptSnippet };

export function selectPreferredChatGptResponse(
  copiedMarkdown: string | null,
  domMarkdown: string,
): { rawResponse: string; source: "clipboard" | "dom" } {
  const cleanCopied = copiedMarkdown
    ? normalizeCopiedChatGptSnippet(copiedMarkdown)
    : "";
  const cleanDom = normalizeCopiedChatGptSnippet(domMarkdown);
  if (!cleanCopied) {
    return { rawResponse: cleanDom, source: "dom" };
  }

  const domHasCompleteEnvelope =
    cleanDom.includes("<webResponse>") && cleanDom.includes("</webResponse>");
  const copiedHasCompleteEnvelope =
    cleanCopied.includes("<webResponse>") &&
    cleanCopied.includes("</webResponse>");

  if (domHasCompleteEnvelope && !copiedHasCompleteEnvelope) {
    return { rawResponse: cleanDom, source: "dom" };
  }

  return { rawResponse: cleanCopied, source: "clipboard" };
}

/**
 * Trích xuất câu trả lời hoàn chỉnh qua clipboard hook nội bộ trang
 * bằng Playwright trusted click dưới CDP Focus Emulation (tuyệt đối không gọi `bringToFront()`).
 */
export class ChatGptClipboardSalvage {
  public async setupHook(page: Page): Promise<void> {
    await installInPageClipboardHook(page, {
      resultKey: "__chatgpt_last_copied_code",
      suppressOsClipboardNow: false,
    });
  }

  public async extractCopiedResponse(
    page: Page,
    baseline: ChatGptResponseBaseline,
  ): Promise<string | null> {
    const targetToken = `codex-copy-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;

    try {
      const markInfo = await page.evaluate(
        ({ selectors, baselineIds, baselineCount, baselineLatestText, token }) => {
          const win = window as unknown as Record<string, unknown>;
          win.__chatgpt_last_copied_code = null;
          win.__codex_suppress_os_clipboard_write = true;

          const knownIds = new Set(baselineIds);
          const messages = Array.from(
            document.querySelectorAll<HTMLElement>(selectors.assistantMessage),
          );
          const newMessages = messages.filter((message, index) => {
            const wrapper = message.closest<HTMLElement>(
              selectors.responseBodyWrapper,
            );
            const messageId =
              wrapper?.getAttribute("data-chatgpt-selection-message-id") ||
              wrapper?.getAttribute("data-response-body");
            return messageId
              ? !knownIds.has(messageId)
              : index >= baselineCount;
          });

          let latestMsg = newMessages[newMessages.length - 1];
          if (!latestMsg) {
            const latestExisting = messages[messages.length - 1];
            const latestText = (latestExisting?.textContent || "").trim();
            if (latestText && latestText !== baselineLatestText) {
              latestMsg = latestExisting;
            }
          }
          if (!latestMsg) {
            return { marked: false, singleTransportBlock: false };
          }

          const responseWrapper =
            latestMsg.closest<HTMLElement>(selectors.responseBodyWrapper) ||
            latestMsg.parentElement;
          const turnWrapper =
            latestMsg.closest<HTMLElement>(selectors.turnContainer) ||
            responseWrapper;
          if (!responseWrapper || !turnWrapper) {
            return { marked: false, singleTransportBlock: false };
          }

          responseWrapper.setAttribute("data-codex-response-target", token);
          turnWrapper.setAttribute("data-codex-turn-target", token);
          // Một code block không đồng nghĩa với toàn bộ câu trả lời.
          // Chỉ được ưu tiên Copy code nếu toàn bộ nội dung là transport envelope.
          const clone = responseWrapper.cloneNode(true) as HTMLElement;
          for (const noise of clone.querySelectorAll(
            'button, [data-markdown-copy="exclude"], [data-thread-find-skip="true"]',
          )) {
            noise.remove();
          }
          const codeBlocks = Array.from(
            clone.querySelectorAll<HTMLElement>(selectors.codeBlock),
          ).filter((block) => !block.parentElement?.closest(selectors.codeBlock));
          let singleTransportBlock = false;
          if (codeBlocks.length === 1) {
            const block = codeBlocks[0]!;
            const code = block.querySelector("pre code") ||
              block.querySelector("code") ||
              block.querySelector("pre") ||
              block;
            const codeText = (code.textContent || "").trim();
            block.remove();
            const outsideText = (clone.textContent || "").trim();
            singleTransportBlock =
              !outsideText &&
              /^(?:markdown\s+)?<webResponse\b[\s\S]*<\/webResponse>$/i.test(codeText);
          }
          return {
            marked: true,
            singleTransportBlock,
          };
        },
        {
          selectors: CHATGPT_SELECTORS,
          baselineIds: baseline.assistantIds,
          baselineCount: baseline.assistantCount,
          baselineLatestText: baseline.initialLatestText,
          token: targetToken,
        },
      );

      if (!markInfo.marked) return null;

      const responseSelector = `[data-codex-response-target="${targetToken}"]`;
      const turnSelector = `[data-codex-turn-target="${targetToken}"]`;
      const responseTarget = page.locator(responseSelector);
      const turnTarget = page.locator(turnSelector);
      const codeCopyBtn = responseTarget
        .locator(CHATGPT_SELECTORS.copyCodeButton)
        .last();
      const assistantCopyBtn = turnTarget
        .locator(CHATGPT_SELECTORS.copyAssistantMessageButton)
        .last();

      let usedCodeCopy = false;
      let copyButton: Locator | null = null;
      if (markInfo.singleTransportBlock) {
        copyButton = await this.resolveCopyButton(
          page,
          responseTarget,
          codeCopyBtn,
          responseSelector,
          CHATGPT_SELECTORS.copyCodeButton,
          targetToken,
        );
        if (copyButton) {
          usedCodeCopy = true;
        }
      }
      if (!copyButton) {
        copyButton = await this.resolveCopyButton(
          page,
          turnTarget,
          assistantCopyBtn,
          turnSelector,
          CHATGPT_SELECTORS.copyAssistantMessageButton,
          targetToken,
        );
      }

      // Nếu không thể copy toàn bộ phản hồi thông thường, fallback sang DOM.
      // Không lấy riêng code block vì sẽ làm mất phần giải thích và định dạng.
      if (!copyButton) return null;

      const clicked = await this.clickCopyButton(copyButton);
      if (!clicked) return null;

      // Chỉ đọc từ in-page clipboard hook của chính tab này; tuyệt đối không fallback
      // `navigator.clipboard.readText()` để tránh đọc nhầm clipboard macOS hoặc response tab khác.
      const readDeadline = Date.now() + 2_200;
      while (Date.now() < readDeadline) {
        await page.waitForTimeout(100);
        const copied = await page
          .evaluate(() => {
            const win = window as unknown as Record<string, unknown>;
            if (
              typeof win.__chatgpt_last_copied_code === "string" &&
              win.__chatgpt_last_copied_code.trim().length > 0
            ) {
              return win.__chatgpt_last_copied_code.trim();
            }
            return null;
          })
          .catch(() => null);

        if (copied) {
          return usedCodeCopy ? normalizeCopiedChatGptSnippet(copied) : copied;
        }
      }
      return null;
    } finally {
      await page
        .evaluate((token) => {
          const win = window as unknown as Record<string, unknown>;
          win.__codex_suppress_os_clipboard_write = false;
          for (const el of document.querySelectorAll<HTMLElement>(
            `[data-codex-reveal-copy="${token}"]`,
          )) {
            const prevStyle = el.getAttribute("data-codex-prev-style") ?? "";
            if (prevStyle) {
              el.setAttribute("style", prevStyle);
            } else {
              el.removeAttribute("style");
            }
            el.removeAttribute("data-codex-prev-style");
            el.removeAttribute("data-codex-reveal-copy");
          }
          document
            .querySelector(`[data-codex-response-target="${token}"]`)
            ?.removeAttribute("data-codex-response-target");
          document
            .querySelector(`[data-codex-turn-target="${token}"]`)
            ?.removeAttribute("data-codex-turn-target");
        }, targetToken)
        .catch(() => {});
    }
  }

  private async resolveCopyButton(
    page: Page,
    containerLocator: Locator,
    buttonLocator: Locator,
    containerSelector: string,
    buttonSelector: string,
    token: string,
  ): Promise<Locator | null> {
    const count =
      typeof buttonLocator.count === "function"
        ? await buttonLocator.count().catch(() => 0)
        : 1;
    if (count <= 0) return null;

    if (await buttonLocator.isVisible().catch(() => false)) {
      return buttonLocator;
    }

    // Thử hover vào container để ChatGPT tự mở thanh actions (--actions-opacity: 1).
    if (typeof containerLocator.hover === "function") {
      await containerLocator.hover({ force: true, timeout: 1_500 }).catch(() => {});
      if (await buttonLocator.isVisible().catch(() => false)) {
        return buttonLocator;
      }
    }

    // ChatGPT ẩn nút Copy bằng `[@container_style(--actions-opacity:0)]:[content-visibility:hidden]`
    // khi không hover hoặc trong tab nền. Ép hiện tạm thời trên DOM của riêng turn này (không bringToFront).
    const revealed = await page
      .evaluate(
        ({ containerSel, buttonSel, revealToken }) => {
          const container = document.querySelector<HTMLElement>(containerSel);
          if (!container) return false;
          const buttons = Array.from(
            container.querySelectorAll<HTMLElement>(buttonSel),
          );
          const targetBtn = buttons[buttons.length - 1];
          if (!targetBtn) return false;

          const saveStyle = (el: HTMLElement) => {
            if (!el.hasAttribute("data-codex-reveal-copy")) {
              el.setAttribute(
                "data-codex-prev-style",
                el.getAttribute("style") ?? "",
              );
              el.setAttribute("data-codex-reveal-copy", revealToken);
            }
          };

          let current: HTMLElement | null = targetBtn;
          while (current) {
            saveStyle(current);
            current.style.setProperty("--actions-opacity", "1", "important");
            if (current === container) break;
            current = current.parentElement;
          }

          saveStyle(targetBtn);
          targetBtn.style.setProperty("content-visibility", "visible", "important");
          targetBtn.style.setProperty("opacity", "1", "important");
          targetBtn.style.setProperty("pointer-events", "auto", "important");
          targetBtn.style.setProperty("visibility", "visible", "important");
          return true;
        },
        {
          containerSel: containerSelector,
          buttonSel: buttonSelector,
          revealToken: token,
        },
      )
      .catch(() => false);

    return revealed ? buttonLocator : null;
  }

  private async clickCopyButton(copyButton: Locator): Promise<boolean> {
    try {
      await copyButton.scrollIntoViewIfNeeded({ timeout: 2_000 });
      await copyButton.click({ timeout: 2_000 });
      return true;
    } catch {
      // Fallback khi nút bị che khuất hoặc hit-test Playwright thất bại ở tab nền
    }

    try {
      await copyButton.click({ force: true, timeout: 1_500 });
      return true;
    } catch {
      // Fallback cuối cùng gọi DOM click trực tiếp trên element
    }

    try {
      await copyButton.evaluate((el) => {
        (el as HTMLElement).click();
      });
      return true;
    } catch {
      return false;
    }
  }
}
