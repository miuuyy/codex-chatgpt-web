import { assertChatGptWebInputWithinLimits, assertChatGptWebMultipartInputWithinLimits, resolveChatGptWebMultipartStagingMode } from "../src/adapters/chatgpt-web/transport-budget";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import type { Page } from "playwright-core";
import { ChatGptWebAdapterError } from "../src/adapters/chatgpt-web/adapter-error";
import { CHATGPT_BROWSER_OBSERVATION_PROBE_TIMEOUT_MS, CHATGPT_COMPLETION_SETTLE_MS, CHATGPT_EXTERNAL_PROGRESS_CLOCK_SKEW_MS, CHATGPT_EXTERNAL_PROGRESS_STALL_CEILING_MS, ChatGptCompletionTracker, chatGptExternalProgressSuppressesDomHealth, CHATGPT_RESPONSE_DOM_GRACE_MS, MAX_CHATGPT_INTERNAL_OBSERVATION_FAULTS, CHATGPT_COMPOSER_DOCUMENT_END_KEY, CHATGPT_COMPOSER_SELECT_ALL_KEY, ChatGptBrowserObservationTimeoutError, ChatGptBrowserWorker, ChatGptSubmissionRejectionObserver, ChatGptPromptAttachmentIntegrityError, ChatGptTurnDomHealthTracker, ChatGptVisibleTraceTracker, MAX_CHATGPT_BROWSER_PAGE_REBINDS, MAX_CHATGPT_BROWSER_TABS, MAX_CHATGPT_CONNECTOR_TRIGGER_ATTEMPTS, browserDiagnosticCheckpoint, chatGptNewTurnIdentity, chatGptReboundTurnIdentity, chatGptSubmissionEvidence, connectAfterClosingBrowserConnection, isChatGptTraceControl, redactChatGptUiDiagnostic, resolveBrowserConfig, resolveChatGptToolConfirmation, sanitizeChatGptBrowserDiagnosticState, setChatGptThinkMode, stripChatGptTraceControlSuffix, throwIfChatGptRateLimitDialog, throwIfChatGptSessionFailureAlert, throwIfChatGptTerminalErrorAlert, withChatGptBrowserObservationTimeout, CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS, browserStageTimeouts, ChatGptSuspensionClock, remainingStageBudgetMs } from "../src/adapters/chatgpt-web/browser-worker";
import { chatGptUnavailableProDetail } from "../src/adapters/chatgpt-web/browser-worker";
import { chatGptStoppedThinkingError } from "../src/adapters/chatgpt-web/adapter-error";
import { CHATGPT_STOPPED_THINKING_LABELS } from "../src/adapters/chatgpt-web/ui-labels";
import { CHATGPT_WEB_MODEL_ID } from "../src/adapters/chatgpt-web/model";
import { CHATGPT_CONNECTOR_NAME, DEV_CHATGPT_CONNECTOR_NAME, defaultChromeExecutable, legacyChatGptConnectorMigrationMessage } from "../src/config";
import { CHATGPT_COMPOSER_SELECTOR, CHATGPT_SEND_BUTTON_SELECTOR, CHATGPT_THINK_BUTTON_SELECTOR } from "../src/chatgpt-ui/composer";
import { CHATGPT_ACTIVE_EFFORT_SLIDER_SELECTOR, parseChatGptEffortSliderState } from "../src/chatgpt-ui/model-picker";
import { ChatGptExternalTurnProgress, chatGptExternalToolCallsAreInFlight } from "../src/adapters/chatgpt-web/turn-progress";
import type { CodexProviderConfig } from "../src/types";
import { compileChatGptWebPrompt, formatChatGptWebMultipartCommit, formatChatGptWebMultipartStage } from "../src/adapters/chatgpt-web/prompt";
import { estimateCompiledChatGptWebInputTokens } from "../src/adapters/chatgpt-web/input-tokens";
import { estimateTokens } from "../src/lib/token-estimate";
import { chatGptHtmlToMarkdown } from "../src/adapters/chatgpt-web/markdown";

test("unavailable Pro detail reads only its linked tooltip in any language", async () => {
  const { createWindow } = require("@mixmark-io/domino");
  const details = [
    "Limit reached. Try again after Sep 18, 2026.",
    "上限に達しました。明日の14:30以降にお試しください。",
    "已達上限，請於9月18日後再試。",
    "한도에 도달했습니다. 내일 다시 시도하세요.",
    "Лимит достигнут. Повторите завтра.",
  ];
  const observe = async (detail: string, kind = "owned") => {
    const window = createWindow('<div id="other" role="tooltip">Unrelated old limit</div><div id="menu"><div role="menuitemradio" aria-disabled="true">Pro</div></div>');
    const menu = window.document.getElementById("menu");
    const row = menu.firstElementChild;
    const tooltip = window.document.createElement("div");
    tooltip.id = "owned";
    tooltip.setAttribute("role", kind === "quote" ? "paragraph" : "tooltip");
    tooltip.textContent = detail;
    tooltip.hidden = kind === "hidden";
    window.document.body.appendChild(tooltip);
    if (kind === "enabled") row.removeAttribute("aria-disabled");
    let clock = 0;
    const context = createContext({
      document: window.document, HTMLElement: window.HTMLElement,
      Date: { now: () => { clock += 1_001; return clock; } },
      setTimeout: (callback: () => void) => { callback(); return 0; },
      getComputedStyle: (element: HTMLElement) => element.style,
    });
    const locator = {
      filter() { return this; },
      count: async () => kind === "ambiguous" ? 2 : 1,
      getAttribute: async (name: string) => row.getAttribute(name),
      hover: async () => { if (kind !== "unlinked") row.setAttribute("aria-describedby", "owned"); },
      evaluate: async (callback: Function) => runInContext(`(${callback.toString()})`, context)(row),
    };
    return chatGptUnavailableProDetail({ getByRole: () => locator } as never);
  };
  for (const detail of details) expect(await observe(detail)).toBe(detail);
  for (const kind of ["quote", "hidden", "enabled", "ambiguous", "unlinked"]) {
    expect(await observe(details[0]!, kind)).toBeUndefined();
  }
  expect(await observe("x".repeat(513))).toBeUndefined();
});

test("conversation turn identity survives ChatGPT DOM virtualization", () => {
  expect(chatGptNewTurnIdentity(
    ["conversation-turn-1", "conversation-turn-2", "conversation-turn-3"],
    ["conversation-turn-2", "conversation-turn-3", "conversation-turn-4"],
  )).toBe("conversation-turn-4");
  expect(chatGptNewTurnIdentity(
    ["conversation-turn-1"],
    ["conversation-turn-1"],
  )).toBeUndefined();
  expect(() => chatGptNewTurnIdentity(
    ["conversation-turn-1"],
    ["conversation-turn-1", "conversation-turn-2", "conversation-turn-3"],
  )).toThrow("2 new conversation turns");
});

test("submission DOM tracks logical identities and retains virtualized history in its baseline", async () => {
  type Turn = { id: string; index: number; role: "user" | "assistant"; mounted: boolean };
  let turns: Turn[] = [
    { id: "old-user", index: 1, role: "user", mounted: false },
    { id: "old-answer", index: 2, role: "assistant", mounted: false },
    { id: "current-user", index: 3, role: "user", mounted: true },
    { id: "current-answer", index: 4, role: "assistant", mounted: true },
  ];
  const observers: (() => void)[] = [];
  const element = (turn: Turn, container: boolean) => ({
    closest: () => null,
    getAttribute: (name: string) => ({
      "data-turn-id": container ? null : turn.id,
      "data-turn-id-container": turn.id,
      "data-testid": container ? null : `conversation-turn-${turn.index}`,
    })[name],
    parentElement: { closest: () => container ? null : element(turn, true) },
  });
  const context = createContext({
    performance: { timeOrigin: 1 },
    document: {
      documentElement: {},
      querySelectorAll: (selector: string) => {
        if (selector === "[data-turn-id-container]") {
          return turns.flatMap(turn => [element(turn, true), ...(turn.mounted ? [element(turn, false)] : [])]);
        }
        const role = selector.includes('="assistant"') ? "assistant" : selector.includes('="user"') ? "user" : undefined;
        return turns.filter(turn => turn.mounted && turn.role === role).map(turn => element(turn, false));
      },
    },
    MutationObserver: class {
      constructor(callback: () => void) { observers.push(callback); }
      observe() {}
    },
  });
  const page = {
    evaluate: async (callback: Function, options: unknown) => runInContext(`(${callback.toString()})`, context)(options),
    locator: () => ({}),
  } as unknown as Page;
  const worker = Object.create(ChatGptBrowserWorker.prototype) as {
    captureSubmissionBaseline(page: Page): Promise<{ initialTurnIdentities: string[]; domCache: { fullScans: number } }>;
    currentSubmissionEvidence(page: Page, baseline: unknown): Promise<string | undefined>;
    submissionDomState(page: Page, cache: unknown): Promise<{ responseIdentities: string[] }>;
  };
  const baseline = await worker.captureSubmissionBaseline(page);
  expect([...baseline.initialTurnIdentities]).toEqual(turns.map(turn => turn.id));
  // A renderer update renumbers existing nodes and mounts old history, without a new submission.
  turns = turns.map(turn => ({ ...turn, index: turn.index + 2, mounted: true }));
  observers.forEach(notify => notify());
  expect(await worker.currentSubmissionEvidence(page, baseline)).toBeUndefined();
  expect([...(await worker.submissionDomState(page, baseline.domCache)).responseIdentities])
    .toEqual(["old-answer", "current-answer"]);
  expect(baseline.domCache.fullScans).toBe(2);
  // Changing a logical ID invalidates the cached snapshot; its display index is not authority.
  turns[2] = { ...turns[2]!, id: "new-user" };
  observers.forEach(notify => notify());
  expect(await worker.currentSubmissionEvidence(page, baseline)).toBe("user_turn");
  turns.push({ ...turns[3]!, index: 20 });
  observers.forEach(notify => notify());
  await expect(worker.submissionDomState(page, baseline.domCache)).rejects.toThrow("duplicate");
});

test("assistant tracking rebinds only one proven replacement after React detaches its node", () => {
  expect(chatGptReboundTurnIdentity(
    ["conversation-turn-1"],
    "conversation-turn-2",
    ["conversation-turn-1", "conversation-turn-2"],
  )).toBe("conversation-turn-2");
  expect(chatGptReboundTurnIdentity(
    ["conversation-turn-1"],
    "conversation-turn-2",
    ["conversation-turn-1", "conversation-turn-3"],
  )).toBe("conversation-turn-3");
  expect(() => chatGptReboundTurnIdentity(
    ["conversation-turn-1"],
    "conversation-turn-2",
    ["conversation-turn-1", "conversation-turn-3", "conversation-turn-4"],
  )).toThrow("2 new conversation turns");
});

test("power turn identity separates roles and keeps virtualized groups in the submission baseline", async () => {
  const { createWindow } = require("@mixmark-io/domino");
  const window = createWindow('<div data-turn-id-container="legacy"><section data-testid="conversation-turn-0" data-turn="assistant" data-turn-id="legacy"></section></div><div data-turn-key="history"></div><div data-turn-key="previous"><div data-user-message-bubble></div><h4 data-conversation-role="assistant"></h4><div data-turn-id-container="search-only"><section data-testid="conversation-turn-search" data-turn="assistant"><div data-message-author-role="assistant"></div></section></div></div>');
  const observers: (() => void)[] = [];
  const context = createContext({
    performance: { timeOrigin: 1 },
    document: {
      documentElement: window.document.documentElement,
      querySelectorAll: (selector: string) => Array.from(window.document.querySelectorAll(selector)),
    },
    MutationObserver: class {
      constructor(callback: () => void) { observers.push(callback); }
      observe(_element: unknown, options: { attributeFilter: string[] }) {
        expect(options.attributeFilter).toContain("data-turn-key");
        expect(options.attributeFilter).toContain("data-conversation-role");
      }
    },
  });
  const page = {
    evaluate: async (callback: Function, options: unknown) => runInContext(`(${callback.toString()})`, context)(options),
    locator: () => ({}),
  } as unknown as Page;
  const worker = Object.create(ChatGptBrowserWorker.prototype) as any;
  const baseline = await worker.captureSubmissionBaseline(page);
  expect(Array.from(baseline.initialTurnIdentities)).toEqual([
    "legacy", "group:user:history", "group:assistant:history", "group:user:previous", "group:assistant:previous",
  ]);
  window.document.querySelector('[data-turn-key="history"]').innerHTML = '<div data-user-message-bubble></div><h4 data-conversation-role="assistant"></h4>';
  observers.forEach(notify => notify());
  expect(await worker.currentSubmissionEvidence(page, baseline)).toBeUndefined();
  const next = window.document.createElement("div");
  next.setAttribute("data-turn-key", "next");
  next.innerHTML = '<div data-user-message-bubble></div>';
  window.document.body.appendChild(next);
  observers.forEach(notify => notify());
  expect(await worker.currentSubmissionEvidence(page, baseline)).toBe("user_turn");
  expect(chatGptNewTurnIdentity(baseline.initialTurnIdentities, (await worker.submissionDomState(page)).responseIdentities)).toBeUndefined();
  next.innerHTML += '<h4 data-conversation-role="assistant"></h4>';
  observers.forEach(notify => notify());
  expect(chatGptNewTurnIdentity(baseline.initialTurnIdentities, (await worker.submissionDomState(page)).responseIdentities)).toBe("group:assistant:next");
  window.document.body.appendChild(next.cloneNode(true));
  observers.forEach(notify => notify());
  await expect(worker.submissionDomState(page)).rejects.toThrow("duplicate conversation turn identities");
  window.document.body.lastChild.remove();
  next.setAttribute("data-turn-key", "");
  observers.forEach(notify => notify());
  await expect(worker.submissionDomState(page)).rejects.toThrow("no stable data-turn-key");
});

test("response caching rechecks CSS visibility without requiring a DOM mutation", async () => {
  const { createWindow } = require("@mixmark-io/domino");
  const dom = createWindow();
  const originalInnerText = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, "innerText");
  Object.defineProperty(dom.HTMLElement.prototype, "innerText", {
    configurable: true, get() { return this.textContent; },
  });
  // Domino collections predate iterable DOM collections; supply that browser API in the fixture.
  const prototypes = [dom.document.querySelectorAll(".markdown"), dom.document.body.children].map(Object.getPrototypeOf);
  for (const prototype of prototypes) Object.defineProperty(prototype, Symbol.iterator, {
    configurable: true, value: Array.prototype[Symbol.iterator],
  });
  try {
    for (const target of ["answer", "copy"]) {
      const window = createWindow('<article id="old"><button data-testid="copy-turn-action-button">Copy</button></article><article id="turn"><div class="markdown" id="answer">CODEX WEB GPT READY</div><button id="copy" data-testid="copy-turn-action-button">Copy</button></article>');
      let visible = false;
      const context = createContext({
        document: window.document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
        NodeFilter: window.NodeFilter, performance: { timeOrigin: 1 },
        getComputedStyle: (element: HTMLElement) => ({
          display: "block", visibility: "visible", opacity: element.id === target && !visible ? "0" : "1",
        }),
        MutationObserver: class { observe() {} },
      });
      const evaluationErrors: string[] = [];
      const locator = {
        evaluate: async (callback: Function, options: unknown) => {
          try { return runInContext(`(${callback.toString()})`, context)(window.document.getElementById("turn"), options); }
          catch (error) { evaluationErrors.push((error as Error).stack ?? String(error)); throw error; }
        },
        page: () => ({ isClosed: () => false }),
      };
      const worker = Object.create(ChatGptBrowserWorker.prototype) as {
        responseDomSnapshot(locator: unknown, cache: object): Promise<{ visibleText: string; completionActionVisible: boolean }>;
      };
      const cache = {} as { fullScans?: number; cacheHits?: number };
      const first = await worker.responseDomSnapshot(locator, cache);
      expect(evaluationErrors).toEqual([]);
      expect(first.completionActionVisible).toBeFalse();
      expect(first.visibleText).toBe(target === "answer" ? "" : "CODEX WEB GPT READY");
      await worker.responseDomSnapshot(locator, cache);
      expect(cache.fullScans).toBe(1);
      expect(cache.cacheHits).toBe(1);
      // A stylesheet/animation changes computed opacity; no subtree mutation occurs.
      visible = true;
      expect(await worker.responseDomSnapshot(locator, cache)).toMatchObject({
        visibleText: "CODEX WEB GPT READY", completionActionVisible: true,
      });
      expect(cache.fullScans).toBe(2);
      await worker.responseDomSnapshot(locator, cache);
      expect(cache.fullScans).toBe(2);
      expect(cache.cacheHits).toBe(2);
      visible = false;
      expect((await worker.responseDomSnapshot(locator, cache)).completionActionVisible).toBeFalse();
      expect(cache.fullScans).toBe(3);
    }
  } finally {
    for (const prototype of prototypes) delete prototype[Symbol.iterator];
    if (originalInnerText) Object.defineProperty(dom.HTMLElement.prototype, "innerText", originalInnerText);
    else delete dom.HTMLElement.prototype.innerText;
  }
});

test("browser turns run concurrently up to the five-tab limit", async () => {
  expect(MAX_CHATGPT_BROWSER_TABS).toBe(5);
  const releases = new Map<string, () => void>();
  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), {
    config: { browserHost: "managed-chrome" },
    activeRuns: new Map(),
    runExclusive: (turn: { traceId: string }) => new Promise<string>(resolve => {
      releases.set(turn.traceId, () => resolve(turn.traceId));
    }),
  }) as ChatGptBrowserWorker;
  const browserTurn = (traceId: string) => ({
    traceId,
    modelId: "chatgpt-web/high",
    capabilities: { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: true },
    prepare: async () => ({ text: traceId, images: [], release() {} }),
    onTextDelta() {},
  });

  const active = Array.from({ length: 5 }, (_unused, index) => worker.run(browserTurn(`trace_${index + 1}`)));
  await Promise.resolve();
  expect(releases.size).toBe(5);
  await expect(worker.run(browserTurn("trace_6"))).rejects.toThrow("at most 5 simultaneous browser turns");

  releases.get("trace_1")?.();
  await active[0];
  const sixth = worker.run(browserTurn("trace_6"));
  await Promise.resolve();
  expect(releases.has("trace_6")).toBeTrue();
  for (const traceId of ["trace_2", "trace_3", "trace_4", "trace_5", "trace_6"]) {
    releases.get(traceId)?.();
  }
  await Promise.all([...active.slice(1), sixth]);
});

test("browser turns have no absolute deadline unless one is explicitly configured", () => {
  const provider = { adapter: "chatgpt-web" as const, baseUrl: "browser://chatgpt" };
  expect(resolveBrowserConfig(provider).turnTimeoutMs).toBeUndefined();
  expect(resolveBrowserConfig({
    ...provider,
    chatgptWeb: { turnTimeoutMs: 123_000 },
  }).turnTimeoutMs).toBe(123_000);
  expect(() => resolveBrowserConfig({
    ...provider,
    chatgptWeb: { turnTimeoutMs: 0 },
  })).toThrow("turnTimeoutMs must be a positive finite number");
});

test("managed Chrome defaults follow the host platform", () => {
  expect(defaultChromeExecutable("darwin")).toBe("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  expect(defaultChromeExecutable("linux")).toBe("/usr/bin/google-chrome");
  expect(defaultChromeExecutable("win32", "D:\\Program Files")).toBe(
    "D:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  );
  const provider = { adapter: "chatgpt-web" as const, baseUrl: "browser://chatgpt" };
  expect(resolveBrowserConfig(provider).chromeExecutablePath).toBe(defaultChromeExecutable());
  expect(resolveBrowserConfig(provider).appName).toBe(CHATGPT_CONNECTOR_NAME);
});

test("browser configuration rejects the retired connector identity before opening a turn", () => {
  expect(() => resolveBrowserConfig({
    adapter: "chatgpt-web",
    baseUrl: "browser://chatgpt",
    chatgptWeb: { appName: "Codex Native" },
  })).toThrow(/requires a newly created connector named "Codex Native2".*do not rename or refresh/s);
});

test("connector verification reports a legacy-only ChatGPT menu as a migration error", async () => {
  const connectorMentionFailure = (ChatGptBrowserWorker.prototype as unknown as {
    connectorMentionFailure(menuRows: unknown, triggerAttempts: number): Promise<string>;
  }).connectorMentionFailure;
  const message = await connectorMentionFailure.call({
    config: { appName: CHATGPT_CONNECTOR_NAME },
    connectorMentionRowTitles: async () => ["Codex Native", "Another connector"],
  }, {}, 4);

  expect(message).toContain('Legacy ChatGPT connector "Codex Native" was found');
  expect(message).toContain('newly created connector named "Codex Native2"');
  expect(message).toContain('do not rename or refresh "Codex Native"');
  expect(message).not.toContain("Another connector");

  const mixedMessage = await connectorMentionFailure.call({
    config: { appName: CHATGPT_CONNECTOR_NAME },
    connectorMentionRowTitles: async () => ["Codex Native", "Codex Native2", "Private chat title"],
  }, {}, 4);
  expect(mixedMessage).not.toContain("Legacy ChatGPT connector");
  expect(mixedMessage).toContain('no row named "Codex Native2"');
  expect(mixedMessage).not.toContain("Private chat title");
});

test("browser stage timeout aborts late page acquisition", async () => {
  let acquisitionAborted = false;
  const runStage = (ChatGptBrowserWorker.prototype as unknown as {
    runStage<T>(
      traceId: string,
      stage: string,
      timeoutMs: number,
      action: (signal: AbortSignal) => Promise<T>,
    ): Promise<T>;
  }).runStage;

  const result = runStage.call(
    {},
    "trace_timeout",
    "browser_page",
    10,
    async (signal) => await new Promise<string>((resolve) => {
      signal.addEventListener("abort", () => {
        acquisitionAborted = true;
        resolve("late page");
      }, { once: true });
    }),
  );

  await expect(result).rejects.toThrow("ChatGPT browser stage timed out: browser_page");
  expect(acquisitionAborted).toBeTrue();
});

test("a mutating stage timeout waits for abort cleanup before returning", async () => {
  let cleanupComplete = false;
  let stageSettled = false;
  let releaseCleanup!: () => void;
  let markAbortSeen!: () => void;
  const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve; });
  const abortSeen = new Promise<void>(resolve => { markAbortSeen = resolve; });
  const runStage = (ChatGptBrowserWorker.prototype as unknown as {
    runStage<T>(
      traceId: string,
      stage: string,
      timeoutMs: number,
      action: (signal: AbortSignal) => Promise<T>,
      clock: { suspendedMs(): number },
      awaitAbortedActionSettlement: boolean,
    ): Promise<T>;
  }).runStage;

  const stage = runStage.call(
    {},
    "trace_cleanup",
    "prompt_attachment",
    10,
    async (signal) => {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      markAbortSeen();
      await cleanupGate;
      cleanupComplete = true;
      throw new DOMException("stage aborted", "AbortError");
    },
    { suspendedMs: () => 0 },
    true,
  ).finally(() => { stageSettled = true; });
  const outcome = stage.then(
    () => ({ error: undefined }),
    (error: unknown) => ({ error }),
  );

  await abortSeen;
  expect(stageSettled).toBeFalse();
  expect(cleanupComplete).toBeFalse();
  releaseCleanup();
  const { error } = await outcome;
  expect(error).toMatchObject({ message: "ChatGPT browser stage timed out: prompt_attachment" });
  expect(stageSettled).toBeTrue();
  expect(cleanupComplete).toBeTrue();
});

test("compaction retry submission evidence cannot make prompt-stage settlement unbounded", async () => {
  let evaluateStarted = false;
  const page = {
    evaluate: async () => {
      evaluateStarted = true;
      return await new Promise<never>(() => {});
    },
  } as any;
  const baseline = {
    domCache: {},
    initialTurnIdentities: [],
  } as any;
  const prototype = ChatGptBrowserWorker.prototype as unknown as {
    runStage<T>(
      traceId: string,
      stage: string,
      timeoutMs: number,
      action: (signal: AbortSignal) => Promise<T>,
      clock: { suspendedMs(): number },
      awaitAbortedActionSettlement: boolean,
    ): Promise<T>;
    attachPromptWithCompactionRetry(
      page: unknown,
      prompt: string,
      localTools: boolean,
      compaction: boolean,
      baseline: unknown,
      capture: undefined,
      signal: AbortSignal,
    ): Promise<void>;
    currentSubmissionEvidence(page: unknown, baseline: unknown, signal?: AbortSignal): Promise<unknown>;
    submissionDomState(page: unknown, cache?: unknown, signal?: AbortSignal): Promise<unknown>;
  };
  const fixture = {
    attachPrompt: async () => {
      throw new ChatGptPromptAttachmentIntegrityError("force compaction attachment retry");
    },
    currentSubmissionEvidence: prototype.currentSubmissionEvidence,
    submissionDomState: prototype.submissionDomState,
  };

  const result = prototype.runStage.call(
    {},
    "trace_compaction_retry_timeout",
    "prompt_attachment",
    10,
    signal => prototype.attachPromptWithCompactionRetry.call(
      fixture,
      page,
      "prompt",
      false,
      true,
      baseline,
      undefined,
      signal,
    ),
    { suspendedMs: () => 0 },
    true,
  );
  await expect(result).rejects.toThrow("ChatGPT browser stage timed out: prompt_attachment");
  expect(evaluateStarted).toBeTrue();
});

test("launcher page acquisition proves a nonzero operational viewport before DOM interaction", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const connect = workerSource.indexOf("const connection = await connectLauncherBrowserHost(");
  const viewport = workerSource.indexOf("await waitForOperationalChatGptViewport(connection.page, abortSignal);", connect);
  const acquired = workerSource.indexOf('await diagnostics.capture(page, "browser-page-acquired")', viewport);

  expect(connect).toBeGreaterThan(-1);
  expect(viewport).toBeGreaterThan(connect);
  expect(acquired).toBeGreaterThan(viewport);
  expect(workerSource).toContain("innerWidth >= width && innerHeight >= height");
});

test("Luna turns without a retained conversation never send connector identity alone", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const runExclusive = workerSource.slice(workerSource.indexOf("  private async runExclusive("));
  const connectorIdentity = runExclusive.indexOf("connectorIdentity: this.config.appName");
  expect(connectorIdentity).toBeGreaterThan(-1);
  expect(runExclusive.slice(connectorIdentity - 260, connectorIdentity)).toContain("turn.conversationKey");
  expect(runExclusive.slice(connectorIdentity - 260, connectorIdentity)).toContain("turn.nativeConnector");
});

test("chat preparation preserves page-read and composer errors instead of reporting an expired login", async () => {
  const prepare = (ChatGptBrowserWorker.prototype as unknown as {
    prepareChatSurface(page: unknown): Promise<unknown>;
  }).prepareChatSurface;
  for (const error of [new ChatGptBrowserObservationTimeoutError(5_000), new Error("ChatGPT composer is unavailable")]) {
    const page = { url: () => "https://chatgpt.com/" };
    await expect(prepare.call({ config: { useTemporaryChats: false }, activeComposer: async () => { throw error; } }, page)).rejects.toBe(error);
  }
});

test("missing connectors in Temporary Chat explain how to return to ordinary chats", async () => {
  const worker = Object.create(ChatGptBrowserWorker.prototype) as any;
  for (const useTemporaryChats of [false, true]) {
    worker.config = { useTemporaryChats, appName: "Codex Native2 DEV" };
    for (const titles of [[], ["Another connector"]]) {
      worker.connectorMentionRowTitles = async () => titles;
      const message = await worker.connectorMentionFailure({}, 1);
      expect(message.includes("turn off Settings → Temporary Chat")).toBe(useTemporaryChats);
      expect(message).toContain(titles.length ? "no row named" : "menu did not open");
    }
  }
});

test("cancelled chat preparation stops navigation and composer polling", async () => {
  const worker = Object.create(ChatGptBrowserWorker.prototype) as any;
  worker.config = { useTemporaryChats: false };
  for (const stage of ["before-navigation", "navigation", "composer"]) {
    const controller = new AbortController();
    let navigations = 0;
    let polls = 0;
    const composers = {
      filter() { return this; },
      async count() { polls += 1; controller.abort(); return 0; },
    };
    const page = {
      url: () => stage === "composer" ? "https://chatgpt.com/" : "about:blank",
      goto: () => { navigations += 1; controller.abort(); return new Promise(() => {}); },
      locator: () => composers,
    };
    if (stage === "before-navigation") controller.abort();
    await expect(worker.prepareChatSurface(page, undefined, controller.signal)).rejects.toThrow("aborted");
    expect(navigations).toBe(stage === "navigation" ? 1 : 0);
    expect(polls).toBe(stage === "composer" ? 1 : 0);
  }
});

test("a stalled DOM observation fails within its probe budget", async () => {
  expect(CHATGPT_BROWSER_OBSERVATION_PROBE_TIMEOUT_MS).toBe(5_000);
  expect(MAX_CHATGPT_BROWSER_PAGE_REBINDS).toBe(2);
  await expect(withChatGptBrowserObservationTimeout(
    new Promise<never>(() => {}),
    5,
  )).rejects.toBeInstanceOf(ChatGptBrowserObservationTimeoutError);

});

test("an accepted Full-mode send survives one stalled DOM probe and a later MCP batch without resending", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://issue-285-${Date.now()}-${Math.random()}`,
    chatgptWeb: {
      localToolsEnabled: true,
      solAvailable: true,
      extraHighAvailable: true, proAvailable: true,
      storageStatePath: `/tmp/issue-285-${Date.now()}-${Math.random()}.json`,
    },
  };
  type Baseline = {
    responseTurns: { last(): unknown };
    initialTurnIdentities: string[];
    domCache: Record<string, unknown>;
  };
  type Recovery = { page: Page; baseline: Baseline };
  const worker = ChatGptBrowserWorker.forProvider(provider) as unknown as {
    runStage<T>(
      traceId: string,
      stage: string,
      timeoutMs: number,
      action: (signal: AbortSignal) => Promise<T>,
    ): Promise<T>;
    activeComposer(page: Page): Promise<unknown>;
    submissionDomState(page: Page, cache: Record<string, unknown>): Promise<{
      userTurnCount: number;
      assistantTurnCount: number;
      visibleStopButtonCount: number;
      turnIdentities: string[];
      userIdentities: string[];
      responseIdentities: string[];
    }>;
    responseDomSnapshot(locator: unknown): Promise<{ visibleText: string }>;
    sendAttachedPrompt(
      page: Page,
      baseline: Baseline,
      capture?: (checkpoint: string) => Promise<void>,
      signal?: AbortSignal,
      progress?: ChatGptExternalTurnProgress,
      lifecycle?: { onSendActivated(): Promise<void>; onSubmitted(): void },
      tracker?: ChatGptCompletionTracker,
      recover?: (
        attempt: number,
        cause: ChatGptBrowserObservationTimeoutError,
        baseline: Baseline,
      ) => Promise<Recovery>,
    ): Promise<string>;
  };

  const hiddenLocator = {
    filter() { return this; },
    last() { return this; },
    getByText() { return this; },
    isVisible: async () => false,
  };
  const assistantLocator = { id: "assistant-turn" };
  const page = {
    isClosed: () => false,
    locator: (selector: string) => selector.startsWith("[data-turn-id=")
      ? assistantLocator
      : hiddenLocator,
  } as unknown as Page;
  let sendPresses = 0;
  const sendButton = {
    waitFor: async () => {},
    isEnabled: async () => true,
    press: async () => { sendPresses += 1; },
  };
  const composer = {
    locator: () => ({ locator: (selector: string) => { expect(selector).toBe(CHATGPT_SEND_BUTTON_SELECTOR); return sendButton; } }),
  };
  worker.activeComposer = async () => composer;

  let domObservations = 0;
  worker.submissionDomState = async () => {
    domObservations += 1;
    if (domObservations === 1) throw new ChatGptBrowserObservationTimeoutError(5_000);
    return {
      userTurnCount: 1,
      assistantTurnCount: 1,
      visibleStopButtonCount: 1,
      turnIdentities: ["conversation-turn-user", "conversation-turn-assistant"],
      userIdentities: ["conversation-turn-user"],
      responseIdentities: ["conversation-turn-assistant"],
    };
  };
  worker.responseDomSnapshot = async () => ({ visibleText: "tool preface" });

  const baseline: Baseline = {
    responseTurns: { last: () => hiddenLocator },
    initialTurnIdentities: [],
    domCache: {},
  };
  const reboundBaseline: Baseline = { ...baseline, domCache: {} };
  const progress = new ChatGptExternalTurnProgress();
  const completionTracker = new ChatGptCompletionTracker();
  const lifecycle: string[] = [];
  let recoveries = 0;
  let toolBatchRevision = 0;
  const evidence = await worker.runStage(
    "issue-285",
    "send",
    1_000,
    stageSignal => worker.sendAttachedPrompt(
      page,
      baseline,
      undefined,
      stageSignal,
      progress,
      {
        onSendActivated: async () => { lifecycle.push("activated"); },
        onSubmitted: () => { lifecycle.push("submitted"); },
      },
      completionTracker,
      async (attempt, cause, observedBaseline) => {
        recoveries += 1;
        expect(attempt).toBe(1);
        expect(cause).toBeInstanceOf(ChatGptBrowserObservationTimeoutError);
        expect(observedBaseline).toBe(baseline);
        toolBatchRevision = progress.recordToolBatch(1);
        return { page, baseline: reboundBaseline };
      },
    ),
  );

  expect(evidence).toBe("mcp_tool_call");
  expect(sendPresses).toBe(1);
  expect(domObservations).toBe(1);
  expect(recoveries).toBe(1);
  expect(lifecycle).toEqual(["activated", "submitted"]);
  // Acceptance must not dispatch tools before a pre-tool answer boundary can be read.
  const acknowledgementDeadline = new AbortController();
  const observation = progress.waitForToolBatchObservation(toolBatchRevision, acknowledgementDeadline.signal);
  acknowledgementDeadline.abort();
  await expect(observation).rejects.toMatchObject({ name: "AbortError" });
});

test("Bigger Context send activation keeps the outer stage budget instead of restoring a nested 20-second timeout", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://multipart-send-budget-${Date.now()}-${Math.random()}`,
    chatgptWeb: {
      localToolsEnabled: true,
      solAvailable: true,
      extraHighAvailable: true, proAvailable: true,
      storageStatePath: `/tmp/multipart-send-budget-${Date.now()}-${Math.random()}.json`,
    },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider) as unknown as {
    runStage<T>(
      traceId: string,
      stage: string,
      timeoutMs: number,
      action: (signal: AbortSignal) => Promise<T>,
    ): Promise<T>;
    activeComposer(page: Page): Promise<unknown>;
    waitForSubmissionAcceptedWithRecovery(): Promise<string>;
    sendAttachedPrompt(
      page: Page,
      baseline: unknown,
      capture?: (checkpoint: string) => Promise<void>,
      signal?: AbortSignal,
    ): Promise<string>;
  };
  const hiddenLocator = {
    filter() { return this; },
    last() { return this; },
    isVisible: async () => false,
  };
  const page = {
    isClosed: () => false,
    locator: () => hiddenLocator,
  } as unknown as Page;
  let pressOptions: { noWaitAfter?: boolean; signal?: AbortSignal; timeout?: number } | undefined;
  const sendButton = {
    waitFor: async () => {},
    isEnabled: async () => true,
    press: async (
      _key: string,
      options?: { noWaitAfter?: boolean; signal?: AbortSignal; timeout?: number },
    ) => {
      pressOptions = options;
      if (options?.timeout !== 0) throw new Error("nested locator timeout replaced the outer stage budget");
    },
  };
  worker.activeComposer = async () => ({
    locator: () => ({ locator: (selector: string) => { expect(selector).toBe(CHATGPT_SEND_BUTTON_SELECTOR); return sendButton; } }),
  });
  worker.waitForSubmissionAcceptedWithRecovery = async () => "user_turn";

  await expect(worker.runStage(
    "multipart-send-budget",
    "send",
    1_000,
    stageSignal => worker.sendAttachedPrompt(page, {}, undefined, stageSignal),
  )).resolves.toBe("user_turn");
  expect(pressOptions).toMatchObject({ noWaitAfter: true, timeout: 0 });
  expect(pressOptions?.signal).toBeInstanceOf(AbortSignal);
});

test.each(["low", "high"] as const)("GPT-6 Plus stages High but keeps the Instant exclusion (%s)", async reasoning => {
  const root = mkdtempSync(join(tmpdir(), "gpt6-context-"));
  const capabilities = { localToolsEnabled: false, solAvailable: true, extraHighAvailable: false, proAvailable: false };
  let released = false;
  let browserStages = 0;
  const prepared = { ...compileChatGptWebPrompt({
    modelId: CHATGPT_WEB_MODEL_ID, stream: true, options: { reasoning },
    context: { messages: [{ role: "user", content: "Keep the entire task.", timestamp: 1 }] },
  }, capabilities, undefined, { experimentalMultipartParts: 2 }), release() { released = true; } };
  const worker: any = ChatGptBrowserWorker.forProvider({
    adapter: "chatgpt-web", baseUrl: `browser://${root}`, chatgptWeb: { browserDiagnosticsPath: root },
  });
  worker.runStage = async () => { browserStages++; throw new Error("Test reached browser acquisition"); };
  try {
    await expect(worker.runBrowserTurn({
      traceId: "six_context", modelId: CHATGPT_WEB_MODEL_ID, modelFamily: "6", reasoning, capabilities,
      prepare: async () => prepared, onTextDelta() {}, onReasoningSummary() {},
    })).rejects.toThrow(reasoning === "low" ? "GPT-6 Instant uses standard context" : "Test reached browser acquisition");
    expect(browserStages).toBe(reasoning === "low" ? 0 : 1);
    expect(released).toBeTrue();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("two-part saved chats re-prove unchanged effort after the first message creates the conversation URL", async () => {
  const root = mkdtempSync(join(tmpdir(), "saved-chat-multipart-"));
  const capabilities = { localToolsEnabled: false, solAvailable: true, extraHighAvailable: false, proAvailable: false };
  const prepared = { ...compileChatGptWebPrompt({
    modelId: CHATGPT_WEB_MODEL_ID, stream: true, options: { reasoning: "low" },
    context: { systemPrompt: ["Keep literal paths."], messages: [
      { role: "user", content: "Read the first file.", timestamp: 1 },
      { role: "user", content: "Compare it with the second file.", timestamp: 2 },
    ] },
  }, capabilities, undefined, { experimentalMultipartParts: 2 }), release() {} };
  const worker: any = ChatGptBrowserWorker.forProvider({
    adapter: "chatgpt-web", baseUrl: `browser://${root}`,
    chatgptWeb: { browserDiagnosticsPath: root },
  });
  let url = "https://chatgpt.com/";
  const savedUrl = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001";
  const selections: string[] = [];
  const control = { innerText: async () => "Instant", getAttribute: async () => "false" };
  const controls: any = { filter: () => controls, count: async () => 1, first: () => control };
  const composer = { locator: () => ({ locator: () => controls }), isEditable: async () => true };
  const page = Object.assign(new EventEmitter(), {
    url: () => url, isClosed: () => false,
    evaluate: async () => { throw new Error("No real browser in the transport fixture"); },
    evaluateHandle: async () => ({ evaluate: async () => false, dispose: async () => {} }),
  });
  let sends = 0;
  const finished = new Error("final send reached with a current effort proof");
  Object.assign(worker, {
    prepareChatSurface: async (_page: unknown, _capture: unknown, signal?: AbortSignal) => { expect(signal).toBeInstanceOf(AbortSignal); },
    activeComposer: async () => composer,
    selectModelAndEffort: async () => {
      selections.push(url);
      return { ...resolveChatGptWebMultipartStagingMode(CHATGPT_WEB_MODEL_ID, capabilities, 100, 100),
        selection: { url, label: "Instant" } };
    },
    captureSubmissionBaseline: async () => ({}),
    attachPrompt: async () => {}, attachPromptWithCompactionRetry: async () => {}, attachFiles: async () => {},
    waitForNewAssistantTurn: async () => ({}),
    waitForMultipartAcknowledgement: async () => ({ identity: "stage:1" }),
    sendAttachedPrompt: async (_page: unknown, _baseline: unknown, _capture: unknown, _signal: unknown,
      _progress: unknown, lifecycle: { onSendActivated(): Promise<void> }) => {
      await lifecycle.onSendActivated();
      if (++sends === 2) throw finished;
      url = savedUrl;
      return "user_turn";
    },
  });
  try {
    await expect(worker.runBrowserTurn({
      traceId: "saved_multipart", modelId: CHATGPT_WEB_MODEL_ID, reasoning: "low", capabilities,
      prepare: async () => prepared, onTextDelta() {}, onReasoningSummary() {},
    }, undefined, page)).rejects.toBe(finished);
    expect(sends).toBe(2);
    expect(selections).toEqual(["https://chatgpt.com/", savedUrl]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("submission observation recovery resumes with rebound locators and is strictly bounded", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://submission-recovery-${Date.now()}-${Math.random()}`,
    chatgptWeb: { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: true },
  };
  type Evidence = "user_turn" | "assistant_turn" | "generation_running" | "mcp_tool_call";
  type Recovery = { page: Page; baseline: unknown };
  const worker = ChatGptBrowserWorker.forProvider(provider) as unknown as {
    waitForSubmissionAcceptedWithRecovery(
      page: Page,
      baseline: unknown,
      abortSignal?: AbortSignal,
      externalProgress?: unknown,
      initialToolBatchRevision?: number,
      completionTracker?: unknown,
      recoverObservation?: (
        attempt: number,
        cause: ChatGptBrowserObservationTimeoutError,
        baseline: unknown,
        abortSignal?: AbortSignal,
      ) => Promise<Recovery>,
    ): Promise<Evidence>;
    waitForSubmissionAccepted(page: Page, baseline: unknown): Promise<Evidence>;
  };

  const firstPage = { name: "first" } as unknown as Page;
  const reboundPage = { name: "rebound" } as unknown as Page;
  const firstBaseline = { name: "first" };
  const reboundBaseline = { name: "rebound" };
  const observations: Array<{ page: Page; baseline: unknown }> = [];
  worker.waitForSubmissionAccepted = async (page, baseline) => {
    observations.push({ page, baseline });
    if (observations.length === 1) throw new ChatGptBrowserObservationTimeoutError(5_000);
    return "assistant_turn";
  };
  const recoveries: Array<{ attempt: number; baseline: unknown }> = [];
  const evidence = await worker.waitForSubmissionAcceptedWithRecovery(
    firstPage,
    firstBaseline,
    undefined,
    undefined,
    0,
    undefined,
    async (attempt, _cause, baseline) => {
      recoveries.push({ attempt, baseline });
      return { page: reboundPage, baseline: reboundBaseline };
    },
  );
  expect(evidence).toBe("assistant_turn");
  expect(observations).toEqual([
    { page: firstPage, baseline: firstBaseline },
    { page: reboundPage, baseline: reboundBaseline },
  ]);
  expect(recoveries).toEqual([{ attempt: 1, baseline: firstBaseline }]);

  let boundedRecoveries = 0;
  worker.waitForSubmissionAccepted = async () => {
    throw new ChatGptBrowserObservationTimeoutError(5_000);
  };
  await expect(worker.waitForSubmissionAcceptedWithRecovery(
    firstPage,
    firstBaseline,
    undefined,
    undefined,
    0,
    undefined,
    async () => {
      boundedRecoveries += 1;
      return { page: reboundPage, baseline: reboundBaseline };
    },
  )).rejects.toThrow("submission DOM remained unresponsive after 2 same-page rebinds");
  expect(boundedRecoveries).toBe(2);
});

test("an accepted turn rebinds the missing assistant observation and acknowledges a tool batch that arrives during recovery", async () => {
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://assistant-recovery-${Date.now()}-${Math.random()}`,
    chatgptWeb: { localToolsEnabled: true, solAvailable: true, extraHighAvailable: true, proAvailable: true },
  };
  type Baseline = {
    initialTurnIdentities: string[];
    domCache: Record<string, unknown>;
  };
  type Recovery = { page: Page; baseline: Baseline };
  const worker = ChatGptBrowserWorker.forProvider(provider) as unknown as {
    waitForNewAssistantTurn(
      page: Page,
      baseline: Baseline,
      deadline: number | undefined,
      signal?: AbortSignal,
      externalProgress?: ChatGptExternalTurnProgress,
      graceMs?: number,
      completionTracker?: ChatGptCompletionTracker,
      recoverObservation?: (
        attempt: number,
        cause: ChatGptBrowserObservationTimeoutError,
        baseline: Baseline,
        signal?: AbortSignal,
      ) => Promise<Recovery>,
    ): Promise<{ identity: string; locator: unknown }>;
    submissionDomState(page: Page, cache: Record<string, unknown>): Promise<{
      turnIdentities: string[];
      userIdentities: string[];
      responseIdentities: string[];
    }>;
    responseDomSnapshot(): Promise<{ visibleText: string }>;
  };

  const hiddenLocator = {
    filter() { return this; },
    last() { return this; },
    isVisible: async () => false,
  };
  const assistantLocator = { id: "assistant-turn" };
  const makePage = (name: string) => ({
    name,
    isClosed: () => false,
    locator: (selector: string) => selector.startsWith("[data-turn-id=")
      ? assistantLocator
      : hiddenLocator,
  }) as unknown as Page;
  const firstPage = makePage("first");
  const reboundPage = makePage("rebound");
  const firstBaseline: Baseline = { initialTurnIdentities: [], domCache: {} };
  const reboundBaseline: Baseline = { initialTurnIdentities: [], domCache: {} };
  const progress = new ChatGptExternalTurnProgress();
  const completionTracker = new ChatGptCompletionTracker();
  const observedPages: Page[] = [];
  worker.submissionDomState = async (page) => {
    observedPages.push(page);
    if (page === firstPage) throw new ChatGptBrowserObservationTimeoutError(5_000);
    return {
      turnIdentities: ["conversation-turn-user", "conversation-turn-assistant"],
      userIdentities: ["conversation-turn-user"],
      responseIdentities: ["conversation-turn-assistant"],
    };
  };
  worker.responseDomSnapshot = async () => ({ visibleText: "tool preface" });

  let toolBatchRevision = 0;
  const binding = await worker.waitForNewAssistantTurn(
    firstPage,
    firstBaseline,
    undefined,
    undefined,
    progress,
    60_000,
    completionTracker,
    async (attempt, cause, baseline) => {
      expect(attempt).toBe(1);
      expect(cause).toBeInstanceOf(ChatGptBrowserObservationTimeoutError);
      expect(baseline).toBe(firstBaseline);
      toolBatchRevision = progress.recordToolBatch(1);
      return { page: reboundPage, baseline: reboundBaseline };
    },
  );

  expect(binding.identity).toBe("conversation-turn-assistant");
  expect(binding.locator).toBe(assistantLocator);
  expect(observedPages).toEqual([firstPage, reboundPage]);
  const acknowledgementDeadline = new AbortController();
  const timer = setTimeout(() => acknowledgementDeadline.abort(), 100);
  try {
    await expect(progress.waitForToolBatchObservation(
      toolBatchRevision,
      acknowledgementDeadline.signal,
    )).resolves.toBeUndefined();
  } finally {
    clearTimeout(timer);
  }
});

test("missing-assistant expiry checks fresh DOM after a delayed wake while preserving the turn deadline", async () => {
  type Baseline = { initialTurnIdentities: string[]; domCache: Record<string, unknown> };
  type State = { turnIdentities: string[]; userIdentities: string[]; responseIdentities: string[] };
  const hiddenLocator = {
    filter() { return this; },
    last() { return this; },
    isVisible: async () => false,
  };
  const assistantLocator = { id: "assistant" };
  const page = {
    isClosed: () => false,
    locator: (selector: string) => selector.startsWith("[data-turn-id=") ? assistantLocator : hiddenLocator,
  } as unknown as Page;
  const realDateNow = Date.now;
  try {
    for (const scenario of ["appeared", "missing", "turn-deadline", "running", "stopped"] as const) {
      let now = 1_000;
      Date.now = () => now;
      const worker = ChatGptBrowserWorker.forProvider({
        adapter: "chatgpt-web",
        baseUrl: `browser://assistant-expiry-${scenario}-${Math.random()}`,
        chatgptWeb: { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: true },
      }) as unknown as {
        waitForNewAssistantTurn(page: Page, baseline: Baseline, deadline: number | undefined): Promise<{
          identity: string; locator: unknown;
        }>;
        submissionDomState(): Promise<State>;
        waitForTurnDomOrExternalProgress(): Promise<void>;
      };
      let observations = 0;
      let waits = 0;
      worker.submissionDomState = async () => {
        observations += 1;
        return {
          turnIdentities: ["conversation-turn-user", "conversation-turn-assistant"],
          userIdentities: ["conversation-turn-user"],
          responseIdentities: waits > (scenario === "running" ? 1 : 0)
            && scenario !== "missing" && scenario !== "stopped" ? ["conversation-turn-assistant"] : [],
          visibleStopButtonCount: scenario === "running" || scenario === "turn-deadline"
            || (scenario === "stopped" && waits === 0) ? 1 : 0,
        };
      };
      worker.waitForTurnDomOrExternalProgress = async () => {
        if (++waits > (scenario === "running" ? 2 : 1)) throw new Error("missing response was allowed to wait past its grace");
        // Renderer or scheduler resumes after the response grace with a newly rendered turn.
        now += CHATGPT_RESPONSE_DOM_GRACE_MS + 1;
      };
      const result = worker.waitForNewAssistantTurn(
        page,
        { initialTurnIdentities: [], domCache: {} },
        scenario === "turn-deadline" ? now + CHATGPT_RESPONSE_DOM_GRACE_MS : undefined,
      );
      if (scenario === "appeared" || scenario === "running") {
        await expect(result).resolves.toMatchObject({ identity: "conversation-turn-assistant", locator: assistantLocator });
      } else {
        await expect(result).rejects.toThrow(scenario === "missing" || scenario === "stopped"
          ? "ChatGPT accepted the message but did not expose its assistant turn in the DOM"
          : "ChatGPT web turn timed out");
      }
      expect(observations).toBe(scenario === "turn-deadline" ? 1 : scenario === "running" ? 3 : 2);
      expect(waits).toBe(scenario === "running" ? 2 : 1);
    }
  } finally {
    Date.now = realDateNow;
  }
});

test("a failed stale-browser disconnect prevents the replacement connection", async () => {
  let replacementAttempts = 0;
  const disconnectFailure = new Error("stale CDP transport did not close");

  await expect(connectAfterClosingBrowserConnection(
    { close: async () => { throw disconnectFailure; } },
    async () => {
      replacementAttempts += 1;
      return "replacement";
    },
  )).rejects.toBe(disconnectFailure);

  expect(replacementAttempts).toBe(0);
});

test("closing the launcher page is an immediate terminal turn error", async () => {
  const responseDomSnapshot = (ChatGptBrowserWorker.prototype as unknown as {
    responseDomSnapshot(responseTurn: unknown): Promise<unknown>;
  }).responseDomSnapshot;
  const responseTurn = {
    evaluate: async () => { throw new Error("Target page has been closed"); },
    page: () => ({ isClosed: () => true }),
  };

  const error = await responseDomSnapshot.call({}, responseTurn).catch(cause => cause);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({
    status: 499,
    errorType: "client_closed_request",
    code: "client_cancelled",
    retryable: false,
  });
  expect((error as Error).message).toContain("turn was cancelled");
});

test("active composer resolution waits for exactly one visible editor", async () => {
  const composer = { id: "active" };
  const counts = [2, 1];
  const visibleComposers = {
    count: async () => counts.shift() ?? 1,
    first: () => composer,
  };
  const page = {
    locator: () => ({
      filter: (options: { visible: boolean }) => {
        expect(options).toEqual({ visible: true });
        return visibleComposers;
      },
    }),
  };
  const activeComposer = (ChatGptBrowserWorker.prototype as unknown as {
    activeComposer(page: unknown, timeoutMs?: number): Promise<unknown>;
  }).activeComposer;

  expect(await activeComposer.call({}, page, 500)).toBe(composer);
});

test("composer verification ignores icon markup while preserving the exact prompt and live editor", async () => {
  const { createWindow } = require("@mixmark-io/domino");
  const links = Array.from({ length: 6 }, (_, index) => `https://drive.google.com/file/d/example-${index}`);
  const icon = '<svg><title>Drive</title><desc>File icon</desc><style>@supports (color:color(display-p3 1 1 1)){}</style>  <g><path d="M0 0"/></g></svg>';
  const literal = '<svg><text>Keep this code</text></svg> <style>body { color: red }</style> <script>example()</script>';
  const window = createWindow('<div id="composer"><p></p><p></p><p></p><p></p></div>');
  const composer = window.document.getElementById("composer");
  const paragraphs = composer.children;
  paragraphs[0].innerHTML = '<span data-id="plugin:example" data-keyword="Codex Native2">Codex Native2</span>'
    + '<span data-inline-selection-pill-cursor-target>\u200b</span>'
    + links.map(url => `<a href="${url}"><span contenteditable="false">${icon}</span>${url}</a>`).join(" ");
  paragraphs[1].textContent = literal;
  paragraphs[3].innerHTML = '  Keep  two spaces, 日本語 and <span contenteditable="false">ordinary rich text</span>.';
  // Non-rendering style/script nodes can also occur outside the icon itself.
  for (const tag of ["style", "script"]) {
    const decoration = window.document.createElement(tag);
    decoration.textContent = "not prompt text";
    composer.appendChild(decoration);
  }
  const expected = `${links.join(" ")}\n${literal}\n\n  Keep  two spaces, 日本語 and ordinary rich text.`;
  const original = composer.innerHTML;
  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), {
    activeComposer: async () => ({ evaluate: async (callback: Function) => callback(composer) }),
  }) as {
    attachedPromptText(page: unknown): Promise<string>;
    assertPromptAttached(page: unknown, prompt: string): Promise<void>;
    promptTextEquivalent(expected: string, observed: string): boolean;
  };
  expect(await worker.attachedPromptText({})).toBe(expected);
  await expect(worker.assertPromptAttached({}, expected)).resolves.toBeUndefined();
  expect(composer.innerHTML).toBe(original);
  expect(composer.querySelectorAll("svg").length).toBe(6);

  // Decorations are ignored; a changed URL, missing text or extra ordinary
  // non-editable content must still fail the existing integrity comparison.
  for (const [variant, mutate] of [
    () => { composer.querySelector("a").lastChild.textContent += "/changed"; },
    () => { composer.querySelectorAll("p")[1].textContent = literal.slice(0, -1); },
    () => { composer.querySelectorAll("p")[3].querySelector("span").textContent += " unexpected"; },
  ].entries()) {
    composer.innerHTML = original;
    mutate();
    expect({ variant, equivalent: worker.promptTextEquivalent(expected, await worker.attachedPromptText({})) })
      .toEqual({ variant, equivalent: false });
  }
});

test("prompt verification accepts Lexical NBSP preservation without weakening other mismatches", async () => {
  // Lexical may preserve indentation as alternating NBSP and ASCII spaces while keeping the same
  // UTF-16 length; that representation is equivalent only for whitespace runs.
  const expected = `prefix C\\n${" ".repeat(24)}suffix`;
  const observed = `prefix C\\n${"\u00A0 ".repeat(12)}suffix`;

  expect(observed.length).toBe(expected.length);
  expect(observed).not.toBe(expected);

  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), {
    attachedPromptText: async () => observed,
  }) as ChatGptBrowserWorker;

  const promptTextEquivalent = (ChatGptBrowserWorker.prototype as unknown as {
    promptTextEquivalent(expected: string, observed: string): boolean;
  }).promptTextEquivalent;

  expect(promptTextEquivalent.call(worker, expected, observed)).toBeTrue();

  // The allowance is intentionally directional and restricted to repeated ASCII-space runs.
  expect(promptTextEquivalent.call(worker, "a  b", "a\u00A0 b")).toBeTrue();
  expect(promptTextEquivalent.call(worker, "a b", "a\u00A0b")).toBeFalse();
  expect(promptTextEquivalent.call(worker, "a\u00A0b", "a b")).toBeFalse();

  // Other whitespace and same-length text mutations must remain fail closed.
  expect(promptTextEquivalent.call(worker, "a b", "a\tb")).toBeFalse();
  expect(promptTextEquivalent.call(worker, "a\nb", "a b")).toBeFalse();
  expect(promptTextEquivalent.call(worker, "abc", "abd")).toBeFalse();
  expect(promptTextEquivalent.call(worker, "abc", "ab")).toBeFalse();

  const assertPromptAttached = (ChatGptBrowserWorker.prototype as unknown as {
    assertPromptAttached(
      page: Page,
      prompt: string,
      abortSignal?: AbortSignal,
    ): Promise<void>;
  }).assertPromptAttached;

  await expect(
    assertPromptAttached.call(worker, {} as Page, expected),
  ).resolves.toBeUndefined();
});

test("large Markdown-rich context uses one plain-text editing command before exact verification", async () => {
  const prompt = [
    "Act as the model backend for the Codex task encoded below.",
    "```ts",
    `const payload = ${JSON.stringify("x".repeat(220_000))};`,
    "```",
    "Inspect `document.docx` exactly.",
  ].join("\n");
  const calls: Array<[string, unknown?]> = [];
  let asserted = "";
  const composer = {
    fill: async (value: string) => { calls.push(["fill", value]); },
    focus: async () => { calls.push(["focus"]); },
    evaluate: async (fn: unknown, value: string, options: unknown) => {
      calls.push(["evaluateFn", (fn as { name?: string })?.name]);
      calls.push(["evaluate", value]);
      calls.push(["evaluateOptions", options]);
      expect(typeof fn).toBe("function");
      return true;
    },
  };
  const attachPrompt = (ChatGptBrowserWorker.prototype as unknown as {
    attachPrompt(page: unknown, prompt: string, localTools: boolean): Promise<void>;
  }).attachPrompt;
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string): Promise<void>;
  }).insertPromptText;

  await attachPrompt.call({
    activeComposer: async () => composer,
    clearComposerViaKeyboard: async () => { calls.push(["fill", ""]); },
    focusComposer: async () => { calls.push(["focus"]); },
    insertPromptText,
    assertPromptAttached: async (_page: unknown, value: string) => { asserted = value; },
  }, dialogPage("").page, prompt, false);

  expect(calls[0]).toEqual(["fill", ""]);
  expect(calls.filter(call => call[0] === "evaluateFn")).toEqual([["evaluateFn", "replacePlainTextInComposer"]]);
  expect(calls.filter(call => call[0] === "evaluate")).toEqual([["evaluate", prompt]]);
  expect(calls.filter(call => call[0] === "evaluateOptions")).toEqual([
    ["evaluateOptions", { timeout: 20_000 }],
  ]);
  expect(asserted).toBe(prompt);
});

test("plain-text editing command fails closed when the focused composer rejects it", async () => {
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string, abortSignal?: AbortSignal): Promise<void>;
  }).insertPromptText;
  const composer = {
    focus: async () => {},
    evaluate: async () => false,
  };

  await expect(insertPromptText.call({
    activeComposer: async () => composer,
    focusComposer: async () => {},
  }, {}, "literal `markdown`"))
    .rejects.toThrow("rejected the plain-text editing command");
});

test("compaction prompt attachment retries once only before submission evidence", async () => {
  const attachWithRetry = (ChatGptBrowserWorker.prototype as unknown as {
    attachPromptWithCompactionRetry(
      page: unknown,
      prompt: string,
      localTools: boolean,
      compaction: boolean,
      baseline: unknown,
      captureDiagnostic?: (checkpoint: string) => Promise<void>,
    ): Promise<void>;
  }).attachPromptWithCompactionRetry;
  const baseline = {
    userTurns: {},
    responseTurns: {},
  };
  let attempts = 0;
  let resets = 0;
  const checkpoints: string[] = [];

  await attachWithRetry.call({
    attachPrompt: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new ChatGptPromptAttachmentIntegrityError(
          "ChatGPT composer did not preserve the complete prompt (expectedChars=16000, actualChars=0, commonPrefixChars=0)",
        );
      }
    },
    currentSubmissionEvidence: async () => undefined,
    resetCompactionComposerForRetry: async () => { resets += 1; },
  }, {}, "compact prompt", false, true, baseline, async checkpoint => { checkpoints.push(checkpoint); });

  expect(attempts).toBe(2);
  expect(resets).toBe(1);
  expect(checkpoints).toEqual(["prompt-attachment-integrity-retry"]);

  let duplicateAttempts = 0;
  await expect(attachWithRetry.call({
    attachPrompt: async () => {
      duplicateAttempts += 1;
      throw new ChatGptPromptAttachmentIntegrityError("composer cleared");
    },
    currentSubmissionEvidence: async () => "user_turn",
    resetCompactionComposerForRetry: async () => { throw new Error("must not reset"); },
  }, {}, "compact prompt", false, true, baseline)).rejects.toThrow(
    "ChatGPT changed while the compaction prompt was being prepared",
  );
  expect(duplicateAttempts).toBe(1);

  let normalAttempts = 0;
  await expect(attachWithRetry.call({
    attachPrompt: async () => {
      normalAttempts += 1;
      throw new ChatGptPromptAttachmentIntegrityError("composer cleared");
    },
  }, {}, "normal prompt", false, false, baseline)).rejects.toThrow("composer cleared");
  expect(normalAttempts).toBe(1);
});

test("prompt insertion stops before touching the composer when its stage is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  let resolvedComposer = false;
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string, abortSignal?: AbortSignal): Promise<void>;
  }).insertPromptText;

  await expect(insertPromptText.call({
    activeComposer: async () => {
      resolvedComposer = true;
      throw new Error("must not resolve composer");
    },
  }, {}, "large prompt", controller.signal))
    .rejects.toThrow("aborted");
  expect(resolvedComposer).toBeFalse();
});

test("selected connector identity does not depend on its visible pill text", async () => {
  const { createDocument } = require("@mixmark-io/domino");
  const worker = Object.create(ChatGptBrowserWorker.prototype) as any;
  worker.config = { appName: "Codex Native2" };
  const selected = async (html: string) => {
    const document = createDocument(`<div id="composer">${html}</div>`);
    const composer = {
      locator: (selector: string) => ({
        filter: (options: { hasText?: string; visible?: boolean }) => ({
          evaluateAll: async (read: (elements: Element[]) => unknown) => read(
            Array.from(document.querySelectorAll(selector) as NodeListOf<Element>)
              .filter(element => !options.visible || !element.hasAttribute("hidden"))
              .filter(element => !options.hasText || element.textContent?.includes(options.hasText)),
          ),
        }),
      }),
    };
    return worker.connectorIsSelected(composer);
  };
  const pill = '<span data-id="plugin:configured" data-keyword="Codex Native2">表示名</span>';
  expect(await selected(pill)).toBeTrue();
  expect(await selected('<span data-id="plugin:other" data-keyword="Other">Codex Native2</span>')).toBeFalse();
  expect(await selected('<span data-id="unrelated" data-keyword="Codex Native2">Codex Native2</span>')).toBeFalse();
  expect(await selected(pill.replace('<span ', '<span hidden '))).toBeFalse();
  await expect(selected(pill + pill)).rejects.toThrow("duplicate");
  const powerPill = '<span app-mention-path="app://configured" app-mention-display-name="Codex Native2" contenteditable="false">表示名</span>';
  expect(await selected(powerPill)).toBeTrue();
  expect(await selected(powerPill.replace('app://configured', 'https://example.com'))).toBeFalse();
  expect(await selected(powerPill.replace('contenteditable="false"', 'contenteditable="true"'))).toBeFalse();
  expect(await selected(powerPill.replace('app-mention-display-name="Codex Native2"', 'app-mention-display-name="Other"'))).toBeFalse();
  await expect(selected(pill + powerPill)).rejects.toThrow("duplicate");
});

test("connector selection re-resolves the active composer after ChatGPT replaces it", async () => {
  const calls: Array<[string, string?]> = [];
  let connectorSelected = false;
  const appResult = {
    waitFor: async () => { calls.push(["waitForResult"]); },
    count: async () => 1,
    getAttribute: async (name: string) => name === "data-highlighted" ? "" : null,
  };
  const selectedConnector = {
    waitFor: async () => {
      expect(connectorSelected).toBeTrue();
      calls.push(["waitForSelectedConnector"]);
    },
    count: async () => 1,
  };
  const selectedComposer = {
    locator: (selector: string) => {
      expect(selector).toBe('[data-id^="plugin:"][data-keyword]');
      return {
        filter: (options: { hasText: string; visible: boolean }) => {
          expect(options).toEqual({ hasText: "Codex Native2", visible: true });
          return selectedConnector;
        },
      };
    },
  };
  const initialComposer = {
    fill: async (value: string) => { calls.push(["fill", value]); },
    focus: async () => { calls.push(["focus"]); },
    pressSequentially: async (value: string, options: { delay: number; signal?: AbortSignal; timeout: number }) => {
      expect(options).toEqual({ delay: 25, signal: undefined, timeout: 10_000 });
      calls.push(["pressSequentially", value]);
    },
    press: async (key: string) => {
      expect(key).toBe("Enter");
      connectorSelected = true;
      calls.push(["press"]);
    },
  };
  const page = {
    url: () => "https://chatgpt.com/",
    getByText: (text: string, options: { exact: boolean }) => {
      expect(text).toBe("Codex Native2");
      expect(options).toEqual({ exact: true });
      return { exactConnectorLabel: true };
    },
    locator: (selector: string) => {
      if (selector.includes("__menu-item")) {
        return {
          evaluateAll: async () => [],
          filter: (options: { has: unknown }) => {
            expect(options).toEqual({ has: { exactConnectorLabel: true } });
            return appResult;
          },
        };
      }
      throw new Error(`Unexpected locator: ${selector}`);
    },
  };
  const selectConnector = (ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown): Promise<unknown>;
  }).selectConnector;

  let activeComposerCalls = 0;
  const resolved = await selectConnector.call({
    config: { appName: "Codex Native2" },
    connectorIsSelected: async () => connectorSelected,
    selectedConnectorControl: () => selectedConnector,
    clearComposerViaKeyboard: async () => { calls.push(["fill", ""]); },
    clearChatGptComposerState: async () => { calls.push(["fill", ""]); },
    focusComposer: async () => { calls.push(["focus"]); },
    activeComposer: async () => {
      activeComposerCalls += 1;
      return connectorSelected ? selectedComposer : initialComposer;
    },
  }, page);

  expect(resolved).toBe(selectedComposer);
  expect(activeComposerCalls).toBe(3);
  expect(calls).toEqual([
    ["fill", ""],
    ["fill", ""],
    ["focus"],
    ["pressSequentially", "@codex"],
    ["waitForResult"],
    ["press"],
    ["waitForSelectedConnector"],
  ]);
});

test("connector selection moves highlight to the exact hidden-viewport row before Enter", async () => {
  const keys: string[] = [];
  let arrowCount = 0;
  let selected = false;
  const selectedConnector = { waitFor: async () => {} };
  const appResult = {
    waitFor: async () => {},
    count: async () => 1,
    getAttribute: async () => arrowCount >= 2 ? "" : null,
  };
  const menuRows = {
    evaluateAll: async () => [],
    filter: (options: { visible?: boolean }) => options.visible
      ? { count: async () => 3 }
      : appResult,
  };
  const initialComposer = {
    fill: async () => {},
    focus: async () => {},
    pressSequentially: async () => {},
    press: async (key: string) => {
      keys.push(key);
      if (key === "ArrowDown") arrowCount += 1;
      if (key === "Enter") selected = true;
    },
  };
  const selectedComposer = { selected: true };
  const page = {
    url: () => "https://chatgpt.com/",
    getByText: () => ({ exactConnectorLabel: true }),
    locator: () => menuRows,
  };
  const selectConnector = (ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown): Promise<unknown>;
  }).selectConnector;

  await expect(selectConnector.call({
    config: { appName: "Codex Native2 DEV" },
    connectorIsSelected: async () => selected,
    selectedConnectorControl: () => selectedConnector,
    clearComposerViaKeyboard: async () => {},
    clearChatGptComposerState: async () => {},
    focusComposer: async () => {},
    activeComposer: async () => selected ? selectedComposer : initialComposer,
  }, page)).resolves.toBe(selectedComposer);
  expect(keys).toEqual(["ArrowDown", "ArrowDown", "Enter"]);
});

test("repeated connector verification reuses its selected pill before clearing the composer", async () => {
  let fillCalls = 0;
  const selectedComposer = {
    fill: async () => { fillCalls += 1; },
  };
  const page = {
    url: () => "https://chatgpt.com/",
    getByText: () => ({ exactConnectorLabel: true }),
    locator: () => ({ filter: () => ({}) }),
  };
  const checkpoints: string[] = [];
  const selectConnector = (ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown, capture?: (checkpoint: string) => Promise<void>): Promise<unknown>;
  }).selectConnector;

  await expect(selectConnector.call({
    config: { appName: "Codex Native2 DEV" },
    activeComposer: async () => selectedComposer,
    connectorIsSelected: async () => true,
    attachedPromptText: async () => "",
  }, page, async checkpoint => { checkpoints.push(checkpoint); })).resolves.toBe(selectedComposer);

  expect(fillCalls).toBe(0);
  expect(checkpoints).toEqual(["connector-already-selected"]);
});

test("connector selection retriggers the complete mention after a fresh-page hydration miss", async () => {
  const calls: string[] = [];
  let menuAttempt = 0;
  let selected = false;
  const timeout = new Error("menu not hydrated");
  timeout.name = "TimeoutError";
  const selectedConnector = {
    waitFor: async () => {
      expect(selected).toBeTrue();
      calls.push("selected");
    },
    count: async () => 1,
  };
  const appResult = {
    waitFor: async () => {
      menuAttempt += 1;
      calls.push(`menu:${menuAttempt}`);
      if (menuAttempt === 1) throw timeout;
    },
    count: async () => 1,
    getAttribute: async (name: string) => name === "data-highlighted" ? "" : null,
  };
  const selectedComposer = {
    locator: () => ({ filter: () => selectedConnector }),
  };
  const initialComposer = {
    fill: async () => { calls.push("clear"); },
    focus: async (_options?: { signal?: AbortSignal }) => { calls.push("focus"); },
    pressSequentially: async (value: string) => {
      expect(value).toBe("@codex");
      calls.push("type");
    },
    press: async (key: string) => {
      expect(key).toBe("Enter");
      selected = true;
      calls.push("activate");
    },
  };
  const page = {
    url: () => "https://chatgpt.com/",
    getByText: () => ({ exactConnectorLabel: true }),
    locator: (selector: string) => selector.includes("__menu-item")
      ? { filter: () => appResult, evaluateAll: async () => [] }
      : (() => { throw new Error(`Unexpected locator: ${selector}`); })(),
  };
  const selectConnector = (ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown): Promise<unknown>;
  }).selectConnector;

  let activeComposerCalls = 0;
  await selectConnector.call({
    config: { appName: "Codex Native2" },
    connectorIsSelected: async () => selected,
    connectorMentionRowTitles: async () => [],
    selectedConnectorControl: () => selectedConnector,
    clearComposerViaKeyboard: async () => { calls.push("clear"); },
    clearChatGptComposerState: async () => { calls.push("clear"); },
    focusComposer: async () => { calls.push("focus"); },
    activeComposer: async () => {
      activeComposerCalls += 1;
      return selected ? selectedComposer : initialComposer;
    },
  }, page);

  expect(calls).toEqual([
    "clear",
    "clear", "focus", "type", "menu:1",
    "clear", "focus", "type", "menu:2",
    "activate", "selected",
  ]);
});

test("connector verification preserves the host-refreshed catalog evidence", async () => {
  const calls: string[] = [];
  const diagnosticsRoot = mkdtempSync(join(tmpdir(), "cgw-catalog-verification-"));
  const catalogFresh = false;
  let selected = false;
  let now = Date.now();
  const realDateNow = Date.now;
  const timeout = new Error("stale catalog");
  timeout.name = "TimeoutError";
  const selectedConnector = {
    waitFor: async () => { calls.push("selected"); },
  };
  const appResult = {
    waitFor: async () => {
      calls.push(`menu:${catalogFresh ? "fresh" : "stale"}`);
      if (!catalogFresh) {
        now += 2_501;
        throw timeout;
      }
    },
    count: async () => catalogFresh ? 1 : 0,
    getAttribute: async (name: string) => name === "data-highlighted" ? "" : null,
  };
  const visibleRows = {
    allInnerTexts: async () => catalogFresh ? ["Codex Native2"] : ["Another connector"],
  };
  const menuRows = {
    filter: (options: { has?: unknown; visible?: boolean }) => options.visible ? visibleRows : appResult,
  };
  const initialComposer = {
    fill: async () => { calls.push("clear"); },
    focus: async () => { calls.push("focus"); },
    pressSequentially: async () => { calls.push("type"); },
  };
  const selectedComposer = { selected: true };
  const page = {
    url: () => "https://chatgpt.com/",
    reload: async () => { calls.push("reload"); },
    getByText: () => ({ exactConnectorLabel: true }),
    locator: () => menuRows,
    evaluate: async () => ({
      url: "https://chatgpt.com/",
      title: "ChatGPT",
      viewport: { width: 800, height: 600 },
      surfaceId: null,
      bodyTextChars: 0,
      composer: { visibleCount: 1, textChars: [0], selectedConnectors: [] },
      effortControls: [],
      effortItems: [],
      menus: [],
      connectorRows: [],
      overlays: [],
      turns: { user: 0, assistant: [] },
    }),
    keyboard: {
      press: async (key: string) => {
        expect(key).toBe("Enter");
        selected = true;
        calls.push("activate");
      },
    },
  };
  const prototype = ChatGptBrowserWorker.prototype as unknown as {
    clearChatGptComposerState(page: unknown): Promise<void>;
    connectorMentionFailure(menuRows: unknown, triggerAttempts: number): Promise<string>;
    connectorMentionRowTitles(menuRows: unknown): Promise<string[]>;
    selectConnector(page: unknown, capture?: unknown, refresh?: boolean): Promise<unknown>;
    verifyConnectorExclusive(): Promise<string>;
  };
  let prepared = 0;
  const fixture = {
    config: { appName: "Codex Native2", browserDiagnosticsPath: diagnosticsRoot },
    ensurePage: async () => page,
    prepareChatSurface: async () => {
      prepared += 1;
      calls.push(`prepare:${prepared}`);
    },
    activeComposer: async () => selected ? selectedComposer : initialComposer,
    connectorIsSelected: async () => selected,
    connectorMentionFailure: prototype.connectorMentionFailure,
    connectorMentionRowTitles: prototype.connectorMentionRowTitles,
    clearChatGptComposerState: async () => { await initialComposer.fill(); },
    clearComposerViaKeyboard: async () => {},
    focusComposer: async () => {},
    selectedConnectorControl: () => selectedConnector,
    selectConnector: prototype.selectConnector,
  };

  Date.now = () => now;
  try {
    await expect(prototype.verifyConnectorExclusive.call(fixture)).rejects.toThrow(
      'connector menu opened but exposed no row named "Codex Native2"',
    );
    expect(prepared).toBe(1);
    expect(calls.filter(call => call === "reload")).toEqual([]);
    expect(calls.filter(call => call === "menu:stale")).toHaveLength(MAX_CHATGPT_CONNECTOR_TRIGGER_ATTEMPTS);
    expect(calls).not.toContain("menu:fresh");
  } finally {
    Date.now = realDateNow;
    rmSync(diagnosticsRoot, { recursive: true, force: true });
  }
});

for (const mode of [undefined, "structural", "1"]) test(`connector failure persists safe checkpoints with diagnostic mode ${mode ?? "default"}`, async () => {
  const diagnosticsRoot = mkdtempSync(join(tmpdir(), "cgw-connector-verification-"));
  const previousCapture = process.env.CODEX_CHATGPT_WEB_BROWSER_DIAGNOSTICS;
  if (mode) process.env.CODEX_CHATGPT_WEB_BROWSER_DIAGNOSTICS = mode;
  else delete process.env.CODEX_CHATGPT_WEB_BROWSER_DIAGNOSTICS;
  let screenshots = 0;
  let diagnosticProbes = 0;
  const page = {
    screenshot: async () => { screenshots += 1; return Buffer.from("diagnostic screenshot fixture"); },
    locator: () => ({ evaluateAll: async () => { ++diagnosticProbes; return []; } }),
    evaluate: async () => {
      ++diagnosticProbes;
      return {
        url: "https://chatgpt.com/c/private-conversation",
        title: "private task title",
        viewport: { width: 800, height: 600 },
        surfaceId: null,
        bodyTextChars: 0,
        composer: { visibleCount: 1, textChars: [6], selectedConnectors: [] },
        effortControls: [],
        effortItems: [],
        menus: [],
        connectorRows: [],
        overlays: [],
        turns: { user: 0, assistant: [] },
      };
    },
  };
  const failure = new Error("connector proof failed");
  const verifyConnectorExclusive = (ChatGptBrowserWorker.prototype as unknown as {
    verifyConnectorExclusive(traceId: string): Promise<string>;
  }).verifyConnectorExclusive;

  try {
    await expect(verifyConnectorExclusive.call({
      config: { appName: "Codex Native2", browserDiagnosticsPath: diagnosticsRoot },
      ensurePage: async () => page,
      prepareChatSurface: async (_page: unknown, capture: (checkpoint: string) => Promise<void>) => {
        await capture("composer-ready");
      },
      selectConnector: async (_page: unknown, capture: (checkpoint: string) => Promise<void>) => {
        await capture("connector-mention-triggered");
        throw failure;
      },
    }, "verify_contract_trace")).rejects.toBe(failure);

    const [traceDirectory] = readdirSync(diagnosticsRoot);
    expect(traceDirectory).toStartWith("verify_contract_trace-");
    const files = readdirSync(join(diagnosticsRoot, traceDirectory!));
    expect(JSON.parse(readFileSync(join(diagnosticsRoot, traceDirectory!, ".trace-state"), "utf8")).status).toBe("failed");
    expect(screenshots).toBe(mode === "1" ? 4 : 0);
    expect(diagnosticProbes).toBe(mode ? 16 : 4);
    expect(files.filter(name => name.endsWith(".png"))).toHaveLength(screenshots);
    const checkpoints = files
      .filter(name => name.endsWith(".json"))
      .sort()
      .map(name => JSON.parse(readFileSync(join(diagnosticsRoot, traceDirectory!, name), "utf8")));
    expect(checkpoints.map(checkpoint => checkpoint.checkpoint)).toEqual([
      "connector-verification-started",
      "composer-ready",
      "connector-mention-triggered",
      "connector-verification-failed",
    ]);
    expect(checkpoints[0].state !== undefined).toBe(Boolean(mode));
    expect(checkpoints.at(-1)).toMatchObject({
      traceId: "verify_contract_trace",
      error: "connector proof failed",
      state: { composer: { visibleCount: 1, textChars: [6] } },
    });
    expect(JSON.stringify(checkpoints)).not.toContain("private");
  } finally {
    if (previousCapture === undefined) delete process.env.CODEX_CHATGPT_WEB_BROWSER_DIAGNOSTICS;
    else process.env.CODEX_CHATGPT_WEB_BROWSER_DIAGNOSTICS = previousCapture;
    rmSync(diagnosticsRoot, { recursive: true, force: true });
  }
});

test("connector verification prepares an ordinary chat and clears its selection", async () => {
  const diagnosticsRoot = mkdtempSync(join(tmpdir(), "cgw-connector-verification-success-"));
  const calls: string[] = [];
  const page = {
    evaluate: async () => ({
      location: { origin: "https://chatgpt.com", pathSegments: 0, temporaryChat: false },
      surfaceBound: true,
      composer: { visibleCount: 1, textChars: [0], selectedConnectorCount: 0 },
    }),
  };
  const verifyConnectorExclusive = (ChatGptBrowserWorker.prototype as unknown as {
    verifyConnectorExclusive(traceId: string): Promise<string>;
  }).verifyConnectorExclusive;

  try {
    const result = await verifyConnectorExclusive.call({
      config: { appName: "Codex Native2 DEV", browserDiagnosticsPath: diagnosticsRoot },
      ensurePage: async () => page,
      prepareChatSurface: async (_page: unknown, capture: (checkpoint: string) => Promise<void>, signal?: AbortSignal) => {
        expect(signal).toBeUndefined();
        calls.push("prepare");
        await capture("composer-ready");
      },
      selectConnector: async (_page: unknown, capture: (checkpoint: string) => Promise<void>) => {
        calls.push("select");
        await capture("connector-selected");
      },
      clearChatGptComposerState: async () => { calls.push("clear"); },
    }, "verify_success_contract");

    expect(result).toBe("Codex Native2 DEV");
    expect(calls).toEqual(["prepare", "select", "clear"]);
    const [traceDirectory] = readdirSync(diagnosticsRoot);
    expect(JSON.parse(readFileSync(join(diagnosticsRoot, traceDirectory!, ".trace-state"), "utf8")).status).toBe("completed");
    const checkpoints = readdirSync(join(diagnosticsRoot, traceDirectory!))
      .filter(name => name.endsWith(".json"))
      .sort()
      .map(name => JSON.parse(readFileSync(join(diagnosticsRoot, traceDirectory!, name), "utf8")))
      .map(checkpoint => checkpoint.checkpoint);
    expect(checkpoints).toEqual([
      "connector-verification-started",
      "composer-ready",
      "connector-selected",
      "connector-verification-cleared",
      "connector-verification-succeeded",
    ]);
  } finally {
    rmSync(diagnosticsRoot, { recursive: true, force: true });
  }
});

test("capability inspection records open slider state in safe logs before Escape closes the picker", async () => {
  const diagnosticsRoot = mkdtempSync(join(tmpdir(), "cgw-capability-inspection-"));
  let pickerOpen = false;
  const logs: string[] = [];
  const originalInfo = console.info;
  console.info = (...values: unknown[]) => {
    logs.push(values.map(value => typeof value === "string" ? value : JSON.stringify(value)).join(" "));
  };
  const slider = {
    waitFor: async () => {},
    isVisible: async () => pickerOpen,
    count: async () => 1,
  };
  const sliderContainer = {
    filter() { return this; },
    locator: () => slider,
    isVisible: async () => pickerOpen,
    waitFor: async () => {},
    evaluate: async (read: (element: Element) => unknown) => {
      const { createDocument } = require("@mixmark-io/domino") as { createDocument(html: string): Document };
      const document = createDocument(`<div data-model-reasoning-effort-slider>
        <span data-orientation="horizontal" aria-disabled="true">
          <span data-selected="true"></span>
          <span data-selected="false"></span>
          <span data-selected="false"></span>
        </span>
        <span role="slider" aria-valuemin="0" aria-valuemax="2" aria-valuenow="0"></span>
      </div>`);
      return read(document.querySelector("[data-model-reasoning-effort-slider]")!);
    },
  };
  const ownedMenu = { isVisible: async () => pickerOpen, locator: () => ({ waitFor: () => new Promise<void>(() => {}), isVisible: async () => false, getByRole: () => ({ count: async () => 0 }) }) };
  const hiddenSurface = {
    filter() { return this; },
    last() { return this; },
    locator() { return this; },
    isVisible: async () => false,
    evaluateAll: async () => [],
  };
  const control = {
    filter() { return this; },
    isVisible: async () => true,
    getAttribute: async (name: string) => {
      if (name === "aria-controls") return pickerOpen ? "radix-effort-menu" : null;
      if (name === "aria-expanded") return pickerOpen ? "true" : "false";
      if (name === "data-state") return pickerOpen ? "open" : "closed";
      return null;
    },
    click: async () => { pickerOpen = true; },
  };
  const composer = {
    filter() { return this; },
    count: async () => 1,
    isVisible: async () => pickerOpen,
    locator: () => ({ count: async () => 1, locator: () => control, isVisible: async () => pickerOpen }),
  };
  const page = {
    url: () => "https://chatgpt.com/",
    locator: (selector: string) => {
      if (selector === CHATGPT_COMPOSER_SELECTOR) return composer;
      if (selector === '[id="radix-effort-menu"]') return ownedMenu;
      if (selector === CHATGPT_ACTIVE_EFFORT_SLIDER_SELECTOR) return sliderContainer;
      return hiddenSurface;
    },
    keyboard: {
      press: async (key: string) => {
        if (key === "Escape") pickerOpen = false;
      },
    },
    evaluate: async (_fn: unknown, arg?: unknown) => {
      if (typeof arg === "string" && arg.includes("effort")) {
        return { min: "0", max: "2", value: "0", locks: [null, "false", "false"] };
      }
      if (arg && typeof arg === "object" && "effortSliderContainerSelector" in arg) {
        return {
          location: { origin: "https://chatgpt.com", pathSegments: 0, temporaryChat: false },
          composer: { visibleCount: 1, textChars: [0], privateDraft: "secret" },
          effortControls: [{ tag: "button", ariaExpanded: String(pickerOpen) }],
          effortSliders: pickerOpen
            ? [{
                min: 0,
                max: 2,
                value: 0,
                power: false,
                enabled: false,
                ticks: [{ locked: null }, { locked: null }, { locked: null }],
              }]
            : [],
          min: "0",
          max: "2",
          value: "0",
          locks: ["false", "true", "false"],
        };
      }
      if (arg && typeof arg === "object" && "sampleFrames" in arg) {
        return { activeTag: "button" };
      }
      return {};
    },
  };
  const inspectSessionExclusive = (ChatGptBrowserWorker.prototype as unknown as {
    inspectSessionExclusive(detectCapabilities: boolean, traceId?: string): Promise<unknown>;
  }).inspectSessionExclusive;

  try {
    expect(await inspectSessionExclusive.call({
      config: { appName: "Codex Native2", browserDiagnosticsPath: diagnosticsRoot },
      ensurePage: async () => page,
      prepareChatSurface: async () => {},
    }, false, "inspect-session-only")).toEqual({
      authenticated: true,
      newChat: true,
      url: "https://chatgpt.com/",
    });
    expect(readdirSync(diagnosticsRoot)).toEqual([]);

    await expect(inspectSessionExclusive.call({
      config: { appName: "Codex Native2", browserDiagnosticsPath: diagnosticsRoot },
      ensurePage: async () => page,
      prepareChatSurface: async (_page: unknown, capture?: (checkpoint: string) => Promise<void>) => {
        await capture?.("composer-ready");
      },
    }, true, "inspect-capability-failure")).rejects.toThrow(
      "ChatGPT effort availability could not be verified from its slider ticks",
    );

    expect(pickerOpen).toBe(false);
    const [traceDirectory] = readdirSync(diagnosticsRoot);
    expect(traceDirectory).toStartWith("inspect-capability-failure-");
    expect(JSON.parse(readFileSync(join(diagnosticsRoot, traceDirectory!, ".trace-state"), "utf8")).status).toBe("failed");
    const checkpoints = readdirSync(join(diagnosticsRoot, traceDirectory!))
      .filter(name => name.endsWith(".json"))
      .sort()
      .map(name => JSON.parse(readFileSync(join(diagnosticsRoot, traceDirectory!, name), "utf8")));
    expect(checkpoints.map(checkpoint => checkpoint.checkpoint)).toEqual([
      "capability-inspection-started",
      "composer-ready",
      "capability-inspection-failed",
    ]);
    expect(checkpoints.at(-1)?.state?.effortSliders).toEqual([{
      min: 0,
      max: 2,
      value: 0,
      power: false,
      enabled: false,
      ticks: [{ locked: null }, { locked: null }, { locked: null }],
    }]);
    const pageStateLine = logs.find(line => line.startsWith("[chatgpt-web] page_state "));
    expect(pageStateLine).toContain('"checkpoint":"03-capability-inspection-failed"');
    expect(pageStateLine).toContain('"effortSliders":[{"min":0,"max":2,"value":0,"power":false,"enabled":false');
    expect(logs.join("\n")).not.toContain("secret");
  } finally {
    console.info = originalInfo;
    rmSync(diagnosticsRoot, { recursive: true, force: true });
  }
});

test("production connector diagnostics distinguish an existing DEV connector", async () => {
  const connectorMentionFailure = (ChatGptBrowserWorker.prototype as unknown as {
    connectorMentionFailure(menuRows: unknown, attempts: number): Promise<string>;
  }).connectorMentionFailure;
  const message = await connectorMentionFailure.call({
    config: { appName: CHATGPT_CONNECTOR_NAME },
    connectorMentionRowTitles: async () => [DEV_CHATGPT_CONNECTOR_NAME],
  }, {}, 1);

  expect(message).toContain(`isolated DEV connector ${JSON.stringify(DEV_CHATGPT_CONNECTOR_NAME)}`);
  expect(message).toContain(`separate connector named ${JSON.stringify(CHATGPT_CONNECTOR_NAME)}`);
});

test("connector catalog refresh stays fail-closed for absent, legacy, and exact menu evidence", async () => {
  const prototype = ChatGptBrowserWorker.prototype as unknown as {
    clearChatGptComposerState(page: unknown): Promise<void>;
    selectConnector(page: unknown, capture?: unknown, refresh?: boolean): Promise<unknown>;
  };
  const selectConnector = prototype.selectConnector;
  const timeout = new Error("menu timeout");
  timeout.name = "TimeoutError";
  const realDateNow = Date.now;
  const run = async (visibleRows: string[]) => {
    let now = realDateNow();
    const page = {
      url: () => "https://chatgpt.com/",
      getByText: () => ({ exactConnectorLabel: true }),
      locator: () => ({
        filter: (options: { has?: unknown; visible?: boolean }) => options.visible
          ? { allInnerTexts: async () => visibleRows }
          : {
              waitFor: async () => {
                now += 20_001;
                throw timeout;
              },
            },
      }),
    };
    Date.now = () => now;
    try {
      return await selectConnector.call({
        config: { appName: CHATGPT_CONNECTOR_NAME },
        activeComposer: async () => ({
          fill: async () => {},
          focus: async () => {},
          pressSequentially: async () => {},
        }),
        connectorIsSelected: async () => false,
        clearChatGptComposerState: async () => {},
        clearComposerViaKeyboard: async () => {},
        focusComposer: async () => {},
        connectorMentionRowTitles: async () => visibleRows,
        connectorMentionFailure: async (_rows: unknown, attempts: number) => (
          visibleRows.length === 0
            ? `menu absent after ${attempts}`
            : visibleRows.includes("Codex Native")
              ? legacyChatGptConnectorMigrationMessage("Codex Native")
              : `exact row was not visible after ${attempts}`
        ),
      }, page, undefined, true);
    } finally {
      Date.now = realDateNow;
    }
  };

  const missingMenuError = await run([]).catch(error => error);
  if (!(missingMenuError instanceof Error)) {
    throw new Error("Expected connector selection to fail with an Error");
  }
  expect(missingMenuError).toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 424,
    errorType: "connector_error",
    code: "connector_not_found",
    retryable: false,
  });
  expect(missingMenuError.message).toContain(`after ${MAX_CHATGPT_CONNECTOR_TRIGGER_ATTEMPTS}`);
  await expect(run(["Codex Native"])).rejects.toThrow("Legacy ChatGPT connector");
  await expect(run([CHATGPT_CONNECTOR_NAME])).rejects.toThrow("exact row was not visible");
});

test("tool-capable prompts use the shared Playwright connector selection before inserting context", async () => {
  const controller = new AbortController();
  const calls: Array<[string, string?]> = [];
  let selected = false;
  const selectedConnector = {
    waitFor: async (options?: { signal?: AbortSignal }) => {
      expect(options?.signal).toBeDefined();
      expect(selected).toBeTrue();
      calls.push(["selectedConnector"]);
    },
    count: async () => 1,
  };
  const appResult = {
    waitFor: async (options?: { signal?: AbortSignal }) => {
      expect(options?.signal).toBeDefined();
      calls.push(["connectorMenu"]);
    },
    count: async () => 1,
    getAttribute: async (name: string) => name === "data-highlighted" ? "" : null,
  };
  const selectedComposer = {
    focus: async (options?: { signal?: AbortSignal }) => {
      expect(options?.signal).toBeDefined();
      calls.push(["selectedFocus"]);
    },
    press: async (value: string, options?: { signal?: AbortSignal }) => {
      expect(options?.signal).toBeDefined();
      calls.push(["press", value]);
    },
    locator: () => ({ filter: () => selectedConnector }),
    evaluate: async (_fn: unknown, value: string) => {
      calls.push(["plainText", value]);
      return true;
    },
  };
  const initialComposer = {
    fill: async (value: string, options?: { signal?: AbortSignal }) => {
      expect(options?.signal).toBeDefined();
      calls.push(["fill", value]);
    },
    focus: async (options?: { signal?: AbortSignal }) => {
      expect(options?.signal).toBeDefined();
      calls.push(["focus"]);
    },
    pressSequentially: async (value: string, options?: { signal?: AbortSignal }) => {
      expect(options?.signal).toBeDefined();
      calls.push(["type", value]);
    },
    press: async (value: string, options?: { signal?: AbortSignal }) => {
      expect(options?.signal).toBeDefined();
      expect(value).toBe("Enter");
      selected = true;
      calls.push(["selectConnector"]);
    },
  };
  const page = {
    url: () => "https://chatgpt.com/",
    getByText: () => ({ exactConnectorLabel: true }),
    locator: (selector: string) => selector === '[role="dialog"]' ? dialogPage("").page.locator(selector) : selector.includes("__menu-item")
      ? { filter: () => appResult, evaluateAll: async () => [] }
      : (() => { throw new Error(`Unexpected locator: ${selector}`); })(),
  };
  const attachPrompt = (ChatGptBrowserWorker.prototype as unknown as {
    attachPrompt(
      page: unknown,
      prompt: string,
      localTools: boolean,
      captureDiagnostic?: unknown,
      abortSignal?: AbortSignal,
    ): Promise<void>;
  }).attachPrompt;
  const selectConnector = (ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown): Promise<unknown>;
  }).selectConnector;
  const insertPromptText = (ChatGptBrowserWorker.prototype as unknown as {
    insertPromptText(page: unknown, text: string): Promise<void>;
  }).insertPromptText;

  let activeComposerCalls = 0;
  const getActiveComposer = async () => {
    activeComposerCalls += 1;
    return selected ? selectedComposer : initialComposer;
  };
  await attachPrompt.call({
    config: { appName: "Codex Native2" },
    selectConnector,
    insertPromptText,
    connectorIsSelected: async () => selected,
    selectedConnectorControl: () => selectedConnector,
    clearComposerViaKeyboard: async (_page: unknown, signal?: AbortSignal) => {
      const composer = await getActiveComposer();
      if ("fill" in composer) await composer.fill("", { signal });
      else await composer.focus({ signal });
    },
    focusComposer: async (_page: unknown, signal?: AbortSignal) => {
      const composer = await getActiveComposer();
      await composer.focus({ signal });
    },
    clearChatGptComposerState: async (_page: unknown, signal?: AbortSignal) => {
      const composer = await getActiveComposer();
      if ("fill" in composer) await composer.fill("", { signal });
      else await composer.focus({ signal });
    },
    activeComposer: getActiveComposer,
    assertPromptAttached: async () => { calls.push(["assertPrompt"]); },
  }, page, "context", true, undefined, controller.signal);

  expect(calls).toEqual([
    ["fill", ""],
    ["fill", ""],
    ["focus"],
    ["type", "@codex"],
    ["connectorMenu"],
    ["selectConnector"],
    ["selectedConnector"],
    ["selectedFocus"],
    ["press", CHATGPT_COMPOSER_DOCUMENT_END_KEY],
    ["selectedFocus"],
    ["plainText", " context"],
    ["assertPrompt"],
  ]);
});

test("an aborted real connector selection clears the typed mention before returning", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  let composerText = "";
  const appResult = {
    waitFor: async ({ signal }: { signal?: AbortSignal }) => {
      expect(signal).toBeDefined();
      calls.push("selection-wait");
      controller.abort();
      throw new DOMException("selection aborted", "AbortError");
    },
  };
  const menuRows = { filter: () => appResult };
  const composer = {
    fill: async (value: string, { signal }: { signal?: AbortSignal }) => {
      expect(signal).toBeDefined();
      composerText = value;
      calls.push(controller.signal.aborted ? "cleanup-fill" : "fill");
    },
    focus: async () => { calls.push("focus"); },
    press: async (key: string) => {
      calls.push(key === CHATGPT_COMPOSER_SELECT_ALL_KEY ? "cleanup-select-all" : "cleanup-backspace");
      if (key === "Backspace") composerText = "";
    },
    pressSequentially: async (value: string) => {
      composerText += value;
      calls.push("type");
    },
    evaluate: async () => { calls.push("cleanup-read"); return composerText.trim(); },
  };
  const page = {
    url: () => "https://chatgpt.com/",
    getByText: () => ({ exactConnectorLabel: true }),
    keyboard: {
      press: async (key: string) => {
        if (key === "Escape") calls.push("escape");
        else await composer.press(key);
      },
    },
    evaluate: async () => composer.evaluate(),
    locator: (selector: string) => {
      if (selector === "body") return {
        press: async () => { calls.push("escape"); },
      };
      expect(selector).toContain("__menu-item");
      return menuRows;
    },
  };
  const prototype = ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown, capture?: unknown, refresh?: boolean, budget?: unknown, signal?: AbortSignal): Promise<unknown>;
    clearChatGptComposerState(page: unknown): Promise<void>;
  };

  const selection = prototype.selectConnector.call({
    config: { appName: "Codex Native2" },
    activeComposer: async () => composer,
    connectorIsSelected: async () => false,
    clearChatGptComposerState: prototype.clearChatGptComposerState,
    clearComposerViaKeyboard: async (_page: unknown, signal?: AbortSignal) => {
      await composer.focus();
      await composer.press(CHATGPT_COMPOSER_SELECT_ALL_KEY);
      await composer.press("Backspace");
      await composer.evaluate();
    },
    focusComposer: async () => { calls.push("focus"); },
  }, page, undefined, false, { triggerAttempts: 0 }, controller.signal);

  await expect(selection).rejects.toMatchObject({ name: "AbortError" });
  expect(composerText).toBe("");
  expect(calls).toEqual([
    "focus",
    "cleanup-select-all",
    "cleanup-backspace",
    "cleanup-read",
    "focus",
    "cleanup-select-all",
    "cleanup-backspace",
    "cleanup-read",
    "focus",
    "type",
    "selection-wait",
    "escape",
    "focus",
    "cleanup-select-all",
    "cleanup-backspace",
    "cleanup-read",
  ]);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(composerText).toBe("");
});

test("connector cleanup uses native editor deletion when contenteditable fill would retain the mention", async () => {
  let composerText = "@codex";
  let selectedAll = false;
  let fillCalls = 0;
  const pressed: string[] = [];
  const composer = {
    fill: async () => { fillCalls += 1; },
    focus: async () => {},
    press: async (key: string) => {
      pressed.push(key);
      if (key === CHATGPT_COMPOSER_SELECT_ALL_KEY) selectedAll = true;
      if (key === "Backspace" && selectedAll) composerText = "";
    },
    evaluate: async () => composerText,
  };
  const clearChatGptComposerState = (ChatGptBrowserWorker.prototype as unknown as {
    clearChatGptComposerState(page: unknown): Promise<void>;
  }).clearChatGptComposerState;

  await clearChatGptComposerState.call({
    activeComposer: async () => composer,
    connectorIsSelected: async () => false,
    focusComposer: async () => {},
    clearComposerViaKeyboard: async () => {
      await composer.focus();
      await composer.press(CHATGPT_COMPOSER_SELECT_ALL_KEY);
      await composer.press("Backspace");
      await composer.evaluate();
    },
  }, {
    keyboard: {
      press: async (key: string) => {
        if (key === "Escape") expect(key).toBe("Escape");
        else await composer.press(key);
      },
    },
    evaluate: async () => composer.evaluate(),
    locator: (selector: string) => {
      expect(selector).toBe("body");
      return { press: async (key: string) => { expect(key).toBe("Escape"); } };
    },
  });

  expect(fillCalls).toBe(0);
  expect(pressed).toEqual([CHATGPT_COMPOSER_SELECT_ALL_KEY, "Backspace"]);
  expect(composerText).toBe("");
});

test("an abort after connector activation removes the selected pill before returning", async () => {
  const controller = new AbortController();
  let composerText = "";
  let connectorSelected = false;
  const appResult = {
    waitFor: async () => {},
    count: async () => 1,
    getAttribute: async () => "",
  };
  const menuRows = { filter: () => appResult };
  const composer = {
    fill: async (value: string) => {
      composerText = value;
      if (controller.signal.aborted) connectorSelected = false;
    },
    focus: async () => {},
    pressSequentially: async (value: string) => { composerText += value; },
    press: async (key: string) => {
      if (key === "Enter") {
        connectorSelected = true;
        composerText = CHATGPT_CONNECTOR_NAME;
      } else if (key === "Backspace") {
        connectorSelected = false;
        composerText = "";
      } else {
        expect(key).toBe(CHATGPT_COMPOSER_SELECT_ALL_KEY);
      }
    },
    evaluate: async () => composerText.trim(),
  };
  const page = {
    url: () => "https://chatgpt.com/",
    getByText: () => ({ exactConnectorLabel: true }),
    keyboard: {
      press: async (key: string) => {
        if (key === "Escape") {}
        else await composer.press(key);
      },
    },
    evaluate: async () => composer.evaluate(),
    locator: (selector: string) => selector === "body"
      ? { press: async () => {} }
      : menuRows,
  };
  const prototype = ChatGptBrowserWorker.prototype as unknown as {
    selectConnector(page: unknown, capture?: unknown, refresh?: boolean, budget?: unknown, signal?: AbortSignal): Promise<unknown>;
    clearChatGptComposerState(page: unknown): Promise<void>;
  };

  const selection = prototype.selectConnector.call({
    config: { appName: CHATGPT_CONNECTOR_NAME },
    activeComposer: async () => composer,
    connectorIsSelected: async () => connectorSelected,
    clearChatGptComposerState: prototype.clearChatGptComposerState,
    clearComposerViaKeyboard: async (_page: unknown, signal?: AbortSignal) => {
      await composer.focus();
      await composer.press(CHATGPT_COMPOSER_SELECT_ALL_KEY);
      await composer.press("Backspace");
      await composer.evaluate();
    },
    focusComposer: async () => {},
  }, page, async (checkpoint: string) => {
    if (checkpoint === "connector-choice-activated") controller.abort();
  }, false, { triggerAttempts: 0 }, controller.signal);

  await expect(selection).rejects.toMatchObject({ name: "AbortError" });
  expect(connectorSelected).toBeFalse();
  expect(composerText).toBe("");
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(connectorSelected).toBeFalse();
});

test("an abort while inserting a connector prompt clears the selected pill and partial text before returning", async () => {
  const controller = new AbortController();
  let connectorSelected = true;
  let composerText = CHATGPT_CONNECTOR_NAME;
  let cleanupFinished = false;
  const selectedComposer = {
    focus: async () => {},
    press: async (key: string) => { expect(key).toBe(CHATGPT_COMPOSER_DOCUMENT_END_KEY); },
  };
  const attachPrompt = (ChatGptBrowserWorker.prototype as unknown as {
    attachPrompt(
      page: unknown,
      prompt: string,
      localTools: boolean,
      captureDiagnostic?: unknown,
      abortSignal?: AbortSignal,
    ): Promise<void>;
  }).attachPrompt;

  const attachment = attachPrompt.call({
    selectConnector: async () => selectedComposer,
    insertPromptText: async (_page: unknown, text: string) => {
      composerText += text;
      controller.abort();
      throw new DOMException("prompt insertion aborted", "AbortError");
    },
    assertPromptAttached: async () => { throw new Error("attachment assertion must not run"); },
    focusComposer: async () => {},
    clearComposerViaKeyboard: async () => {},
    clearChatGptComposerState: async () => {
      await Bun.sleep(10);
      composerText = "";
      connectorSelected = false;
      cleanupFinished = true;
    },
  }, dialogPage("").page, "context", true, undefined, controller.signal);

  await expect(attachment).rejects.toMatchObject({ name: "AbortError" });
  expect(cleanupFinished).toBeTrue();
  expect(composerText).toBe("");
  expect(connectorSelected).toBeFalse();
});

test("each new tool prompt verifies its connector after the previous Send cleared the mention", async () => {
  const attachPrompt = (ChatGptBrowserWorker.prototype as unknown as {
    attachPrompt: (...args: unknown[]) => Promise<void>;
  }).attachPrompt;
  let selected = false;
  let selections = 0;
  const prompts: string[] = [];
  const composer = {
    fill: async () => { selected = false; },
    focus: async () => {},
    press: async () => {},
  };
  const worker = {
    activeComposer: async () => composer,
    selectConnector: async () => { selected = true; selections += 1; return composer; },
    insertPromptText: async (_page: unknown, text: string) => {
      if (!selected) throw new Error("The new message has no plugin attached");
      prompts.push(text.trim());
    },
    assertPromptAttached: async () => {},
    focusComposer: async () => {},
    clearComposerViaKeyboard: async () => {},
    clearChatGptComposerState: async () => { selected = false; },
  };
  const page = dialogPage("").page;
  await attachPrompt.call(worker, page, "first task", true);
  // Sending clears the editor's mention; retaining this tab does not attach the next message.
  selected = false;
  await attachPrompt.call(worker, page, "follow-up task", true);
  expect(selections).toBe(2);
  expect(prompts).toEqual(["first task", "follow-up task"]);
});

test.each(["visible", "missing", "page closed"])("image attachment readiness checks the exact file tile (%s)", async outcome => {
  const imageUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const calls: Array<[string, string?]> = [];
  const send = {
    isEnabled: async () => {
      calls.push(["sendEnabled"]);
      return true;
    },
  };
  const fileName = "codex-input-image-1.png";
  const preview = {
    and() { return this; },
    or() { return this; },
    filter() { return this; },
    async waitFor(state: { state: string; timeout: number }) {
      expect(state).toMatchObject({ state: "visible", timeout: 60_000 });
      calls.push(["fileTile", fileName]);
      if (outcome === "missing") throw Object.assign(new Error("private file locator"), { name: "TimeoutError" });
      if (outcome === "page closed") throw new Error("Target page has been closed");
    },
  };
  function matchingPreview(name: RegExp) {
    expect(fileName).toMatch(name);
    expect("codex-input-image-1(20261124-215438).png").toMatch(name);
    expect("codex-input-image-10.png").not.toMatch(name);
    return preview;
  }
  const composerForm = {
    getByRole: (role: string, options: { name: RegExp }) => {
      expect(["group", "button"]).toContain(role);
      return matchingPreview(options.name);
    },
    getByAltText: matchingPreview,
    locator: (selector: string) => {
      if (selector.startsWith(".composer-attachment-surface") || selector.startsWith("[data-composer-attachments]") || selector.startsWith(":not([inert])")) return preview;
      if (selector === 'input[data-testid="upload-photos-input"], input[type="file"][multiple]:not([accept])') return input;
      expect(selector).toBe(CHATGPT_SEND_BUTTON_SELECTOR);
      return send;
    },
  };
  const composer = {
    locator: (selector: string) => {
      expect(selector).toBe("xpath=ancestor::form[1]");
      return composerForm;
    },
  };
  let uploadEvent: (event: { method: string; params: unknown }) => void = () => {};
  const input = {
    waitFor: async (state: { state: string; timeout: number }) => {
      expect(state).toEqual({ state: "attached", timeout: 20_000 });
      calls.push(["inputReady"]);
    },
    setInputFiles: async (files: Array<{ name: string }>) => {
      calls.push(["setFiles", files.map(file => file.name).join(",")]);
      uploadEvent({ method: "Network.requestWillBeSent", params: { frameId: "owned", requestId: "upload", request: { method: "POST", url: "https://chatgpt.com/backend-api/files/process_upload_stream", postData: JSON.stringify({ file_name: files[0]!.name }) } } });
      uploadEvent({ method: "Network.responseReceived", params: { requestId: "upload", response: { status: 200 } } });
    },
  };
  const page = {
    url: () => "https://chatgpt.com/",
    context: () => ({ newCDPSession: async () => ({
      on: (_name: string, listener: typeof uploadEvent) => { uploadEvent = listener; },
      off: () => {}, detach: async () => {},
      send: async (method: string) => method === "Page.getFrameTree" ? { frameTree: { frame: { id: "owned" } } }
        : method === "Network.streamResourceContent" ? { bufferedData: Buffer.from(JSON.stringify({ event: "file.processing.completed" }) + "\n").toString("base64") } : {},
    }) }),
    locator: (selector: string) => {
      if (selector === '[role="alert"]') {
        return { allInnerTexts: async () => [] };
      }
      return { last: () => composer };
    },
  };
  const attachFiles = (ChatGptBrowserWorker.prototype as unknown as {
    attachFiles(page: unknown, prompt: unknown): Promise<void>;
  }).attachFiles;

  const attach = attachFiles.call({ activeComposer: async () => composer }, page, {
    images: [{ ref: "codex-input-image-1", imageUrl }],
  });
  if (outcome === "missing") {
    const error = await attach.catch((failure: Error) => failure);
    expect(error).toBeInstanceOf(ChatGptWebAdapterError);
    if (!(error instanceof ChatGptWebAdapterError)) throw new Error("Expected an attachment verification error");
    expect(error.code).toBe("chatgpt_attachment_unconfirmed");
    expect(error.retryable).toBe(false);
    expect(error.message).toContain("0/1 attachment previews");
    expect(error.message).toContain("confirmed 1/1 uploads");
    expect(error.message).not.toContain("private file");
    expect(calls.some(([action]) => action === "sendEnabled")).toBe(false);
    return;
  }
  if (outcome === "page closed") {
    await expect(attach).rejects.toThrow("Target page has been closed");
    return;
  }
  await attach;
  expect(calls).toEqual([
    ["inputReady"],
    ["setFiles", "codex-input-image-1.png"],
    ["fileTile", "codex-input-image-1.png"],
    ["sendEnabled"],
  ]);
});

test("effort slider ARIA state fails closed on malformed and unsupported ranges", () => {
  expect(parseChatGptEffortSliderState("0", "4", "3")).toEqual({ min: 0, max: 4, value: 3 });
  expect(parseChatGptEffortSliderState("0", "5", "4")).toEqual({ min: 0, max: 5, value: 4 });
  for (const attributes of [
    [null, "4", "3"],
    ["", "4", "3"],
    ["0", "4", null],
    ["0", "4", "9"],
    ["0", "6", "3"],
    ["9007199254740992", "9007199254740993", "9007199254740992"],
  ] as const) {
    expect(parseChatGptEffortSliderState(attributes[0], attributes[1], attributes[2])).toBeUndefined();
  }
});

test("Luna-only browser turns verify the inactive Think control without opening an effort menu", async () => {
  const checkpoints: string[] = [];
  const hiddenDialog = {
    filter() { return this; },
    last() { return this; },
    isVisible: async () => false,
  };
  const visibleControls = { count: async () => 0 };
  const thinkControls = {
    or() { return this; }, filter() { return this; }, count: async () => 1,
    first: () => ({ getAttribute: async () => "false" }),
  };
  const composerForm = {
    locator: (selector: string) => selector === CHATGPT_THINK_BUTTON_SELECTOR ? thinkControls : { filter: () => visibleControls },
    getByRole: () => thinkControls,
  };
  const composer = { locator: () => composerForm };
  const selectModelAndEffort = (ChatGptBrowserWorker.prototype as unknown as {
    selectModelAndEffort(
      page: unknown,
      modelId: string,
      reasoning: string,
      capabilities: { localToolsEnabled: boolean; solAvailable: boolean; extraHighAvailable: boolean; proAvailable: boolean },
      captureDiagnostic: (checkpoint: string) => Promise<void>,
    ): Promise<{ displayLabel: string; uiEffortIndex: number | null }>;
  }).selectModelAndEffort;

  const mode = await selectModelAndEffort.call({
    activeComposer: async () => composer,
  }, {
    locator: () => hiddenDialog,
  }, "gpt-5.6-luna", "low", {
    localToolsEnabled: true,
    solAvailable: false,
    extraHighAvailable: false, proAvailable: false,
  }, async checkpoint => { checkpoints.push(checkpoint); });

  expect(mode).toMatchObject({ displayLabel: "Luna", uiEffortIndex: null });
  expect(checkpoints).toEqual(["think-disabled"]);
});

function thinkButtonFixture() {
  const state = { pressed: false, controlCount: 1, draft: "", connectors: [] as string[],
    commands: [] as string[], keys: [] as string[], clicks: 0 };
  const control = { getAttribute: async (): Promise<string | null> => state.pressed ? "true" : "false",
    click: async () => { state.clicks += 1; state.pressed = !state.pressed; },
    waitFor: async () => { if (!state.controlCount) throw new Error("Think button is unavailable"); } };
  const controls = { count: async () => state.controlCount, first: () => control,
    or() { return this; }, filter() { return this; } };
  const page = { locator: (selector: string) => {
    if (selector === '[role="dialog"]') return dialogPage("").page.locator(selector);
    throw new Error(`Unexpected page locator: ${selector}`);
  } };
  const composer = {
    filter: () => composer, first: () => composer, locator: () => composerForm,
    evaluate: async () => ({ text: state.draft.trim(), connectors: [...state.connectors] }),
    focus: async () => {},
    fill: async (text: string) => { state.draft = text; state.connectors = []; },
    pressSequentially: async (text: string) => { state.commands.push(text); state.draft += text; },
    press: async (key: string) => { state.keys.push(key); },
  };
  const composerForm = {
    locator: (selector: string) => selector === CHATGPT_THINK_BUTTON_SELECTOR ? controls : composer,
    getByRole: () => controls,
    page: () => page,
  };
  return { state, composer, composerForm, page, control };
}

test("Think toggle preserves connectors and normal Luna clears it", async () => {
  const { state, composer } = thinkButtonFixture();
  state.connectors = ["Codex Native2"];
  const checkpoints: string[] = [];

  await setChatGptThinkMode(composer as never, true, async checkpoint => { checkpoints.push(checkpoint); });
  expect(state.pressed).toBeTrue();
  expect(state.commands).toEqual([]);
  expect(state.connectors).toEqual(["Codex Native2"]);
  await setChatGptThinkMode(composer as never, true);
  expect(state.commands).toEqual([]);
  await setChatGptThinkMode(composer as never, false, async checkpoint => { checkpoints.push(checkpoint); });
  expect(state.pressed).toBeFalse();
  expect(state.commands).toEqual([]);
  expect(state.draft).toBe("");
  expect(checkpoints).toEqual(["think-enabled", "think-disabled"]);
  expect(state.clicks).toBe(2);
  expect(state.keys).toEqual([]);
});

test("missing, ambiguous or unverified Think buttons never type or submit a command", async () => {
  for (const scenario of ["missing", "ambiguous", "invalid-state", "draft"] as const) {
    const ui = thinkButtonFixture();
    ui.state.connectors = ["Codex Native2"];
    if (scenario === "missing") ui.state.controlCount = 0;
    if (scenario === "ambiguous") ui.state.controlCount = 2;
    if (scenario === "invalid-state") ui.control.getAttribute = async () => null;
    if (scenario === "draft") ui.state.draft = "Keep this draft";
    const before = { ...ui.state };
    await expect(setChatGptThinkMode(ui.composer as never, true)).rejects.toThrow({
      missing: "Think button is unavailable", ambiguous: "2 visible Think controls",
      "invalid-state": "no semantic pressed state", draft: "requires an empty prompt draft",
    }[scenario]);
    expect(ui.state).toEqual(before);
  }
});

test("Luna Low cannot treat an unrecognized model control as Think already disabled", async () => {
  const ui = thinkButtonFixture();
  ui.state.controlCount = 0;
  const checkpoints: string[] = [];
  await expect(setChatGptThinkMode(ui.composer as never, false,
    async checkpoint => { checkpoints.push(checkpoint); })).rejects.toThrow("Think button is unavailable");
  expect(checkpoints).toEqual([]);
  expect(ui.state.clicks).toBe(0);
  expect(ui.state.commands).toEqual([]);
});

test("Think waits for its button to mount without typing a command", async () => {
  const ui = thinkButtonFixture();
  ui.state.controlCount = 0;
  ui.control.waitFor = async () => { ui.state.controlCount = 1; };
  await setChatGptThinkMode(ui.composer as never, true);
  expect(ui.state.pressed).toBeTrue();
  expect(ui.state.clicks).toBe(1);
  expect(ui.state.commands).toEqual([]);
  expect(ui.state.keys).toEqual([]);
});

test("a failed Think toggle does not attempt a second action or alter the draft", async () => {
  const ui = thinkButtonFixture();
  ui.state.connectors = ["Codex Native2"];
  ui.control.click = async () => { throw new Error("Toggle failed"); };
  await expect(setChatGptThinkMode(ui.composer as never, true)).rejects.toThrow("Toggle failed");
  expect(ui.state.commands).toEqual([]);
  expect(ui.state.connectors).toEqual(["Codex Native2"]);
  expect(ui.state.draft).toBe("");
});

test("Think attachment preserves the plugin on first and follow-up messages and supports Browser-only turns", async () => {
  const attach = (ChatGptBrowserWorker.prototype as unknown as { attachPrompt: (...args: unknown[]) => Promise<void> }).attachPrompt;
  for (const localTools of [true, false]) {
    const ui = thinkButtonFixture();
    let connectorSelections = 0;
    const submitted: boolean[] = [];
    const worker = {
      activeComposer: async () => ui.composer,
      selectConnector: async () => { connectorSelections += 1; ui.state.connectors = ["Codex Native2"]; return ui.composer; },
      insertPromptText: async () => { submitted.push(ui.state.pressed); },
      assertPromptAttached: async () => {},
      focusComposer: async () => {},
      clearComposerViaKeyboard: async () => {},
      clearChatGptComposerState: async () => { ui.state.draft = ""; ui.state.connectors = []; },
    };
    await attach.call(worker, ui.page, "requested task", localTools, undefined, undefined, false, undefined, true);
    expect(submitted).toEqual([true]);
    expect(connectorSelections).toBe(localTools ? 1 : 0);
    if (localTools) expect(ui.state.connectors).toEqual(["Codex Native2"]);
    ui.state.pressed = false;
    ui.state.connectors = [];
    await attach.call(worker, ui.page, "follow-up task", localTools, undefined, undefined, false, undefined, true);
    expect(submitted).toEqual([true, true]);
    expect(ui.state.commands).toEqual([]);
    expect(connectorSelections).toBe(localTools ? 2 : 0);
  }
});

test("Think attachment clears the selected plugin without inserting a prompt when its button is unavailable", async () => {
  const ui = thinkButtonFixture();
  ui.state.controlCount = 0;
  let insertions = 0;
  let selections = 0;
  const worker = {
    activeComposer: async () => ui.composer,
    selectConnector: async () => { selections += 1; ui.state.connectors = ["Codex Native2"]; return ui.composer; },
    insertPromptText: async () => { insertions += 1; },
    assertPromptAttached: async () => {},
    clearChatGptComposerState: async () => { ui.state.draft = ""; ui.state.connectors = []; },
  };
  const attach = (ChatGptBrowserWorker.prototype as unknown as { attachPrompt: (...args: unknown[]) => Promise<void> }).attachPrompt;
  await expect(attach.call(worker, ui.page, "task", true, undefined, undefined, false, undefined, true))
    .rejects.toThrow("Think button is unavailable");
  expect(ui.state.pressed).toBeFalse();
  expect(ui.state.commands).toEqual([]);
  expect(ui.state.keys).toEqual([]);
  expect(selections).toBe(1);
  expect(ui.state.connectors).toEqual([]);
  expect(insertions).toBe(0);
});

test("Think attachment enables Think after plugin selection resets it, on every message", async () => {
  const ui = thinkButtonFixture();
  const insertions: { pressed: boolean; connectors: string[] }[] = [];
  let cleanup = 0;
  const worker = {
    activeComposer: async () => ui.composer,
    selectConnector: async () => { ui.state.pressed = false; ui.state.connectors = ["Codex Native2"]; return ui.composer; },
    insertPromptText: async () => { insertions.push({ pressed: ui.state.pressed, connectors: [...ui.state.connectors] }); },
    assertPromptAttached: async () => {},
    focusComposer: async () => {},
    clearChatGptComposerState: async () => { cleanup += 1; ui.state.draft = ""; ui.state.connectors = []; },
  };
  const attach = (ChatGptBrowserWorker.prototype as unknown as { attachPrompt: (...args: unknown[]) => Promise<void> }).attachPrompt;
  await attach.call(worker, ui.page, "first task", true, undefined, undefined, false, undefined, true);
  await attach.call(worker, ui.page, "follow-up", true, undefined, undefined, false, undefined, true);
  expect(insertions).toEqual([
    { pressed: true, connectors: ["Codex Native2"] },
    { pressed: true, connectors: ["Codex Native2"] },
  ]);
  expect(ui.state.clicks).toBe(2);
  expect(cleanup).toBe(0);
});

test("Think attachment rolls back if enabling Think removes the selected plugin", async () => {
  const ui = thinkButtonFixture();
  let insertions = 0;
  let cleanup = 0;
  ui.control.click = async () => { ui.state.pressed = true; ui.state.connectors = []; };
  const worker = {
    selectConnector: async () => { ui.state.connectors = ["Codex Native2"]; return ui.composer; },
    insertPromptText: async () => { insertions += 1; },
    clearChatGptComposerState: async () => { cleanup += 1; ui.state.draft = ""; ui.state.connectors = []; },
  };
  const attach = (ChatGptBrowserWorker.prototype as unknown as { attachPrompt: (...args: unknown[]) => Promise<void> }).attachPrompt;
  await expect(attach.call(worker, ui.page, "must not be inserted", true, undefined, undefined, false, undefined, true))
    .rejects.toThrow("did not preserve the empty draft and selected connectors");
  expect(insertions).toBe(0);
  expect(cleanup).toBe(1);
});

function dialogPage(text: string, buttonText = "Got it", errorActionVisible = false): { page: Page; pressed: string[] } {
  const pressed: string[] = [];
  const createDialog = () => {
    let matches = true;
    let buttonMatches = true;
    const button = {
      last: () => button,
      isVisible: async () => matches && buttonMatches,
      press: async (key: string) => { pressed.push(key); },
    };
    const dialog = {
      filter: ({ hasText }: { hasText: string | RegExp }) => {
        matches &&= typeof hasText === "string" ? text.includes(hasText) : hasText.test(text);
        return dialog;
      },
      last: () => dialog,
      isVisible: async () => matches,
      getByRole: (_role: string, options?: { name?: string | RegExp }) => {
        const name = options?.name;
        buttonMatches = name === undefined
          || (typeof name === "string" ? buttonText === name : name.test(buttonText));
        return button;
      },
    };
    return dialog;
  };
  return {
    page: {
      locator: () => createDialog(),
      getByText: (hasText: string | RegExp) => createDialog().filter({ hasText }),
      getByTestId: (testId: string) => {
        const action = {
          last: () => action,
          isVisible: async () => errorActionVisible && testId === "regenerate-thread-error-button",
        };
        return action;
      },
    } as unknown as Page,
    pressed,
  };
}

test.each([
  ["Too many requests. You're making requests too quickly.", "Got it"],
  ["요청을 너무 빠르게 보내고 있습니다. 잠시 후 다시 시도해 주세요.", "알겠습니다"],
])("rate-limit dialog stops automatic resubmission: %s", async (message, button) => {
  const fixture = dialogPage(message, button);

  await expect(throwIfChatGptRateLimitDialog(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 429,
    errorType: "rate_limit_error",
    code: "rate_limit_exceeded",
    retryable: false,
    message: "ChatGPT rate limit: too many requests. Try again in a few minutes.",
  });
  expect(fixture.pressed).toEqual(["Enter"]);
});

test("submission acceptance reports a rate-limit dialog that appears after Enter", async () => {
  const fixture = dialogPage("Too many requests. You're making requests too quickly.");
  const waitForSubmissionAccepted = (ChatGptBrowserWorker.prototype as unknown as {
    waitForSubmissionAccepted(page: Page, baseline: unknown): Promise<unknown>;
  }).waitForSubmissionAccepted;

  await expect(waitForSubmissionAccepted.call(
    {},
    fixture.page,
    {},
  )).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 429,
    errorType: "rate_limit_error",
    code: "rate_limit_exceeded",
    retryable: false,
  });
  expect(fixture.pressed).toEqual(["Enter"]);
});

test("prompt attachment reports a rate-limit modal before editing the composer", async () => {
  const fixture = dialogPage("Too many requests. You're making requests too quickly.");
  const attach = (ChatGptBrowserWorker.prototype as unknown as {
    attachPrompt(page: Page, prompt: string, localTools: boolean): Promise<void>;
  }).attachPrompt;
  await expect(attach.call({ activeComposer: async () => { throw new Error("composer was touched"); } },
    fixture.page, "next context part", false)).rejects.toMatchObject({
    status: 429, code: "rate_limit_exceeded", retryable: false,
  });
  expect(fixture.pressed).toEqual(["Enter"]);
});

test("the Traditional Chinese ChatGPT rate-limit dialog is acknowledged and returns a structured 429", async () => {
  const fixture = dialogPage("太多要求。你提出要求的頻率過於頻繁。", "知道了");

  await expect(throwIfChatGptRateLimitDialog(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 429,
    errorType: "rate_limit_error",
    code: "rate_limit_exceeded",
    retryable: false,
  });
  expect(fixture.pressed).toEqual(["Enter"]);
});

test("the Simplified Chinese ChatGPT rate-limit dialog is acknowledged and returns a structured 429", async () => {
  const fixture = dialogPage("太多请求。你提出请求的频率过于频繁。", "知道了");

  await expect(throwIfChatGptRateLimitDialog(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 429,
    errorType: "rate_limit_error",
    code: "rate_limit_exceeded",
    retryable: false,
  });
  expect(fixture.pressed).toEqual(["Enter"]);
});

test("the Japanese ChatGPT rate-limit dialog is acknowledged and returns a structured 429", async () => {
  const fixture = dialogPage(
    "リクエストが多すぎます リクエストの頻度が高すぎます。お客様のデータを保護するため、会話へのアクセスを一時的に制限しています。 数分待ってから、もう一度お試しください。",
    "了解",
  );

  await expect(throwIfChatGptRateLimitDialog(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 429,
    errorType: "rate_limit_error",
    code: "rate_limit_exceeded",
    retryable: false,
  });
  expect(fixture.pressed).toEqual(["Enter"]);
});

test("unrelated ChatGPT dialogs are left untouched", async () => {
  const fixture = dialogPage("Confirm another action");

  await throwIfChatGptRateLimitDialog(fixture.page);
  expect(fixture.pressed).toEqual([]);
});

test("the known terminal ChatGPT error alert returns a structured retryable failure", async () => {
  const fixture = dialogPage(
    "Something went wrong. If this issue persists please contact us through our help center at help.openai.com.",
  );

  await expect(throwIfChatGptTerminalErrorAlert(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 502,
    errorType: "server_error",
    code: "upstream_server_error",
    retryable: true,
  });
  expect(fixture.pressed).toEqual([]);
});

test("only a size rejection of the current owned browser submission is non-retryable", async () => {
  const frame = {};
  const page = Object.assign(new EventEmitter(), { mainFrame: () => frame, evaluate: async () => {} });
  const rejected: unknown[] = [];
  const observer = new ChatGptSubmissionRejectionObserver(error => rejected.push(error));
  const makeRequest = (url = "https://chatgpt.com/backend-api/f/conversation", owner = frame) => ({
    method: () => "POST", url: () => url, frame: () => owner,
  });
  let bodyReads = 0;
  const respond = (request: ReturnType<typeof makeRequest>, code = "message_length_exceeds_limit", status = 413) => {
    page.emit("response", {
      request: () => request, status: () => status, headers: () => ({ "content-type": "application/json" }),
      json: async () => { bodyReads += 1; return { detail: { code } }; },
    });
  };
  const old = makeRequest();
  page.emit("request", old);
  observer.begin(page as unknown as Page);
  respond(old);
  for (const request of [makeRequest("https://other.example/backend-api/f/conversation"),
    makeRequest("https://chatgpt.com/backend-api/sentinel"), makeRequest(undefined, {})]) {
    page.emit("request", request); respond(request);
  }
  expect(bodyReads).toBe(0);
  const successful = makeRequest(); page.emit("request", successful); respond(successful, "message_length_exceeds_limit", 200);
  const unfamiliar = makeRequest(); page.emit("request", unfamiliar); respond(unfamiliar, "unknown_error");
  expect(await observer.failure()).toBeUndefined();
  expect(rejected).toEqual([]);
  const current = makeRequest(); page.emit("request", current); respond(current);
  expect(await observer.failure()).toMatchObject({
    status: 400, code: "context_length_exceeded", errorType: "invalid_request_error", retryable: false,
  });
  expect(rejected).toHaveLength(1);
  observer.begin(page as unknown as Page);
  expect(await observer.failure()).toBeUndefined();
  respond(current);
  expect(await observer.failure()).toBeUndefined();
  let finishOldBody!: (body: unknown) => void;
  const delayed = makeRequest(); page.emit("request", delayed);
  page.emit("response", {
    request: () => delayed, status: () => 413, headers: () => ({ "content-type": "application/json" }),
    json: () => new Promise(resolve => { finishOldBody = resolve; }),
  });
  const oldFailure = observer.failure();
  observer.begin(page as unknown as Page);
  finishOldBody({ detail: { code: "message_length_exceeds_limit" } });
  expect(await oldFailure).toBeUndefined();
  expect(rejected).toHaveLength(1);
  observer.dispose();
  expect(page.listenerCount("request")).toBe(0);
  expect(page.listenerCount("response")).toBe(0);
});

test("completed SSE size errors reject only their current submission, not model text or stale streams", async () => {
  const frame = {};
  const page = Object.assign(new EventEmitter(), { mainFrame: () => frame, evaluate: async () => {} });
  const rejected: unknown[] = [];
  const observer = new ChatGptSubmissionRejectionObserver(error => rejected.push(error));
  const error = { error: "Localized service error", error_code: "input_too_large", error_reason: "last_user_message" };
  let reads = 0;
  const stream = (body: string | Promise<string>, owner = frame,
    url = "https://chatgpt.com/backend-api/f/conversation") => {
    const request = { method: () => "POST", url: () => url, frame: () => owner };
    page.emit("request", request);
    page.emit("response", {
      request: () => request, status: () => 200, headers: () => ({ "content-type": "text/event-stream; charset=utf-8" }),
      text: async () => { reads += 1; return body; },
    });
    return request;
  };
  const sse = (event: unknown) => `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`;
  const old = stream(sse(error));
  observer.begin(page as unknown as Page);
  for (const request of [old, stream(sse(error), {}), stream(sse(error), frame, "https://other.example/conversation")]) {
    page.emit("requestfinished", request);
  }
  expect(reads).toBe(0);
  const running = stream(sse(error));
  expect(await observer.failure()).toBeUndefined();
  expect(reads).toBe(0);
  page.emit("requestfailed", running);
  page.emit("requestfinished", running);
  expect(reads).toBe(0);
  for (const body of [
    sse({ message: { content: { parts: [JSON.stringify(error)] } } }),
    sse({ v: error }), sse({ ...error, error_code: "unknown_error" }),
    sse({ ...error, error_reason: "unknown_reason" }), sse(null), "data: malformed\n\n",
  ]) {
    page.emit("requestfinished", stream(body));
  }
  expect(await observer.failure()).toBeUndefined();
  expect(rejected).toHaveLength(0);
  // Use actual SSE framing, including CRLF and a multiline data event.
  page.emit("requestfinished", stream(`event: message\r\ndata: ${JSON.stringify(error, null, 2).replaceAll("\n", "\r\ndata: ")}\r\n\r\ndata: [DONE]\r\n\r\n`));
  expect(await observer.failure()).toMatchObject({ code: "context_length_exceeded", retryable: false });
  expect(rejected).toHaveLength(1);
  let finish!: (body: string) => void;
  page.emit("requestfinished", stream(new Promise<string>(resolve => { finish = resolve; })));
  const pending = observer.failure();
  observer.begin(page as unknown as Page);
  finish(sse(error));
  await pending;
  expect(rejected).toHaveLength(1);
  const disposed = stream(sse(error));
  observer.dispose();
  page.emit("requestfinished", disposed);
  expect(rejected).toHaveLength(1);
  for (const event of ["request", "response", "requestfinished", "requestfailed"]) {
    expect(page.listenerCount(event)).toBe(0);
  }
});

test("effort readback rejects a changed selection or surface before activating Send", async () => {
  const selection = { url: "https://chatgpt.com/", label: "Alto" };
  const state = { url: selection.url, label: "Alto", expanded: "false", editable: true, count: 1 };
  const control = { innerText: async () => state.label, getAttribute: async () => state.expanded };
  const controls = { filter() { return this; }, count: async () => state.count, first: () => control };
  const composer = { locator: () => ({ locator: () => controls }), isEditable: async () => state.editable };
  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), { activeComposer: async () => composer }) as {
    assertSelectedEffort(page: unknown, mode: unknown): Promise<void>;
  };
  const page = { url: () => state.url };
  const mode = { selection };
  await worker.assertSelectedEffort(page, mode);
  for (const change of [{ label: "Medio" }, { url: "https://chatgpt.com/c/different-chat" }, { expanded: "true" },
    { editable: false }, { count: 2 }]) {
    Object.assign(state, { url: selection.url, label: "Alto", expanded: "false", editable: true, count: 1 }, change);
    await expect(worker.assertSelectedEffort(page, mode)).rejects.toMatchObject({
      code: "upstream_server_error", retryable: false,
    });
  }
});

test("the current response error action identifies short and localized failures without clicking Retry", async () => {
  for (const text of [
    "An error occurred while generating the response.",
    "При создании ответа произошла ошибка.",
  ]) {
    const fixture = dialogPage(text, "Retry", true);
    await expect(throwIfChatGptTerminalErrorAlert(fixture.page)).rejects.toMatchObject({
      name: "ChatGptWebAdapterError",
      code: "upstream_server_error",
    });
    expect(fixture.pressed).toEqual([]);
    await throwIfChatGptTerminalErrorAlert(dialogPage(text, "Retry", false).page);
  }
});

test("a previous response error cannot reject a newly accepted user submission", async () => {
  const fixture = dialogPage("Something went wrong. Please see help.openai.com.", "Retry", true);
  const worker = Object.assign(Object.create(ChatGptBrowserWorker.prototype), {
    currentSubmissionEvidence: async () => "user_turn",
  }) as {
    waitForSubmissionAccepted(page: Page, baseline: unknown): Promise<string>;
  };
  await expect(worker.waitForSubmissionAccepted(fixture.page, {
    responseTurns: { last: () => fixture.page },
  })).resolves.toBe("user_turn");
  expect(fixture.pressed).toEqual([]);
});

test("a failed subscription fetch is retryable and does not falsely invalidate ChatGPT login", async () => {
  const fixture = dialogPage(
    "Failed to load subscription: Something went wrong. If this issue persists please contact us through our help center at help.openai.com.",
  );

  await expect(throwIfChatGptSessionFailureAlert(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 503,
    errorType: "server_error",
    code: "chatgpt_subscription_unavailable",
    retryable: true,
  });
});

test.each([
  "Your session has expired. Please log in again to continue using the app. Log in",
  "你的工作階段已過期 請重新登入以繼續使用應用程式。 登入",
  "您的会话已过期 请重新登录以继续使用该应用。 登录",
])("an expired ChatGPT session returns a non-retryable authentication failure: %s", async alertText => {
  const fixture = dialogPage(alertText);

  await expect(throwIfChatGptSessionFailureAlert(fixture.page)).rejects.toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 401,
    errorType: "authentication_error",
    code: "chatgpt_session_expired",
    retryable: false,
  });
});

test("effort selection stops as soon as ChatGPT reports an expired session", async () => {
  const neverVisible = new Promise<void>(() => {});
  const effortControl = {
    filter() { return this; },
    last() { return this; },
    waitFor: async () => await neverVisible,
  };
  const composerForm = { locator: () => effortControl };
  const composer = { locator: () => composerForm };
  const sessionAlert = {
    filter() { return this; },
    last() { return this; },
    waitFor: async () => {},
    isVisible: async () => true,
  };
  const hiddenDialog = {
    filter() { return this; },
    last() { return this; },
    waitFor: async () => await neverVisible,
    isVisible: async () => false,
  };
  const selectModelAndEffort = (ChatGptBrowserWorker.prototype as unknown as {
    selectModelAndEffort(
      page: unknown,
      modelId: string,
      reasoning: string,
      capabilities: { localToolsEnabled: boolean; solAvailable: boolean; extraHighAvailable: boolean; proAvailable: boolean },
    ): Promise<unknown>;
  }).selectModelAndEffort;

  const selection = selectModelAndEffort.call({
    activeComposer: async () => composer,
  }, {
    locator: (selector: string) => selector.includes('[role="alert"]') ? sessionAlert : hiddenDialog,
  }, "gpt-5.6-sol", "high", {
    localToolsEnabled: true,
    solAvailable: true,
    extraHighAvailable: true, proAvailable: true,
  });
  const result = await Promise.race([
    selection.catch(error => error),
    new Promise(resolve => setTimeout(() => resolve("still waiting"), 100)),
  ]);

  expect(result).toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 401,
    code: "chatgpt_session_expired",
    retryable: false,
  });
});

test("effort menu waiting stops when ChatGPT reports an expired session", async () => {
  const neverVisible = new Promise<void>(() => {});
  const effortControl = {
    filter() { return this; },
    last() { return this; },
    waitFor: async () => {},
    getAttribute: async () => "true",
  };
  const composerForm = { locator: () => effortControl };
  const composer = { locator: () => composerForm };
  const effortChoice = { waitFor: async () => await neverVisible };
  const effortChoices = { nth: () => effortChoice, count: async () => 3, waitFor: async () => await neverVisible };
  const effortMenu = {
    last() { return this; },
    isVisible: async () => true,
    locator: () => effortChoices,
  };
  const effortSlider = {
    filter() { return this; },
    last() { return this; },
    locator() { return this; },
    waitFor: async () => await neverVisible,
  };
  const sessionAlert = {
    filter() { return this; },
    last() { return this; },
    waitFor: async () => {},
    isVisible: async () => true,
  };
  const hiddenDialog = {
    filter() { return this; },
    last() { return this; },
    locator() { return this; },
    waitFor: async () => await neverVisible,
    isVisible: async () => false,
  };
  const selectModelAndEffort = (ChatGptBrowserWorker.prototype as unknown as {
    selectModelAndEffort(
      page: unknown,
      modelId: string,
      reasoning: string,
      capabilities: { localToolsEnabled: boolean; solAvailable: boolean; extraHighAvailable: boolean; proAvailable: boolean },
    ): Promise<unknown>;
  }).selectModelAndEffort;

  const selection = selectModelAndEffort.call({
    activeComposer: async () => composer,
  }, {
    locator: (selector: string) => {
      if (selector.includes('[role="alert"]')) return sessionAlert;
      if (selector.includes('[role="menu"]') || selector.includes("composer-intelligence-picker-content")) return effortMenu;
      if (selector.includes("data-model-reasoning-effort-slider")) return effortSlider;
      if (selector.includes('[role="dialog"]')) return hiddenDialog;
      return effortMenu;
    },
  }, "gpt-5.6-sol", "high", {
    localToolsEnabled: true,
    solAvailable: true,
    extraHighAvailable: true, proAvailable: true,
  });
  const result = await Promise.race([
    selection.catch(error => error),
    new Promise(resolve => setTimeout(() => resolve("still waiting"), 400)),
  ]);

  expect(result).toMatchObject({
    name: "ChatGptWebAdapterError",
    status: 401,
    code: "chatgpt_session_expired",
    retryable: false,
  });
});

test("terminal model errors are scoped to the new assistant turn instead of global page alerts", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  expect(workerSource).toContain("throwIfChatGptTerminalErrorAlert(page.locator(chatGptTurnContainerSelector(responseTurn.identity)))");
  expect(workerSource).not.toContain("throwIfChatGptTerminalErrorAlert(page)");
});

test("submission acceptance stops when its stage is aborted", async () => {
  const waitForSubmissionAccepted = (ChatGptBrowserWorker.prototype as unknown as {
    waitForSubmissionAccepted(
      page: Page,
      baseline: unknown,
      signal: AbortSignal,
    ): Promise<unknown>;
  }).waitForSubmissionAccepted;
  const controller = new AbortController();
  controller.abort();

  await expect(waitForSubmissionAccepted.call(
    {},
    {} as Page,
    {},
    controller.signal,
  )).rejects.toMatchObject({ name: "AbortError" });
});

test("proven current-turn MCP activity is conclusive submission evidence", async () => {
  const waitForSubmissionAccepted = (ChatGptBrowserWorker.prototype as unknown as {
    waitForSubmissionAccepted(
      page: Page,
      baseline: unknown,
      signal?: AbortSignal,
      externalProgress?: ChatGptExternalTurnProgress,
      initialToolBatchRevision?: number,
    ): Promise<unknown>;
  }).waitForSubmissionAccepted;
  const progress = new ChatGptExternalTurnProgress();
  progress.recordToolBatch(1);

  await expect(waitForSubmissionAccepted.call(
    {},
    {} as Page,
    {},
    undefined,
    progress,
    0,
  )).resolves.toBe("mcp_tool_call");

});

test("unrelated ChatGPT alerts are not terminal", async () => {
  const fixture = dialogPage("Your file was uploaded successfully");

  await throwIfChatGptTerminalErrorAlert(fixture.page);
  expect(fixture.pressed).toEqual([]);
});

function toolConfirmationPage(options: {
  disappearAfterReads?: number;
  surface?: "dialog" | "card" | "current";
  allowLabel?: "Allow once" | "Allow" | "Always allow";
} = {}): {
  page: Page;
  pressed: string[];
} {
  let reads = 0;
  let visible = true;
  const pressed: string[] = [];
  const availableButtons = [options.allowLabel ?? "Allow once", "Deny"] as const;
  const button = (name: string | RegExp) => {
    const actualName = availableButtons.find(candidate => (
      typeof name === "string" ? candidate === name : name.test(candidate)
    ));
    return {
      filter: () => button(name),
      count: async () => actualName ? 1 : 0,
      waitFor: async () => {
        if (!actualName) throw new Error(`Approval button not found: ${String(name)}`);
      },
      click: async () => {
        if (!actualName) throw new Error(`Approval button not found: ${String(name)}`);
        pressed.push(`${actualName}:click`);
        visible = false;
      },
    };
  };
  const dialog = {
    filter: () => dialog,
    first: () => dialog,
    count: async () => visible ? 1 : 0,
    isVisible: async () => {
      reads += 1;
      if (options.disappearAfterReads !== undefined && reads >= options.disappearAfterReads) visible = false;
      return visible;
    },
    getByRole: (_role: string, input: { name: string | RegExp }) => button(input.name),
    waitFor: async ({ state }: { state: string }) => {
      expect(state).toBe("hidden");
      expect(visible).toBeFalse();
    },
  };
  const surfaceSelector = options.surface === "current"
    ? '[data-codex-approval-surface="true"]'
    : options.surface === "card"
    ? '[data-testid="tool-approval-card"]'
    : '[role="dialog"]';
  const hiddenDialog = {
    filter: () => hiddenDialog,
    last: () => hiddenDialog,
    count: async () => 0,
    isVisible: async () => false,
  };
  return {
    page: {
      getByText: (text: string, options: { exact: boolean }) => {
        expect(text).toBe("Allow ChatGPT to use Codex Native?");
        expect(options.exact).toBeTrue();
        return {};
      },
      locator: (selector: string) => selector.includes(surfaceSelector)
        ? dialog
        : hiddenDialog,
    } as unknown as Page,
    pressed,
  };
}

test("manual ChatGPT connector approval pauses and resumes the same browser turn", async () => {
  const fixture = toolConfirmationPage({ disappearAfterReads: 2 });
  const pending: boolean[] = [];
  expect(await resolveChatGptToolConfirmation(fixture.page, "Codex Native", false, undefined, 100,
    undefined, async value => { pending.push(value); })).toBeTrue();
  expect(pending).toEqual([true, false]);
  expect(fixture.pressed).toEqual([]);
});

test("an unanswered ChatGPT connector approval explains the permission setting without choosing Deny", async () => {
  const fixture = toolConfirmationPage();
  const pending: boolean[] = [];
  await expect(resolveChatGptToolConfirmation(fixture.page, "Codex Native", false, undefined, 2,
    undefined, async value => { pending.push(value); })).rejects.toMatchObject({
      code: "chatgpt_tool_approval_required", retryable: false,
    });
  expect(pending).toEqual([true, false]);
  expect(fixture.pressed).toEqual([]);
});

test("explicit connector auto-approval still selects Allow once", async () => {
  const fixture = toolConfirmationPage();
  const pending: boolean[] = [];
  expect(await resolveChatGptToolConfirmation(fixture.page, "Codex Native", true, undefined, 100,
    undefined, async value => { pending.push(value); })).toBeTrue();
  expect(pending).toEqual([]);
  expect(fixture.pressed).toEqual(["Allow once:click"]);
});

test("connector auto-approval accepts the current shortened Allow action", async () => {
  const fixture = toolConfirmationPage({ allowLabel: "Allow" });

  expect(await resolveChatGptToolConfirmation(fixture.page, "Codex Native", true)).toBeTrue();
  expect(fixture.pressed).toEqual(["Allow:click"]);
});

test("cancelling while an approval is pending clears the notice without choosing a button", async () => {
  const fixture = toolConfirmationPage();
  const controller = new AbortController();
  const pending: boolean[] = [];
  await expect(resolveChatGptToolConfirmation(fixture.page, "Codex Native", false, controller.signal, 100,
    undefined, async value => { pending.push(value); if (value) controller.abort(); }))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(pending).toEqual([true, false]);
  expect(fixture.pressed).toEqual([]);
});

test("cancellation before auto-approval never grants permission", async () => {
  const fixture = toolConfirmationPage();
  await expect(resolveChatGptToolConfirmation(fixture.page, "Codex Native", true, AbortSignal.abort()))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(fixture.pressed).toEqual([]);
});

test("one-time auto-approval never selects a permanent permission", async () => {
  const fixture = toolConfirmationPage({ allowLabel: "Always allow" });
  await expect(resolveChatGptToolConfirmation(fixture.page, "Codex Native", true))
    .rejects.toThrow("Approval button not found");
  expect(fixture.pressed).toEqual([]);
});

test("auto-approval recognizes the observed non-dialog approval card", async () => {
  const fixture = toolConfirmationPage({ surface: "card" });

  expect(await resolveChatGptToolConfirmation(fixture.page, "Codex Native", true)).toBeTrue();
  expect(fixture.pressed).toEqual(["Allow once:click"]);
});

test("browser preflight separates model context from one-message transport limits", () => {
  const plus = { localToolsEnabled: false, solAvailable: true, extraHighAvailable: false, proAvailable: false };
  const pro = { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: true };
  const luna = { localToolsEnabled: false, solAvailable: false, extraHighAvailable: false, proAvailable: false };

  try {
    assertChatGptWebInputWithinLimits(90_000, 81_808, "gpt-5.6-sol", "medium", plus);
    throw new Error("expected context-window preflight to fail");
  } catch (error) {
    expect(error).toMatchObject({
      name: "ChatGptWebAdapterError",
      status: 400,
      errorType: "invalid_request_error",
      code: "context_length_exceeded",
      retryable: false,
    });
    expect(String(error)).toContain("/compact");
  }

  expect(() => assertChatGptWebInputWithinLimits(40_999, 32_807, "gpt-5.6-sol", "low", plus)).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(41_000, 32_808, "gpt-5.6-sol", "low", plus)).toThrow(
    "41,000-token context window",
  );
  expect(() => assertChatGptWebInputWithinLimits(89_999, 81_807, "gpt-5.6-sol", "medium", plus)).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(89_999, 81_807, "gpt-5.6-sol", "high", plus)).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(90_000, 81_808, "gpt-5.6-sol", "high", plus)).toThrow(
    "90,000-token context window",
  );
  expect(() => assertChatGptWebInputWithinLimits(100_000, 100_000, "gpt-5.6-sol", "xhigh", pro)).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(100_000, 100_000, "gpt-5.6-sol", "max", pro)).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(28_000, 19_808, "gpt-5.6-luna", "low", luna)).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(28_001, 19_809, "gpt-5.6-luna", "low", luna)).toThrow(
    "ChatGPT Free browser transport budget",
  );

  expect(() => assertChatGptWebInputWithinLimits(
    1,
    1,
    "gpt-5.6-sol",
    "low",
    plus,
    211_256,
  )).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(
    1,
    1,
    "gpt-5.6-sol",
    "low",
    plus,
    211_257,
  )).toThrow("211,256-character ChatGPT composer boundary");
  for (const effort of ["medium", "high"] as const) {
    expect(() => assertChatGptWebInputWithinLimits(
      1,
      1,
      "gpt-5.6-sol",
      effort,
      plus,
      500_000,
    )).not.toThrow();
    expect(() => assertChatGptWebInputWithinLimits(
      1,
      1,
      "gpt-5.6-sol",
      effort,
      plus,
      500_001,
    )).toThrow("500,000-character ChatGPT composer boundary");
  }

  expect(() => assertChatGptWebInputWithinLimits(
    111_192,
    103_000,
    "gpt-5.6-sol",
    "medium",
    pro,
    500_000,
  )).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(
    111_193,
    103_001,
    "gpt-5.6-sol",
    "medium",
    pro,
    500_000,
  )).toThrow("103,000-token ChatGPT browser message boundary");
  expect(() => assertChatGptWebInputWithinLimits(
    112_192,
    104_000,
    "gpt-5.6-sol",
    "max",
    pro,
    520_000,
  )).not.toThrow();
  expect(() => assertChatGptWebInputWithinLimits(
    112_193,
    104_001,
    "gpt-5.6-sol",
    "max",
    pro,
    520_001,
  )).toThrow("104,000-token ChatGPT browser message boundary");
  // Live reasoning-mode HTTP 413 failures occur even below the token budget.
  for (const effort of ["medium", "high", "xhigh"] as const) {
    expect(() => assertChatGptWebInputWithinLimits(
      75_000 + 8_192, 75_000, "gpt-5.6-sol", effort, pro, 500_000,
    )).not.toThrow();
    expect(() => assertChatGptWebInputWithinLimits(
      75_000 + 8_192, 75_000, "gpt-5.6-sol", effort, pro, 520_000,
    )).toThrow("500,000-character ChatGPT composer boundary");
  }
});

test("GPT-6 staged input enforces its measured account and effort ceiling before submission", () => {
  const pro = { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: true };
  for (const effort of ["medium", "high", "xhigh"] as const) {
    expect(() => assertChatGptWebMultipartInputWithinLimits(
      239_999, 40_000, "gpt-5.6-sol", effort, pro, 200_000, 6, undefined, "6",
    )).not.toThrow();
    expect(() => assertChatGptWebMultipartInputWithinLimits(
      240_000, 40_000, "gpt-5.6-sol", effort, pro, 200_000, 6, undefined, "6",
    )).toThrow("240,000-token six-part ceiling");
    expect(() => assertChatGptWebMultipartInputWithinLimits(
      222_386, 40_000, "gpt-5.6-sol", effort, pro, 200_000, 2, undefined, "6",
    )).toThrow("222,386-token two-part ceiling");
    expect(() => assertChatGptWebMultipartInputWithinLimits(
      119_999, 40_000, "gpt-5.6-sol", effort, { ...pro, proAvailable: false }, 200_000, 6, undefined, "6",
    )).not.toThrow();
    expect(() => assertChatGptWebMultipartInputWithinLimits(
      120_000, 40_000, "gpt-5.6-sol", effort, { ...pro, proAvailable: false }, 200_000, 6, undefined, "6",
    )).toThrow("120,000-token six-part ceiling");
    expect(() => assertChatGptWebMultipartInputWithinLimits(
      120_000, 40_000, "gpt-5.6-sol", effort, { ...pro, proAvailable: false }, 200_000, 2, undefined, "6",
    )).toThrow("120,000-token two-part ceiling");
  }
  expect(() => assertChatGptWebMultipartInputWithinLimits(
    100_000, 40_000, "gpt-5.6-sol", "low", pro, 200_000, 6, undefined, "6",
  )).toThrow("GPT-6 Instant uses standard context");
  expect(() => assertChatGptWebMultipartInputWithinLimits(
    333_578, 60_000, "gpt-5.6-sol", "high", pro, 250_000, 6, undefined, "5.6",
  )).not.toThrow();
  expect(() => assertChatGptWebMultipartInputWithinLimits(
    336_578, 60_000, "gpt-5.6-sol", "max", pro, 250_000, 6, undefined, "6",
  )).not.toThrow();
});

test("Bigger Context fits mixed-density whole records within both token and composer limits", () => {
  const capabilities = { localToolsEnabled: false, solAvailable: true, extraHighAvailable: false, proAvailable: false, experimentalBiggerContext: true };
  const dense = "a!b@c#d$e%f^g&h*".repeat(3_750);
  const sparse = "x".repeat(dense.length);
  const whitespace = " ".repeat(450_000);
  // Equal byte sizes must not pack two dense records into one oversized stage. Conversely,
  // token-only balancing must not leave all the low-token whitespace in one oversized composer.
  for (const contents of [
    [dense, dense, sparse, sparse, dense, sparse],
    [dense, dense, whitespace, whitespace, whitespace, whitespace],
  ]) {
    const compiled = compileChatGptWebPrompt({
      modelId: CHATGPT_WEB_MODEL_ID,
      stream: true,
      options: { reasoning: "high" },
      _compactionRequest: true,
      context: {
        systemPrompt: [],
        messages: contents.map((content, index) => ({ role: "user", content, timestamp: index + 1 })),
      },
    }, capabilities, undefined, { experimentalMultipartParts: 6 });
    const multipart = compiled.multipart!;
    const records = multipart.parts.flatMap(part => JSON.parse(part).records);
    expect(records).toEqual(contents.map((content, message_index) => ({
      kind: "message", message_index, message: { role: "user", content },
    })));
    expect(compiled.trimmedCompactionMessages).toBeUndefined();

    const transaction = "ctx_0123456789abcdef0123456789abcdef";
    const stages = multipart.parts.slice(0, -1).map((payload, index) => (
      formatChatGptWebMultipartStage(payload, transaction, index + 1, 6).text
    ));
    const final = formatChatGptWebMultipartCommit(multipart, transaction);
    const maxStageMessageTokens = Math.max(...stages.map(text => estimateTokens(text)));
    const maxStageChars = Math.max(...stages.map(text => text.length));
    const stagingMode = resolveChatGptWebMultipartStagingMode(
      CHATGPT_WEB_MODEL_ID, capabilities, maxStageMessageTokens, maxStageChars,
    );
    const finalMessageTokens = estimateTokens(final);
    expect(() => assertChatGptWebMultipartInputWithinLimits(
      estimateCompiledChatGptWebInputTokens(compiled, CHATGPT_WEB_MODEL_ID),
      Math.max(maxStageMessageTokens, finalMessageTokens),
      CHATGPT_WEB_MODEL_ID, "high", capabilities,
      Math.max(maxStageChars, final.length), 6,
      { stagingEffort: stagingMode.effort, maxStageMessageTokens, maxStageChars, finalMessageTokens, finalMessageChars: final.length },
    )).not.toThrow();
  }
}, 90_000);

test("Bigger Context preflight expands only the total context ceiling and keeps each message boundary", () => {
  const plus = {
    localToolsEnabled: false,
    solAvailable: true,
    extraHighAvailable: false, proAvailable: false,
    experimentalBiggerContext: true,
  };
  const pro = {
    localToolsEnabled: false,
    solAvailable: true,
    extraHighAvailable: true, proAvailable: true,
    experimentalBiggerContext: true,
  };
  expect(() => assertChatGptWebMultipartInputWithinLimits(
    333_578,
    95_000,
    "gpt-5.6-sol",
    "high",
    pro,
    500_000,
    6,
  )).not.toThrow();
  expect(() => assertChatGptWebMultipartInputWithinLimits(
    333_579,
    95_000,
    "gpt-5.6-sol",
    "high",
    pro,
    500_000,
    6,
  )).toThrow("six-part ceiling");
  expect(() => assertChatGptWebMultipartInputWithinLimits(
    222_385,
    95_000,
    "gpt-5.6-sol",
    "high",
    pro,
    500_000,
    2,
  )).not.toThrow();
  expect(() => assertChatGptWebMultipartInputWithinLimits(
    222_386,
    95_000,
    "gpt-5.6-sol",
    "high",
    pro,
    500_000,
    2,
  )).toThrow("two-part ceiling");
  expect(() => assertChatGptWebMultipartInputWithinLimits(
    269_999,
    80_000,
    "gpt-5.6-sol",
    "high",
    plus,
    500_000,
    6,
  )).not.toThrow();
  expect(() => assertChatGptWebMultipartInputWithinLimits(
    270_000,
    80_000,
    "gpt-5.6-sol",
    "high",
    plus,
    500_000,
    6,
  )).toThrow("270,000-token six-part ceiling");
  expect(() => assertChatGptWebMultipartInputWithinLimits(
    180_000,
    80_000,
    "gpt-5.6-sol",
    "high",
    plus,
    500_000,
    2,
  )).toThrow("180,000-token two-part ceiling");
  expect(() => assertChatGptWebMultipartInputWithinLimits(
    280_000,
    103_001,
    "gpt-5.6-sol",
    "high",
    pro,
    500_000,
    6,
  )).toThrow("ChatGPT message boundary");
  expect(() => assertChatGptWebMultipartInputWithinLimits(
    20_000,
    10_000,
    "gpt-5.6-luna",
    "low",
    { localToolsEnabled: false, solAvailable: false, extraHighAvailable: false, proAvailable: false },
    40_000,
    2,
  )).not.toThrow();
});

test("Bigger Context stages use the lowest account mode that can carry the stage", () => {
  const plus = { localToolsEnabled: false, solAvailable: true, extraHighAvailable: false, proAvailable: false };
  const pro = { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: true };
  expect(resolveChatGptWebMultipartStagingMode("gpt-5.6-sol", plus, 20_000, 200_000).effort).toBe("low");
  expect(resolveChatGptWebMultipartStagingMode("gpt-5.6-sol", plus, 23_807, 200_000).effort).toBe("low");
  expect(resolveChatGptWebMultipartStagingMode("gpt-5.6-sol", plus, 23_808, 200_000).effort).toBe("medium");
  expect(resolveChatGptWebMultipartStagingMode("gpt-5.6-sol", plus, 30_000, 200_000).effort).toBe("medium");
  expect(resolveChatGptWebMultipartStagingMode("gpt-5.6-sol", plus, 30_000, 300_000).effort).toBe("medium");
  expect(resolveChatGptWebMultipartStagingMode("gpt-5.6-sol", plus, 80_000, 300_000).effort).toBe("medium");
  // The same text must have the same available input budget inline, staged or in the final part.
  // 80k is the early compaction trigger; the remaining input budget includes an 8192-token reserve.
  expect(resolveChatGptWebMultipartStagingMode("gpt-5.6-sol", plus, 80_169, 276_680).effort).toBe("medium");
  for (const tokens of [81_807, 81_808]) {
    const inline = () => assertChatGptWebInputWithinLimits(tokens + 8_192, tokens, "gpt-5.6-sol", "high", plus, 300_000);
    const stage = () => resolveChatGptWebMultipartStagingMode("gpt-5.6-sol", plus, tokens, 300_000);
    const final = () => assertChatGptWebMultipartInputWithinLimits(
      tokens + 10_000, tokens, "gpt-5.6-sol", "high", plus, 300_000, 6,
      { stagingEffort: "medium", maxStageMessageTokens: 500, maxStageChars: 2_000, finalMessageTokens: tokens, finalMessageChars: 300_000 },
    );
    for (const preflight of [inline, stage, final]) {
      if (tokens === 81_807) expect(preflight).not.toThrow();
      else expect(preflight).toThrow();
    }
  }
  expect(() => resolveChatGptWebMultipartStagingMode(
    "gpt-5.6-sol",
    plus,
    81_808,
    300_000,
  )).toThrow("No ChatGPT effort");
  expect(resolveChatGptWebMultipartStagingMode("gpt-5.6-sol", pro, 100_000, 500_000).effort).toBe("low");
  expect(resolveChatGptWebMultipartStagingMode("gpt-5.6-sol", pro, 100_000, 600_000).effort).toBe("max");
  expect(resolveChatGptWebMultipartStagingMode("gpt-5.6-sol", pro, 104_000, 1_200_000).effort).toBe("max");
  expect(resolveChatGptWebMultipartStagingMode(
    "gpt-5.6-luna",
    { localToolsEnabled: false, solAvailable: false, extraHighAvailable: false, proAvailable: false },
    10_000,
    20_000,
  ).effort).toBe("low");
  expect(() => assertChatGptWebMultipartInputWithinLimits(
    100_000,
    30_000,
    "gpt-5.6-sol",
    "low",
    plus,
    300_000,
    6,
    {
      stagingEffort: "medium",
      maxStageMessageTokens: 30_000,
      maxStageChars: 300_000,
      finalMessageTokens: 1_000,
      finalMessageChars: 4_000,
    },
  )).not.toThrow();
});

test("browser diagnostics redact context envelopes and capability values", () => {
  const diagnostic = redactChatGptUiDiagnostic(
    "<codex_context_json>private context</codex_context_json> turn_12345678901234567890 binding_12345678901234567890",
  );
  expect(diagnostic).not.toContain("private context");
  expect(diagnostic).not.toContain("12345678901234567890");
  expect(diagnostic).toContain("<codex_context_json>[redacted]</codex_context_json>");
});

test("browser diagnostic state drops every rendered text field before persistence", () => {
  const diagnostic = sanitizeChatGptBrowserDiagnosticState({
    url: "https://chatgpt.com/c/private-conversation-id",
    title: "private conversation title",
    documentComplete: false,
    composer: { unrecognizedEditors: [{
      tag: "textarea", role: null, attributes: { placeholder: true, id: false },
      inForm: false, focused: true, value: "private draft", placeholder: "private hint",
    }] },
    location: { origin: "https://chatgpt.com", pathSegments: 2, temporaryChat: false },
    connectorRows: [{
      tag: "a",
      role: "button",
      testId: "private-account-row",
      text: "private sidebar conversation",
      textChars: 28,
    }],
    overlays: [{ role: "status", text: "private suggestion", textChars: 18 }],
  });
  const encoded = JSON.stringify(diagnostic);
  expect(encoded).not.toContain("private");
  expect(diagnostic).toEqual({
    documentComplete: false,
    composer: { unrecognizedEditors: [{
      tag: "textarea", role: null, attributes: { placeholder: true, id: false }, inForm: false, focused: true,
    }] },
    location: { origin: "https://chatgpt.com", pathSegments: 2, temporaryChat: false },
    connectorRows: [{ tag: "a", role: "button", textChars: 28 }],
    overlays: [{ role: "status", textChars: 18 }],
  });
});

test("browser stage diagnostics use safe bounded artifact names", () => {
  expect(browserDiagnosticCheckpoint("effort menu / before click")).toBe("effort-menu-before-click");
  expect(browserDiagnosticCheckpoint("../turn_token secret")).toBe("turn_token-secret");
  expect(browserDiagnosticCheckpoint("x".repeat(200))).toHaveLength(80);
});

test("visible DOM trace interleaves statuses and explicit intermediate commentary", () => {
  const tracker = new ChatGptVisibleTraceTracker(100);
  const initialBlocks = [
    { kind: "status", text: "Reviewed architecture documentation" },
    { kind: "commentary", text: "The implementation has a concrete state drift." },
    { kind: "answer", text: "Final answer still streaming" },
  ] as const;
  expect(tracker.observe([...initialBlocks], false, 1_000)).toEqual([]);
  expect(tracker.observe([...initialBlocks], false, 1_100)).toEqual([
    { kind: "reasoning", text: "Reviewed architecture documentation" },
    { kind: "commentary", text: "The implementation has a concrete state drift." },
  ]);
  const commentaryBlocks = [
    { kind: "status", text: "Reviewed architecture documentation" },
    { kind: "commentary", text: "The implementation has a concrete state drift." },
    { kind: "status", text: "Inspecting runtime evidence" },
    { kind: "commentary", text: "The browser DOM confirms the boundary." },
    { kind: "answer", text: "Final answer still streaming" },
  ] as const;
  expect(tracker.observe([...commentaryBlocks], false, 1_200)).toEqual([]);
  expect(tracker.observe([...commentaryBlocks], false, 1_300)).toEqual([
    { kind: "reasoning", text: "Inspecting runtime evidence" },
    { kind: "commentary", text: "The browser DOM confirms the boundary." },
  ]);
  expect(tracker.observe([
    { kind: "answer", text: "Final answer complete" },
  ], true)).toEqual([]);
});

test("visible DOM trace does not duplicate a phase after a transient DOM disappearance", () => {
  const tracker = new ChatGptVisibleTraceTracker(100);
  expect(tracker.observe([{ kind: "status", text: "Thinking" }], false, 1_000)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "Thinking" }], false, 1_100)).toEqual([
    { kind: "reasoning", text: "Thinking" },
  ]);
  expect(tracker.observe([], false, 1_150)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "Thinking" }], false, 1_300)).toEqual([]);
});

test("streaming commentary resumes by delta after a transient DOM disappearance", () => {
  const tracker = new ChatGptVisibleTraceTracker(0);
  expect(tracker.observe([{ kind: "commentary", text: "Checking sources" }], false, 1_000)).toEqual([
    { kind: "commentary", text: "Checking sources" },
  ]);
  expect(tracker.observe([], false, 1_010)).toEqual([]);
  expect(tracker.observe([
    { kind: "commentary", text: "Checking sources and dates" },
  ], false, 1_020)).toEqual([
    { kind: "commentary", text: " and dates", continuation: true },
  ]);
});

test("visible DOM trace emits a short-lived reasoning label on its first observation", () => {
  const tracker = new ChatGptVisibleTraceTracker(0);
  expect(tracker.observe([
    { kind: "status", text: "Binding Codex turn context" },
  ], false, 1_000)).toEqual([
    { kind: "reasoning", text: "Binding Codex turn context" },
  ]);
});

test("completed-turn evidence flushes a short-lived reasoning label immediately", () => {
  const tracker = new ChatGptVisibleTraceTracker(10_000);
  expect(tracker.observe([
    { kind: "status", text: "Reviewing ChatGPT Web Prompt and State Handling" },
  ], true, 1_000)).toEqual([
    { kind: "reasoning", text: "Reviewing ChatGPT Web Prompt and State Handling" },
  ]);
});

test("a structurally completed trailing Pro commentary does not wait for another parsed trace block", () => {
  const tracker = new ChatGptVisibleTraceTracker(100);
  const commentary = [{
    kind: "commentary",
    text: "The tracked worktree is clean; I’m preserving the untracked user artifacts.",
    complete: true,
  }] as const;
  expect(tracker.observe([...commentary], false, 1_000)).toEqual([]);
  expect(tracker.observe([...commentary], false, 1_100)).toEqual([{
    kind: "commentary",
    text: "The tracked worktree is clean; I’m preserving the untracked user artifacts.",
  }]);
});

test("visible DOM trace emits one complete commentary paragraph before the next action", () => {
  const tracker = new ChatGptVisibleTraceTracker(100);
  const initial = [
    { kind: "commentary", text: "I’m reading", complete: false },
  ] as const;
  expect(tracker.observe([...initial], false, 1_000)).toEqual([]);
  const expanded = [
    { kind: "commentary", text: "I’m reading the repository’s mandatory architecture", complete: false },
  ] as const;
  expect(tracker.observe([...expanded], false, 1_150)).toEqual([]);
  const completed = [
    { kind: "commentary", text: "I’m reading the repository’s mandatory architecture", complete: true },
    { kind: "status", text: "Read context file contents" },
  ] as const;
  expect(tracker.observe([...completed], false, 1_250)).toEqual([
    { kind: "commentary", text: "I’m reading the repository’s mandatory architecture" },
  ]);
  expect(tracker.observe([...completed], false, 1_350)).toEqual([
    { kind: "reasoning", text: "Read context file contents" },
  ]);
  expect(tracker.observe([...completed], false, 1_450)).toEqual([]);
});

test("Stopped thinking is an explicit upstream error, not a user cancellation or a proven quota error", () => {
  const error = chatGptStoppedThinkingError();
  expect(error).toMatchObject({ status: 502, errorType: "server_error", code: "chatgpt_stopped_thinking", retryable: false });
  expect(error.message).toContain("usage limit may have been reached");
  expect(error.message).not.toContain("5 seconds");
});

test("stopped-thinking detection recognizes localized UI without matching response content", () => {
  const { createWindow } = require("@mixmark-io/domino") as {
    createWindow(html: string): { document: Document; NodeFilter: typeof NodeFilter };
  };
  const worker = readFileSync("src/adapters/chatgpt-web/browser-worker.ts", "utf8");
  const source = worker.split("const stoppedThinkingVisible = (() => {")[1]?.split("})();")[0];
  if (!source) throw new Error("Stopped-thinking predicate is missing");
  const javascript = new Bun.Transpiler({ loader: "ts" }).transformSync(
    `function detect(root, options, document, NodeFilter, renderedInDom, overlapsRenderedAnswer, overlapsCommentary) { ${source} }`,
  );
  const detect = new Function(`${javascript}; return detect;`)();
  const stopped = (html: string): boolean => {
    const window = createWindow(`<article id="old"><button>已停止思考</button></article><article id="current">${html}</article>`);
    const root = window.document.getElementById("current")!;
    const overlaps = (selector: string) => (candidate: HTMLElement) => Array.from(root.querySelectorAll(selector))
      .some(content => content.contains(candidate) || candidate.contains(content));
    return detect(root, { stoppedThinkingLabels: CHATGPT_STOPPED_THINKING_LABELS }, window.document,
      window.NodeFilter, (element: HTMLElement) => element.style.display !== "none"
        && element.style.visibility !== "hidden" && element.style.opacity !== "0",
      overlaps(".answer"), overlaps(".commentary"));
  };
  // Independent observed labels include distinct Simplified/Traditional Chinese and Japanese.
  for (const label of ["已停止思考", "已中斷思考", "思考を停止しました", "Stopped thinking",
    "Рассуждение остановлено", "توقّف التفكير", "Réflexion interrompue", "생각 중지됨"]) {
    expect(stopped(`<div data-streaming-response-status><button>${label}</button></div>`)).toBeTrue();
    expect(stopped(`<button aria-label="  ${label}  ">Status</button>`)).toBeTrue();
    for (const html of [
      `<div class="answer"><p>${label}</p></div>`,
      `<div class="commentary"><p>${label}</p></div>`,
      `<pre><code>${label}</code></pre>`,
      `<blockquote>${label}</blockquote>`,
      `<div class="answer"><button aria-label="${label}">quoted</button></div>`,
      `<div style="display:none"><button aria-label="${label}">${label}</button></div>`,
      `<button style="visibility:hidden">${label}</button>`,
      `<div style="opacity:0"><button>${label}</button></div>`,
      `<button>"${label}"</button>`,
    ]) expect(stopped(html)).toBeFalse();
  }
  expect(stopped('<button>Stopped\n  thinking</button>')).toBeTrue();
  expect(stopped('<div class="answer">Current answer</div>')).toBeFalse();
  expect(stopped('<button>Thinking</button>')).toBeFalse();
  expect(stopped('<button>Stop thinking</button>')).toBeFalse();
});

test("visible DOM trace keeps a complete action phrase instead of a nested count", () => {
  expect(new ChatGptVisibleTraceTracker(0).observe([
    { kind: "status", text: "Searched\n5\nsites" },
  ], false)).toEqual([
    { kind: "reasoning", text: "Searched 5 sites" },
  ]);
});

test("visible DOM trace waits out animated Pro fragments and appends genuine growth", () => {
  const tracker = new ChatGptVisibleTraceTracker(100);
  expect(tracker.observe([{ kind: "status", text: "I" }], false, 1_000)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "I’m" }], false, 1_025)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "’m seeking" }], false, 1_050)).toEqual([]);
  expect(tracker.observe([{ kind: "status", text: "a concrete stack" }], false, 1_075)).toEqual([]);
  expect(tracker.observe([
    { kind: "status", text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity" },
  ], false, 1_100)).toEqual([]);
  expect(tracker.observe([
    { kind: "status", text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity" },
  ], false, 1_200)).toEqual([{
    kind: "reasoning",
    text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity",
  }]);

  expect(tracker.observe([
    { kind: "status", text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity, including validation" },
  ], false, 1_250)).toEqual([]);
  expect(tracker.observe([
    { kind: "status", text: "I’m seeking a concrete stack to automate dump.cs → RVA → Ghidra → rewrite → Unity, including validation" },
  ], false, 1_350)).toEqual([{
    kind: "reasoning",
    text: ", including validation",
    continuation: true,
  }]);
});

test("trace parsing excludes the Answer now UI control", () => {
  expect(isChatGptTraceControl({ kind: "status", text: "Answer now" })).toBe(true);
  expect(isChatGptTraceControl({ kind: "status", text: "Thinking" })).toBe(true);
  expect(isChatGptTraceControl({ kind: "status", text: "Switch model", uiControl: true })).toBe(true);
  expect(isChatGptTraceControl({ kind: "status", text: "More actions", uiControl: true })).toBe(true);
  expect(isChatGptTraceControl({ kind: "status", text: "Inspecting models", uiControl: false })).toBe(false);
  expect(isChatGptTraceControl({ kind: "status", text: "Reviewing repository invariants" })).toBe(false);
  expect(isChatGptTraceControl({ kind: "answer", text: "Answer now" })).toBe(false);
});

test("trace parsing removes an Answer now control appended to live reasoning", () => {
  expect(stripChatGptTraceControlSuffix({
    kind: "status",
    text: "Pro thinking\nAnswer now",
  })).toEqual({
    kind: "status",
    text: "Pro thinking",
  });
  expect(stripChatGptTraceControlSuffix({
    kind: "status",
    text: "Answer now",
  })).toEqual({
    kind: "status",
    text: "",
  });
  expect(stripChatGptTraceControlSuffix({
    kind: "answer",
    text: "Tell the user to select Answer now",
  })).toEqual({
    kind: "answer",
    text: "Tell the user to select Answer now",
  });
});

test("browser DOM health fails closed on a vanished or empty ChatGPT response", () => {
  const missing = new ChatGptTurnDomHealthTracker(1_000, 500);
  const absent = {
    responsePresent: false,
    running: false,
    currentText: "",
    completionActionVisible: false,
  };
  expect(missing.update(absent, 1_000)).toBeUndefined();
  expect(missing.update(absent, 2_000)).toContain("did not create a response DOM");

  const empty = new ChatGptTurnDomHealthTracker(1_000, 500);
  const terminal = {
    ...absent,
    responsePresent: true,
    running: false,
    completionActionVisible: true,
  };
  expect(empty.update(terminal, 1_000)).toBeUndefined();
  expect(empty.update(terminal, 1_500)).toContain("completed without a final answer");

  const missingCompletionAction = new ChatGptTurnDomHealthTracker(1_000, 500, 750);
  const completedWithoutMarker = {
    ...terminal,
    currentText: "complete answer",
    completionActionVisible: false,
  };
  expect(missingCompletionAction.update(completedWithoutMarker, 1_000)).toBeUndefined();
  expect(missingCompletionAction.update(completedWithoutMarker, 1_749)).toBeUndefined();
  expect(missingCompletionAction.update(completedWithoutMarker, 1_750)).toContain("without a final answer");
});

test("visible generation suspends DOM health and restarts its grace when Stop disappears", () => {
  const tracker = new ChatGptTurnDomHealthTracker(1_000, 500);
  const absent = { responsePresent: false, running: false, currentText: "", completionActionVisible: false };
  expect(tracker.update(absent, 0)).toBeUndefined();
  expect(tracker.update({ ...absent, running: true }, 500)).toBeUndefined();
  expect(tracker.update({ ...absent, running: true }, 60_000)).toBeUndefined();
  expect(tracker.update(absent, 61_000)).toBeUndefined();
  expect(tracker.update(absent, 61_999)).toBeUndefined();
  expect(tracker.update(absent, 62_000)).toContain("did not create a response DOM");
});

test("an idle empty response without completion controls cannot keep the turn alive indefinitely", () => {
  // #760: a response shell exists, but the page shows an error instead of an answer or Retry.
  const health = new ChatGptTurnDomHealthTracker(1_000, 500, 750);
  const stalled = { responsePresent: true, running: false, currentText: "", completionActionVisible: false,
    activityText: "Last tool completed" };
  expect(health.update(stalled, 0)).toBeUndefined();
  expect(health.update(stalled, 749)).toBeUndefined();
  expect(health.update(stalled, 750)).toContain("without a final answer");

  // Genuine visible activity, generation, and MCP progress each restart the grace period.
  const progressing = { ...stalled, activityText: "Research continues" };
  expect(health.update(progressing, 800)).toBeUndefined();
  expect(health.update(progressing, 1549)).toBeUndefined();
  expect(health.update({ ...progressing, running: true }, 1550)).toBeUndefined();
  expect(health.update({ ...progressing, running: true }, 100_000)).toBeUndefined();
  expect(health.update(progressing, 100_100)).toBeUndefined();
  health.suspendForProgress();
  expect(health.update({ ...progressing, externalProgressLive: true }, 200_000)).toBeUndefined();
  expect(health.update(progressing, 300_000)).toBeUndefined();
  expect(health.update(progressing, 300_749)).toBeUndefined();
  expect(health.update(progressing, 300_750)).toContain("without a final answer");
  expect(health.update({ ...progressing, currentText: "Final answer", completionActionVisible: true }, 301_000)).toBeUndefined();
});

test("stalled-turn diagnostics record DOM metrics without response or overlay content", () => {
  const workerSource = readFileSync(new URL("../src/adapters/chatgpt-web/browser-worker.ts", import.meta.url), "utf8");
  const start = workerSource.indexOf("private async stalledTurnDiagnostic");
  const end = workerSource.indexOf("private async runExclusive", start);
  const diagnosticSource = workerSource.slice(start, end);
  expect(diagnosticSource).toContain("textChars:");
  expect(diagnosticSource).toContain("htmlChars:");
  expect(diagnosticSource).not.toContain("innerText.trim()");
  expect(diagnosticSource).toContain('innerText ?? candidate.textContent ?? ""');
  expect(diagnosticSource).not.toMatch(/\btext:\s*(?:root|candidate)\.innerText/);
  expect(diagnosticSource).not.toMatch(/\bariaLabel:\s*candidate\.getAttribute/);
});

test("browser send accepts only new logical turns or generation, not remounted history", () => {
  const idle = {
    initialTurnIdentities: ["old-user", "old-answer", "current-user", "current-answer"],
    userIdentities: ["current-user"],
    responseIdentities: ["current-answer"],
    generationRunning: false,
  };
  expect(chatGptSubmissionEvidence(idle)).toBeUndefined();
  expect(chatGptSubmissionEvidence({ ...idle, userIdentities: ["old-user", "current-user"] })).toBeUndefined();
  expect(chatGptSubmissionEvidence({ ...idle, responseIdentities: ["old-answer", "current-answer"] })).toBeUndefined();
  expect(chatGptSubmissionEvidence({ ...idle, userIdentities: ["current-user", "new-user"] })).toBe("user_turn");
  expect(chatGptSubmissionEvidence({ ...idle, responseIdentities: ["current-answer", "new-answer"] })).toBe("assistant_turn");
  expect(chatGptSubmissionEvidence({ ...idle, generationRunning: true })).toBe("generation_running");
});

test("visible reasoning keeps the browser turn healthy before final assistant markdown exists", () => {
  const health = new ChatGptTurnDomHealthTracker(1_000, 500);
  const reasoning = {
    responsePresent: true,
    running: false,
    currentText: "",
    completionActionVisible: false,
  };
  expect(health.update(reasoning, 1_000)).toBeUndefined();
  expect(health.update(reasoning, 10_000)).toBeUndefined();
});

test("suspending DOM health for proven MCP progress restarts the missing-response window", () => {
  const tracker = new ChatGptTurnDomHealthTracker(1_000, 500);
  const absent = {
    responsePresent: false,
    running: false,
    currentText: "",
    completionActionVisible: false,
  };

  // The response DOM is unavailable from the first observation, so the window opens here.
  expect(tracker.update(absent, 1_000)).toBeUndefined();

  // Proven tool-call activity suspends the check. Charging that suspended stretch against the
  // grace period is what let a live turn be cancelled the moment liveness lapsed.
  tracker.suspendForProgress();

  expect(tracker.update(absent, 10_000)).toBeUndefined();
  expect(tracker.update(absent, 10_999)).toBeUndefined();
  expect(tracker.update(absent, 11_000)).toContain("did not create a response DOM");
});

test("clearing the missing-response window preserves whether a response was ever observed", () => {
  const tracker = new ChatGptTurnDomHealthTracker(1_000, 500);
  const present = {
    responsePresent: true,
    running: true,
    currentText: "partial",
    completionActionVisible: false,
  };
  const absent = { ...present, responsePresent: false, running: false, currentText: "" };

  expect(tracker.update(present, 1_000)).toBeUndefined();
  expect(tracker.update(absent, 1_500)).toBeUndefined();
  tracker.suspendForProgress();
  expect(tracker.update(absent, 5_000)).toBeUndefined();
  expect(tracker.update(absent, 6_000)).toContain("response DOM disappeared");
});

test("re-observing a completed reply restarts only the empty-answer grace", () => {
  const empty = {
    responsePresent: true,
    running: false,
    currentText: "",
    completionActionVisible: true,
  };
  const tracker = new ChatGptTurnDomHealthTracker(1_000, 500, 750);
  expect(tracker.update(empty, 0)).toBeUndefined();
  expect(tracker.update(empty, 500)).toContain("completed without a final answer");
  tracker.restartEmptyCompletionGrace();
  expect(tracker.update(empty, 750)).toBeUndefined();
  expect(tracker.update(empty, 1_249)).toBeUndefined();
  expect(tracker.update(empty, 1_250)).toContain("completed without a final answer");

  const missing = { ...empty, responsePresent: false, completionActionVisible: false };
  expect(tracker.update(missing, 1_500)).toBeUndefined();
  tracker.restartEmptyCompletionGrace();
  expect(tracker.update(missing, 2_500)).toContain("response DOM disappeared");
});

test("the launcher helper transport carries MCP progress into the out-of-process browser worker", () => {
  const client = readFileSync("src/adapters/chatgpt-web/launcher-helper-client.ts", "utf8");
  const helper = readFileSync("src/adapters/chatgpt-web/browser-helper-main.ts", "utf8");

  // The browser worker runs in the helper process while the Codex MCP broker runs in the daemon.
  // If progress stops crossing that boundary the worker silently observes "never live" and cancels
  // turns whose tool calls are still completing, so both ends of the transport are asserted here.
  expect(client).toContain("forwardProgress");
  expect(client).toMatch(/type: "progress", id: turn\.traceId, snapshot/);
  expect(helper).toMatch(/message\.type === "progress"/);
  expect(helper).toContain("ChatGptMirroredTurnProgress");
  expect(helper).toMatch(/externalProgress: progress/);
});

test("both response loops check explicit Stopped thinking before acknowledging further MCP work", () => {
  const worker = readFileSync("src/adapters/chatgpt-web/browser-worker.ts", "utf8");
  for (const method of ["private async waitForMultipartAcknowledgement(", "private async runBrowserTurn("]) {
    const loop = worker.slice(worker.indexOf(method));
    const failure = loop.indexOf("if (snapshot.stoppedThinkingVisible) throw chatGptStoppedThinkingError();");
    const acknowledgement = loop.indexOf(".acknowledgeToolBatch(", failure);
    expect(failure).toBeGreaterThan(0);
    expect(acknowledgement).toBeGreaterThan(failure);
  }
  expect((worker.match(/domHealthTracker\.suspendForProgress\(\)/g) ?? []).length).toBe(2);
});

test("proven MCP progress vetoes every terminal DOM conclusion, not just a missing response", () => {
  // Tool activity remains authoritative when the response DOM is present but its completion action
  // has not appeared yet.
  const stalled = new ChatGptTurnDomHealthTracker(1_000, 500, 750);
  const answeredWithoutCompletionAction = {
    responsePresent: true,
    running: false,
    currentText: "partial answer",
    completionActionVisible: false,
  };

  expect(stalled.update({ ...answeredWithoutCompletionAction, externalProgressLive: true }, 1_000)).toBeUndefined();
  expect(stalled.update({ ...answeredWithoutCompletionAction, externalProgressLive: true }, 10_000)).toBeUndefined();

  // Once observable progress stops, the window starts fresh rather than charging the live stretch.
  expect(stalled.update(answeredWithoutCompletionAction, 10_100)).toBeUndefined();
  expect(stalled.update(answeredWithoutCompletionAction, 10_849)).toBeUndefined();
  expect(stalled.update(answeredWithoutCompletionAction, 10_850)).toContain("without a final answer");

  const empty = new ChatGptTurnDomHealthTracker(1_000, 500, 750);
  const completedEmpty = {
    responsePresent: true,
    running: false,
    currentText: "",
    completionActionVisible: true,
  };
  expect(empty.update({ ...completedEmpty, externalProgressLive: true }, 1_000)).toBeUndefined();
  expect(empty.update({ ...completedEmpty, externalProgressLive: true }, 9_000)).toBeUndefined();
  expect(empty.update(completedEmpty, 9_100)).toBeUndefined();
  expect(empty.update(completedEmpty, 9_600)).toContain("completed without a final answer");
});

test("live external progress still records that a response DOM was observed", () => {
  const tracker = new ChatGptTurnDomHealthTracker(1_000, 500);
  const absent = {
    responsePresent: false,
    running: false,
    currentText: "",
    completionActionVisible: false,
  };

  expect(tracker.update({
    responsePresent: true,
    running: true,
    currentText: "",
    completionActionVisible: false,
    externalProgressLive: true,
  }, 1_000)).toBeUndefined();

  // The turn is reported as vanished rather than never created, so `sawResponse` survived.
  expect(tracker.update(absent, 2_000)).toBeUndefined();
  expect(tracker.update(absent, 3_000)).toContain("response DOM disappeared");
});

test("an accepted turn survives internal observation faults instead of being torn down", () => {
  const worker = readFileSync("src/adapters/chatgpt-web/browser-worker.ts", "utf8");

  // A TypeError while reading the page is a defect in this worker, not evidence about ChatGPT.
  // Failing the turn on one loses an accepted ChatGPT turn that is never resent.
  expect(MAX_CHATGPT_INTERNAL_OBSERVATION_FAULTS).toBeGreaterThan(1);
  expect(worker).toContain("if (!(error instanceof TypeError) || observedThisIteration) throw error;");
  expect(worker).toContain("internalObservationFaults = 0;");
  expect(worker).toMatch(/internalObservationFaults > MAX_CHATGPT_INTERNAL_OBSERVATION_FAULTS/);

  // Liveness may postpone a verdict but never waive it, so a tool call that never returns cannot
  // hold an undeadlined turn open forever.
  expect(CHATGPT_EXTERNAL_PROGRESS_STALL_CEILING_MS).toBeGreaterThan(CHATGPT_RESPONSE_DOM_GRACE_MS);

  // Chain-of-thought containment is commentary regardless of document position.
  expect(worker).toContain('candidate.closest(\'[data-testid^="cot-v5"]\') !== null');
});

test("stale MCP progress stops suppressing DOM health without penalising long active turns", () => {
  const outstanding = {
    revision: 2,
    lastToolBatchRevision: 2,
    activeToolCalls: 1,
    lastProgressAt: 1_000,
  };

  // An outstanding call reports liveness regardless of age, so age is bounded separately: a tool
  // that never returns must not hold a turn open forever, since turns carry no deadline by default.
  expect(chatGptExternalProgressSuppressesDomHealth(outstanding, 1_000)).toBeTrue();
  expect(chatGptExternalProgressSuppressesDomHealth(
    outstanding,
    1_000 + CHATGPT_EXTERNAL_PROGRESS_STALL_CEILING_MS - 1,
  )).toBeTrue();
  expect(chatGptExternalProgressSuppressesDomHealth(
    outstanding,
    1_000 + CHATGPT_EXTERNAL_PROGRESS_STALL_CEILING_MS,
  )).toBeFalse();

  // A turn that keeps calling tools stays suppressed no matter how long it has been running, so
  // the bound is silence since the last activity rather than total turn duration.
  const hoursIn = 4 * 60 * 60_000;
  expect(chatGptExternalProgressSuppressesDomHealth(
    { ...outstanding, lastProgressAt: hoursIn },
    hoursIn + 1_000,
  )).toBeTrue();

  // No recorded activity is never evidence.
  expect(chatGptExternalProgressSuppressesDomHealth(undefined, 1_000)).toBeFalse();
  expect(chatGptExternalProgressSuppressesDomHealth(
    { revision: 0, lastToolBatchRevision: 0, activeToolCalls: 0 },
    1_000,
  )).toBeFalse();
});

test("the daemon prefers the browser helper that shipped beside its own entrypoint", () => {
  const client = readFileSync("src/adapters/chatgpt-web/launcher-helper-client.ts", "utf8");
  const helper = readFileSync("src/adapters/chatgpt-web/browser-helper-main.ts", "utf8");

  // The launcher advertises the helper inside its signed application bundle while the daemon runs
  // from a versioned runtime directory, so the two update independently. A daemon that spoke a
  // newer protocol to an older helper had its frame routed to the run handler, which dereferenced
  // a turn the frame never carried and destroyed the turn with an opaque TypeError.
  expect(client).toContain("bundledHelperScript()");
  expect(client).toMatch(/browserHelperScriptPath \?\? this\.bundledHelperScript\(\) \?\? descriptor\.helper\.script/);

  // Belt and braces: negotiate the frame, and never treat an unrecognised frame as a run.
  expect(client).toContain('this.helperFeatures.has("progress")');
  expect(client).toContain('this.helperFeatures.has("tool-boundary-ack")');
  expect(client).toContain('this.helperFeatures.has("completion-fence")');
  expect(helper).toMatch(/message\.type === "run"/);
  expect(helper).toContain("Browser helper received an unsupported message type");

  // A malformed liveness hint is not authoritative evidence that the active turn failed.
  expect(helper).toContain("discarded an invalid MCP progress frame");
});


test("multipart observation surfaces Stopped thinking on its first observation even with live MCP work", async () => {
  const absent = { last() { return this; }, filter() { return this; }, isVisible: async () => false,
    evaluate: async () => false,
    evaluateAll: async () => false,
    getByText() { return this; }, getByTestId() { return this; } };
  const page = { isClosed: () => false, locator: () => absent };
  const binding = { identity: "group:assistant:current", locator: absent };
  const snapshot = { responsePresent: true, stoppedThinkingVisible: true, visibleText: "", completionActionVisible: false };
  let observations = 0;
  let acknowledged = false;
  const progress = {
    snapshot: () => ({ revision: 1, lastToolBatchRevision: 1, activeToolCalls: 1, lastProgressAt: Date.now() }),
    acknowledgeToolBatch: async () => { acknowledged = true; },
  };
  const observe = (ChatGptBrowserWorker.prototype as any).waitForMultipartAcknowledgement;
  await expect(observe.call({ responseDomSnapshot: async () => { observations += 1; return snapshot; } },
    page, binding, {}, {}, Date.now() + 1_000, undefined, progress,
  )).rejects.toMatchObject({ code: "chatgpt_stopped_thinking", retryable: false });
  expect(observations).toBe(1);
  expect(acknowledged).toBeFalse();
});

test("the shipped commentary classifier separates answer Markdown from reasoning in a real DOM", () => {
  // The classifier runs inside page.evaluate, so it cannot be imported. Extract and execute the
  // exact shipped source so the test covers the code that actually runs.
  // domino ships without module typings; it is already present as a turndown dependency and is
  // the only DOM implementation available to this suite.
  const { createDocument } = require("@mixmark-io/domino") as {
    createDocument: (html: string) => {
      body: { querySelectorAll: (selector: string) => ArrayLike<HTMLElement> };
    };
  };
  const worker = readFileSync("src/adapters/chatgpt-web/browser-worker.ts", "utf8");
  const source = worker.split("// CHATGPT_COMMENTARY_CLASSIFIER_BEGIN")[1]?.split("// CHATGPT_COMMENTARY_CLASSIFIER_END")[0];
  if (!source) throw new Error("commentary classifier sentinels are missing from browser-worker.ts");
  const javascript = source
    .replace(/:\s*HTMLElement\[\]/g, "")
    .replace(/\):\s*\{[^}]*\}\s*=>/, ") =>");
  const selectChatGptAnswerRoots = new Function(
    `${javascript}; return selectChatGptAnswerRoots;`,
  )() as (roots: unknown[], statuses: unknown[]) => { answerRoots: Array<{ textContent: string }> };

  const answerFor = (html: string): string => {
    const document = createDocument(`<body>${html}</body>`);
    // domino's NodeList is array-like rather than iterable.
    const roots = Array.from(document.body.querySelectorAll(".markdown"))
      .filter(candidate => !candidate.parentElement?.closest(".markdown"));
    const statuses = Array.from(document.body.querySelectorAll("[data-streaming-response-status]"));
    return selectChatGptAnswerRoots(roots, statuses).answerRoots
      .map(root => (root.textContent ?? "").trim())
      .filter(Boolean)
      .join(" | ");
  };

  // Commentary that precedes the live status, and commentary nested inside one, stay excluded.
  expect(answerFor(
    '<div class="markdown">COMMENTARY</div>'
    + '<div data-streaming-response-status>live</div>'
    + '<div class="markdown">ANSWER</div>',
  )).toBe("ANSWER");
  expect(answerFor(
    '<div data-streaming-response-status><div class="markdown">NESTED</div></div>'
    + '<div class="markdown">ANSWER</div>',
  )).toBe("ANSWER");

  // Reasoning rendered inside a chain-of-thought component is commentary wherever it sits.
  expect(answerFor(
    '<div data-streaming-response-status>s1</div>'
    + '<div data-testid="cot-v5-block"><div class="markdown">THINKING</div></div>'
    + '<div class="markdown">ANSWER</div>',
  )).toBe("ANSWER");

  // A later status container must not hide answer text that appears before it in the DOM.
  expect(answerFor(
    '<div data-streaming-response-status>s1</div>'
    + '<div class="markdown">ANSWER</div>'
    + '<div data-streaming-response-status>s2</div>',
  )).toBe("ANSWER");
  expect(answerFor(
    '<div data-streaming-response-status>s1</div>'
    + '<div class="markdown">PART ONE</div>'
    + '<div data-streaming-response-status>s2</div>'
    + '<div class="markdown">PART TWO</div>',
  )).toBe("PART ONE | PART TWO");

  // A turn with no status container at all is entirely answer.
  expect(answerFor('<div class="markdown">ONLY ANSWER</div>')).toBe("ONLY ANSWER");
});

test("embedded chart hydration cannot replace Markdown answer content with renderer UI", () => {
  const { createDocument, createWindow } = require("@mixmark-io/domino") as {
    createDocument(html: string): { body: HTMLElement };
    createWindow(): { HTMLElement: unknown; Node: unknown };
  };
  const worker = readFileSync("src/adapters/chatgpt-web/browser-worker.ts", "utf8");
  const source = worker.split("// CHATGPT_MARKDOWN_CONTENT_BEGIN")[1]?.split("// CHATGPT_MARKDOWN_CONTENT_END")[0];
  if (!source) throw new Error("Markdown content projection is missing from browser-worker.ts");
  const javascript = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
  const window = createWindow();
  const { contentFor, textFor } = new Function("HTMLElement", "Node",
    `${javascript}; return { contentFor: chatGptMarkdownContent, textFor: markdownText };`,
  )(window.HTMLElement, window.Node) as {
    contentFor(root: HTMLElement): HTMLElement;
    textFor(root: HTMLElement): string;
  };
  const prose = '<p data-start="0" data-end="20">Keep 正在加载图表… literally.</p>';
  const code = '<pre data-start="22" data-end="80"><code class="language-vega-lite">{"mark":"line"}</code></pre>';
  const tail = '<ol start="3"><li><p>Actual answer</p></li></ol><span>Inline tail</span>';
  const expected = chatGptHtmlToMarkdown(prose + code + tail);
  // The chart wrapper, busy state, status row and preview pane are taken from real DEV DOM.
  // Exercise two locales and a terminal preview error without making text a widget selector.
  for (const label of ["Creating chart", "正在加载图表…", "Preview failed"]) {
    const before = createDocument(prose + code + '<button><span class="sr-only">Copy</span></button>'
      + '<span class="contents"><div aria-busy="true" class="chart-widget-container">'
      + `<section><div role="status">${label}</div></section></div></span>`
      + `<div data-start="82" data-end="150"><div data-code-block-preview-pane="vega-lite">${label}</div></div>`
      + tail).body;
    const original = before.innerHTML;
    const projected = contentFor(before);
    const after = createDocument(prose + code + '<button><span class="sr-only">Copied</span></button>'
      + '<span class="contents"><div class="chart-widget-container">'
      + '<button>Chart options</button><svg><text>0369Day 1Day 2</text></svg></div></span>'
      + '<div data-start="82" data-end="150"><div data-code-block-preview-pane="vega-lite"><iframe title="Preview"></iframe></div></div>'
      + tail).body;
    const hydrated = contentFor(after);
    expect(projected.innerHTML).toBe(hydrated.innerHTML);
    expect(projected.textContent).toBe(hydrated.textContent);
    expect(textFor(projected)).toBe(textFor(hydrated));
    expect(chatGptHtmlToMarkdown(projected.innerHTML)).toBe(expected);
    expect(before.innerHTML).toBe(original);
    expect(projected.querySelector("pre")?.getAttribute("data-start")).toBe("22");
  }
  const text = (html: string) => textFor(contentFor(createDocument(html).body));
  expect(text("<p>A<br>B</p>")).not.toBe(text("<p>AB</p>"));
  expect(text("<pre><code>one\n\ntwo</code></pre>"))
    .not.toBe(text("<pre><code>one\ntwo</code></pre>"));
  expect(text("<div>A</div><div>B</div>"))
    .toBe(text("<section><div>A</div><div>B</div></section>"));

  const files = createDocument('<p>Report: <span data-state="closed">'
    + '<button class="behavior-btn entity-underline" href="https://wrong.example/download" aria-label="Download">'
    + '<svg><text>File icon</text></svg>report.pdf<span hidden>Hidden</span></button></span> '
    + '<button class="entity-underline behavior-btn">report.pdf</button>'
    + '<button>Copy</button><button class="entity-underline">Retry</button>'
    + '<button class="behavior-btn entity-underline" hidden>hidden.pdf</button>'
    + '<span aria-hidden="true"><button class="behavior-btn entity-underline">also-hidden.pdf</button></span></p>').body;
  const originalFiles = files.innerHTML;
  const projectedFiles = contentFor(files);
  expect(chatGptHtmlToMarkdown(projectedFiles.innerHTML)).toBe("Report: report.pdf report.pdf");
  expect(textFor(projectedFiles)).toBe("Report: report.pdf report.pdf");
  expect(projectedFiles.querySelectorAll("button, a, svg").length).toBe(0);
  expect(files.innerHTML).toBe(originalFiles);
});

test("proven MCP progress vetoes completion, not only the health verdicts", () => {
  const tracker = new ChatGptCompletionTracker(500);
  const finishedLooking = {
    responsePresent: true,
    running: false,
    currentText: "partial answer so far",
    currentHtml: "<p>partial answer so far</p>",
    completionActionVisible: true,
  };

  // Between two tool calls the rendered message can look finished. Completing there returns a
  // truncated answer and retires the turn while its own tool calls are still in flight.
  expect(tracker.update({ ...finishedLooking, externalToolCallsInFlight: true }, 1_000)).toBeFalse();
  expect(tracker.update({ ...finishedLooking, externalToolCallsInFlight: true }, 5_000)).toBeFalse();

  // Once the model is genuinely idle the settle window starts fresh rather than completing at once.
  expect(tracker.update(finishedLooking, 5_100)).toBeFalse();
  expect(tracker.update(finishedLooking, 5_599)).toBeFalse();
  expect(tracker.update(finishedLooking, 5_600)).toBeTrue();
});

test("Full mode has no fixed post-tool final-answer deadline", () => {
  const progress = new ChatGptExternalTurnProgress();
  const tracker = new ChatGptCompletionTracker();
  const partialLookingFinal = {
    responsePresent: true,
    running: false,
    currentText: "partial answer",
    currentHtml: "<p>partial answer</p>",
    completionActionVisible: true,
  };

  progress.recordToolBatch(1, 1_000);
  const activeToolProgress = progress.snapshot();
  expect(chatGptExternalToolCallsAreInFlight(activeToolProgress)).toBeTrue();
  expect(tracker.observeToolBatch(
    activeToolProgress.lastToolBatchRevision,
    partialLookingFinal.currentText,
  )).toBeTrue();
  expect(tracker.update({
    ...partialLookingFinal,
    externalToolCallsInFlight: chatGptExternalToolCallsAreInFlight(activeToolProgress),
  }, 1_500)).toBeFalse();

  progress.recordToolResult(2_000);
  const betweenTools = progress.snapshot();
  // Recent progress remains a DOM-health grace, but it no longer imposes #272's 60-second
  // completion delay. The unchanged partial answer still cannot complete in the #274 gap.
  expect(chatGptExternalProgressSuppressesDomHealth(betweenTools, 2_001)).toBeTrue();
  expect(tracker.update({
    ...partialLookingFinal,
    externalToolCallsInFlight: false,
  }, 2_001)).toBeFalse();

  progress.recordToolBatch(1, 2_500);
  const secondToolInFlight = progress.snapshot();
  expect(tracker.observeToolBatch(
    secondToolInFlight.lastToolBatchRevision,
    partialLookingFinal.currentText,
  )).toBeTrue();
  expect(tracker.update({
    ...partialLookingFinal,
    externalToolCallsInFlight: true,
  }, 2_501)).toBeFalse();

  progress.recordToolResult(3_000);
  const completed = progress.snapshot();
  // Hiding the tool row cannot release a stale partial answer after a newer batch.
  expect(tracker.update({
    ...partialLookingFinal,
    externalToolCallsInFlight: false,
  }, 3_001)).toBeFalse();

  const finalAnswer = {
    ...partialLookingFinal,
    currentText: "complete final answer",
    currentHtml: "<p>complete final answer</p>",
  };
  expect(tracker.update({
    ...finalAnswer,
  }, 3_100)).toBeFalse();
  expect(tracker.update({
    ...finalAnswer,
  }, 3_100 + CHATGPT_COMPLETION_SETTLE_MS - 1)).toBeFalse();
  expect(tracker.update({
    ...finalAnswer,
  }, 3_100 + CHATGPT_COMPLETION_SETTLE_MS)).toBeTrue();
});

test("Full mode fails closed when ChatGPT exposes completion without a post-tool final answer", () => {
  const tracker = new ChatGptCompletionTracker(500, 1_000);
  const partialLookingFinal = {
    responsePresent: true,
    running: false,
    currentText: "partial answer",
    currentHtml: "<p>partial answer</p>",
    completionActionVisible: true,
  };

  expect(tracker.observeToolBatch(1, partialLookingFinal.currentText)).toBeTrue();
  expect(tracker.update(partialLookingFinal, 1_000)).toBeFalse();
  // Citation/markup hydration is not a new final answer and cannot release the boundary.
  expect(tracker.update({ ...partialLookingFinal, currentHtml: '<p data-hydrated="true">partial answer</p>' }, 1_999)).toBeFalse();
  expect(() => tracker.update(partialLookingFinal, 2_000))
    .toThrow("completed without producing a final answer after its last Codex tool call");
});

test("a future progress timestamp is not treated as liveness", () => {
  const base = {
    revision: 2,
    lastToolBatchRevision: 2,
    activeToolCalls: 1,
  };

  // "now - lastProgressAt < ceiling" is satisfied by any future timestamp, which would have kept a
  // stuck tool call suppressing DOM health forever.
  expect(chatGptExternalProgressSuppressesDomHealth(
    { ...base, lastProgressAt: 10_000 + CHATGPT_EXTERNAL_PROGRESS_STALL_CEILING_MS * 10 },
    10_000,
  )).toBeFalse();

  // Modest skew between the recording daemon and the observing helper is still accepted.
  expect(chatGptExternalProgressSuppressesDomHealth(
    { ...base, lastProgressAt: 10_000 + CHATGPT_EXTERNAL_PROGRESS_CLOCK_SKEW_MS - 1 },
    10_000,
  )).toBeTrue();
});

test("the bundled helper is adopted only for the packaged runtime layout", () => {
  const client = readFileSync("src/adapters/chatgpt-web/launcher-helper-client.ts", "utf8");

  // Any daemon launched some other way keeps the launcher-advertised helper rather than adopting
  // an unrelated sibling that merely shares a filename.
  expect(client).toContain('basename(entrypoint) !== "cli.js"');

  // Trace ids are derived deterministically and can repeat, so a run must not inherit revisions
  // recorded for an earlier turn that happened to share the id.
  const helper = readFileSync("src/adapters/chatgpt-web/browser-helper-main.ts", "utf8");
  expect(helper).toContain("const progress = message.turn.externalProgress");
  expect(helper).toContain("? new ChatGptMirroredTurnProgress(revision => {");

  // A consumer callback must not be retried as though the page could not be read.
  const worker = readFileSync("src/adapters/chatgpt-web/browser-worker.ts", "utf8");
  const heartbeat = worker.indexOf("turn.onHeartbeat?.();");
  const tryStart = worker.search(/ {7}try \{\r?\n {8}observedThisIteration = false;/);
  expect(heartbeat).toBeGreaterThan(0);
  expect(tryStart).toBeGreaterThan(0);
  expect(heartbeat).toBeLessThan(tryStart);
});

test("a staged Bigger Context part gets an acknowledgement window sized to its payload", () => {
  // A staged part is much larger than an ordinary prompt and ChatGPT reads it before answering.
  expect(CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS).toBeGreaterThan(CHATGPT_RESPONSE_DOM_GRACE_MS);

  // No MCP activity exists while an inert part is being ingested, so the response and send budgets
  // bound the same exchange.
  expect(CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS).toBe(browserStageTimeouts.send);
  expect(browserStageTimeouts.multipartStageAcknowledgement).toBe(CHATGPT_MULTIPART_RESPONSE_DOM_GRACE_MS);

});

test("the suspension clock charges only tick gaps that mean the process was frozen", () => {
  let now = 0;
  const clock = new ChatGptSuspensionClock(1_000, 5_000, () => now);
  clock.tick(now = 1_000);
  clock.tick(now = 2_000);
  clock.tick(now = 3_100);
  expect(clock.suspendedMs()).toBe(0);

  // Fifteen minutes without a tick is a sleep; the ordinary interval is refunded from the charge.
  now = 3_100 + 15 * 60_000;
  // The deadline reads before the delayed interval gets a chance to tick.
  expect(clock.suspendedMs()).toBe(15 * 60_000 - 1_000);
  clock.tick(now);
  expect(clock.suspendedMs()).toBe(15 * 60_000 - 1_000);
});

test("remaining stage budget refunds slept time and stands once the awake budget is spent", () => {
  expect(remainingStageBudgetMs(120_000, 900_000, 890_000)).toBe(110_000);
  expect(remainingStageBudgetMs(120_000, 120_000, 0)).toBe(0);
  expect(remainingStageBudgetMs(120_000, 900_000, 0)).toBe(0);
  expect(remainingStageBudgetMs(200, 210, 50)).toBe(250);
});

test("a stage that spans a system sleep is not charged for the slept time", async () => {
  // When the suspension exceeds the whole stage budget, the first timer firing must re-arm rather
  // than charge time during which both the browser and worker were frozen.
  const provider: CodexProviderConfig = {
    adapter: "chatgpt-web",
    baseUrl: `browser://suspension-stage-${Date.now()}`,
    chatgptWeb: { localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: true },
  };
  const worker = ChatGptBrowserWorker.forProvider(provider) as unknown as {
    runStage<T>(
      traceId: string,
      stage: string,
      timeoutMs: number,
      action: (signal: AbortSignal) => Promise<T>,
      clock?: { suspendedMs(): number },
    ): Promise<T>;
  };

  let suspended = 0;
  const clock = { suspendedMs: () => suspended };
  const outcome: string[] = [];
  const stage = worker.runStage(
    "suspension-test",
    "probe",
    200,
    () => new Promise<never>(() => {}),
    clock,
  ).catch(error => { outcome.push((error as Error).message); });

  // The sleep is discovered when the first timer fires: 300ms slept against a 200ms budget.
  suspended = 300;
  await Bun.sleep(320);
  expect(outcome).toEqual([]);

  // No further sleep: the re-armed timer now expires on genuinely awake time.
  await stage;
  expect(outcome).toEqual(["ChatGPT browser stage timed out: probe"]);
}, 10_000);
