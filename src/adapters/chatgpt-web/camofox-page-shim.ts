import { CamofoxClient, seedCamofoxSession } from "./camofox-client";

type RemoteFunction = ((...args: any[]) => any) | string;

interface EvaluateOptions {
  timeout?: number;
  signal?: AbortSignal;
}

interface LocatorOptions {
  timeout?: number;
  signal?: AbortSignal;
}

type Pattern = string | { regex: { source: string; flags: string } };

interface LocatorSpec {
  css?: string;
  xpath?: string;
  role?: string;
  name?: Pattern;
  exact?: boolean;
  text?: Pattern;
  testId?: string;
  hasText?: Pattern;
  has?: { specs: LocatorSpec[] };
  visible?: boolean;
}

interface ResolveResult {
  count: number;
  paths: string[];
  path: string | null;
}

interface NetworkEntry {
  seq: number;
  url: string;
  method: string;
  status: number;
  headers: Record<string, string>;
  body: string;
  done: boolean;
  error: string | null;
}

const ABORT = () => new DOMException("ChatGPT web turn aborted", "AbortError");

function encodePattern(pattern: string | RegExp): Pattern {
  return pattern instanceof RegExp ? { regex: { source: pattern.source, flags: pattern.flags } } : pattern;
}

function describeSpec(spec: LocatorSpec): string {
  if (spec.css) return `css=${spec.css}`;
  if (spec.xpath) return `xpath=${spec.xpath}`;
  if (spec.role) return `role=${spec.role}`;
  if (spec.text) return `text=${String(spec.text)}`;
  if (spec.testId) return `testid=${spec.testId}`;
  if (spec.hasText) return `hasText=${String(spec.hasText)}`;
  return "filter";
}

// Matcher and CSS-path helpers run in the page. A locator is a list of specs;
// each spec narrows the current root set (CSS/XPath queries or role/text/test-id
// searches, with filters applied in place).
const MATRIX = `(() => {
  function normalize(value) {
    return String(value ?? "").replace(/\\s+/g, " ").trim();
  }
  function toPattern(value) {
    return typeof value === "string" ? value : new RegExp(value.regex.source, value.regex.flags);
  }
  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.trim().split(/\\s+/)[0];
    const tag = el.tagName.toLowerCase();
    if (tag === "button") return "button";
    if (tag === "a") return el.hasAttribute("href") ? "link" : "generic";
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "submit" || type === "button" || type === "reset") return "button";
      if (type === "search") return "searchbox";
      if (type === "range") return "slider";
      return "textbox";
    }
    if (tag === "select") return el.hasAttribute("multiple") ? "listbox" : "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "img") return "img";
    if (tag === "nav") return "navigation";
    if (tag === "main") return "main";
    if (tag === "heading") return "heading";
    if (el.getAttribute("aria-expanded") !== null) return "button";
    return "generic";
  }
  function nameOf(el) {
    const label = el.getAttribute("aria-label");
    if (label) return label;
    const labelledby = el.getAttribute("aria-labelledby");
    if (labelledby) {
      return labelledby.split(/\\s+/).map(id => el.ownerDocument.getElementById(id)?.textContent ?? "").join(" ");
    }
    const tag = el.tagName.toLowerCase();
    if (tag === "img") return el.getAttribute("alt") ?? "";
    if (tag === "input" || tag === "textarea") {
      const type = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "text";
      if (type === "button" || type === "submit" || type === "reset") return el.value || "";
      const tied = el.id ? el.ownerDocument.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null;
      return (tied ?? el.closest("label"))?.textContent ?? "";
    }
    return el.innerText || el.textContent || "";
  }
  function isVisible(el) {
    if (!el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden";
  }
  function textMatches(el, pattern, exact) {
    const text = normalize(el.textContent);
    const value = toPattern(pattern);
    if (value instanceof RegExp) return value.test(text);
    const expected = normalize(value);
    return exact ? text === expected : text.includes(expected);
  }
  function nameMatches(el, pattern, exact) {
    const name = normalize(nameOf(el));
    const value = toPattern(pattern);
    if (value instanceof RegExp) return value.test(name);
    const expected = normalize(value);
    return exact ? name === expected : name.toLowerCase().includes(expected.toLowerCase());
  }
  function matches(el, spec) {
    if (spec.css) return el.matches(spec.css);
    if (spec.xpath) return true;
    if (spec.role) {
      if (roleOf(el) !== spec.role) return false;
      if (spec.name !== undefined && !nameMatches(el, spec.name, spec.exact === true)) return false;
      return true;
    }
    if (spec.text) {
      if (!textMatches(el, spec.text, spec.exact === true)) return false;
      // getByText targets the smallest element carrying the text.
      for (const descendant of el.querySelectorAll("*")) if (matches(descendant, spec)) return false;
      return true;
    }
    if (spec.testId) return el.getAttribute("data-testid") === spec.testId;
    if (spec.hasText) return textMatches(el, spec.hasText, false);
    if (spec.has) {
      return [...el.querySelectorAll("*")].some(descendant => queryChain(spec.has.specs, [descendant]).length > 0);
    }
    if (spec.visible !== undefined) return spec.visible ? isVisible(el) : !isVisible(el);
    return true;
  }
  function queryChain(specs, roots) {
    let current = roots;
    for (const spec of specs) {
      const next = [];
      for (const root of current) {
        const add = element => {
          if (!next.includes(element)) next.push(element);
        };
        if (spec.css) {
          const found = root === document || root === document.documentElement
            ? document.querySelectorAll(spec.css)
            : root.querySelectorAll(spec.css);
          for (const element of found) if (matches(element, spec)) add(element);
        } else if (spec.xpath) {
          const result = document.evaluate(spec.xpath, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          for (let i = 0; i < result.snapshotLength; i += 1) {
            const element = result.snapshotItem(i);
            if (element && matches(element, spec)) add(element);
          }
        } else if (spec.role || spec.text || spec.testId) {
          for (const element of root.querySelectorAll("*")) if (matches(element, spec)) add(element);
        } else {
          for (const element of current) if (matches(element, spec)) add(element);
        }
      }
      current = next;
    }
    return current;
  }
  function pathOf(el) {
    if (el.id && el.ownerDocument.querySelectorAll("#" + CSS.escape(el.id)).length === 1) {
      return "#" + CSS.escape(el.id);
    }
    const testId = el.getAttribute("data-testid");
    if (testId) {
      const selector = '[data-testid="' + testId.replace(/"/g, '\\"') + '"]';
      if (el.ownerDocument.querySelectorAll(selector).length === 1) return selector;
    }
    const attributeNames = ["aria-label", "name", "placeholder", "title", "alt"];
    for (const attribute of attributeNames) {
      const value = el.getAttribute(attribute);
      if (value === null || value === "") continue;
      const selector = "[" + attribute + "=" + JSON.stringify(value) + "]";
      if (el.ownerDocument.querySelectorAll(selector).length === 1) return selector;
    }
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== el.ownerDocument.documentElement) {
      let part = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const sameTag = [...parent.children].filter(child => child.tagName === node.tagName);
        if (sameTag.length > 1) part += ":nth-of-type(" + (sameTag.indexOf(node) + 1) + ")";
      }
      parts.unshift(part);
      node = parent;
    }
    return "body > " + parts.join(" > ");
  }
  function isEnabled(el) {
    return el.disabled !== true && el.getAttribute("aria-disabled") !== "true";
  }
  function isEditable(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea") {
      return !el.disabled && el.readOnly !== true && el.type !== "hidden";
    }
    return el.isContentEditable === true && !el.readOnly;
  }
  return { normalize, roleOf, nameOf, isVisible, textMatches, nameMatches, matches, queryChain, pathOf, isEnabled, isEditable };
})()`;

const resolveExpression = (specs: LocatorSpec[]) => `(() => {
  const m = ${MATRIX};
  const roots = m.queryChain(${JSON.stringify(specs)}, [document]);
  return { count: roots.length, paths: roots.slice(0, 500).map(element => m.pathOf(element)), path: roots[0] ? m.pathOf(roots[0]) : null };
})()`;

const pathAtExpression = (specs: LocatorSpec[], index: number) => `(() => {
  const m = ${MATRIX};
  const roots = m.queryChain(${JSON.stringify(specs)}, [document]);
  return roots[${index}] ? m.pathOf(roots[${index}]) : null;
})()`;

const countExpression = (specs: LocatorSpec[]) => `(() => {
  const m = ${MATRIX};
  return m.queryChain(${JSON.stringify(specs)}, [document]).length;
})()`;

const elementExpression = (specs: LocatorSpec[], index: number, attribute?: string, withText = false) => `(() => {
  const m = ${MATRIX};
  const roots = m.queryChain(${JSON.stringify(specs)}, [document]);
  const element = roots[${index}];
  if (!element) return { count: roots.length, found: false };
  return {
    count: roots.length,
    found: true,
    visible: m.isVisible(element),
    enabled: m.isEnabled(element),
    editable: m.isEditable(element),
    text: ${withText ? "element.innerText ?? element.textContent ?? ''" : "null"},
    attribute: ${attribute === undefined ? "null" : `element.getAttribute(${JSON.stringify(attribute)})`},
  };
})()`;

const waitForExpression = (specs: LocatorSpec[], state: string, timeout: number) => `(() => new Promise((resolve, reject) => {
  const m = ${MATRIX};
  const specs = ${JSON.stringify(specs)};
  const started = Date.now();
  const tick = () => {
    const roots = m.queryChain(specs, [document]);
    let ready;
    if (state === "attached") ready = roots.length > 0;
    else if (state === "visible") ready = roots.some(element => m.isVisible(element));
    else ready = roots.length === 0 || roots.every(element => !m.isVisible(element));
    if (ready) resolve(true);
    else if (Date.now() - started >= timeout) reject(new Error("locator.waitFor timed out"));
    else setTimeout(tick, 100);
  };
  tick();
}))()`;

function withTimeout(options: EvaluateOptions, fallback: number): number {
  const timeout = options.timeout ?? fallback;
  return Math.max(1_000, Math.min(900_000, Math.round(timeout)));
}

function abortIfSignaled(signal?: AbortSignal): void {
  if (signal?.aborted) throw ABORT();
}

function argumentExpression(arg: unknown): string {
  return arg === undefined ? "" : JSON.stringify(arg);
}

function isUsableUrl(value: unknown): value is string {
  if (typeof value !== "string" || value === "about:blank") return false;
  try { new URL(value); return true; } catch { return false; }
}

function handleStorageExpression(setup: string): string {
  return `(async () => {
    window.__camofoxHandles ??= new Map();
    window.__camofoxHandleSeq ??= 0;
    const __value = await (${setup});
    const id = 'h' + (++window.__camofoxHandleSeq);
    window.__camofoxHandles.set(id, { value: __value });
    return id;
  })()`;
}

export class CamofoxJSHandle<T = unknown> {
  private constructor(
    private readonly page: CamofoxPage,
    private readonly id: string,
  ) {}

  static async create(page: CamofoxPage, setup: string): Promise<CamofoxJSHandle> {
    const id = await page.evaluate<string>(handleStorageExpression(setup));
    return new CamofoxJSHandle(page, id);
  }

  async evaluate<R>(fn: RemoteFunction, arg?: unknown): Promise<R> {
    const expression = `(() => {
      const handle = window.__camofoxHandles.get(${JSON.stringify(this.id)});
      if (!handle) throw new Error("Camoufox element handle has expired");
      return (${fn.toString()})(handle.value${arg === undefined ? "" : ", " + JSON.stringify(arg)});
    })()`;
    return this.page.evaluate(expression, undefined) as Promise<R>;
  }

  async jsonValue(): Promise<T> {
    return this.page.evaluate<T>(`window.__camofoxHandles.get(${JSON.stringify(this.id)})?.value`);
  }

  async dispose(): Promise<void> {
    await this.page.evaluate<void>(`window.__camofoxHandles?.delete(${JSON.stringify(this.id)});`);
  }
}

export class CamofoxLocator {
  constructor(
    private readonly page: CamofoxPage,
    private readonly chain: LocatorSpec[],
    private readonly pick?: number,
  ) {}

  locator(selector: string): CamofoxLocator {
    return new CamofoxLocator(this.page, [...this.chain, parseSelector(selector)], this.pick);
  }

  getByRole(role: string, options: { name?: string | RegExp; exact?: boolean } = {}): CamofoxLocator {
    return new CamofoxLocator(this.page, [
      ...this.chain,
      { role, name: options.name === undefined ? undefined : encodePattern(options.name), exact: options.exact },
    ], this.pick);
  }

  getByText(text: string | RegExp, options: { exact?: boolean } = {}): CamofoxLocator {
    return new CamofoxLocator(this.page, [...this.chain, { text: encodePattern(text), exact: options.exact }], this.pick);
  }

  getByTestId(testId: string): CamofoxLocator {
    return new CamofoxLocator(this.page, [...this.chain, { testId }], this.pick);
  }

  filter(options: { visible?: boolean; hasText?: string | RegExp; has?: CamofoxLocator }): CamofoxLocator {
    const spec: LocatorSpec = {};
    if (options.visible !== undefined) spec.visible = options.visible;
    if (options.hasText !== undefined) spec.hasText = encodePattern(options.hasText);
    if (options.has) spec.has = { specs: options.has.chain };
    return new CamofoxLocator(this.page, [...this.chain, spec], this.pick);
  }

  first(): CamofoxLocator {
    return new CamofoxLocator(this.page, this.chain, 0);
  }

  last(): CamofoxLocator {
    return new CamofoxLocator(this.page, this.chain, -1);
  }

  nth(index: number): CamofoxLocator {
    return new CamofoxLocator(this.page, this.chain, index);
  }

  async count(): Promise<number> {
    const result = await this.resolve({ strict: false });
    if (this.pick === undefined) return result.count;
    return result.count > 0 ? 1 : 0;
  }

  async isVisible(): Promise<boolean> {
    const result = await this.evaluateState();
    return result.found && result.visible;
  }

  async isEnabled(): Promise<boolean> {
    const result = await this.evaluateState();
    return result.found && result.enabled;
  }

  async isEditable(): Promise<boolean> {
    const result = await this.evaluateState();
    return result.found && result.editable;
  }

  async innerText(): Promise<string> {
    const result = await this.evaluateState();
    if (!result.found) throw new Error("Locator does not match any elements");
    return result.text ?? "";
  }

  async allInnerTexts(): Promise<string[]> {
    return this.page.evaluate<string[]>(`(() => {
      const m = ${MATRIX};
      return m.queryChain(${JSON.stringify(this.chain)}, [document]).slice(0, 500).map(element => element.innerText ?? element.textContent ?? "");
    })()`);
  }

  async getAttribute(name: string): Promise<string | null> {
    const result = await this.evaluateState(undefined, name);
    return result.found ? result.attribute : null;
  }

  async hasAttribute(name: string): Promise<boolean> {
    return (await this.getAttribute(name)) !== null;
  }

  async waitFor(options: { state?: "visible" | "hidden" | "attached"; timeout?: number; signal?: AbortSignal } = {}): Promise<void> {
    const state = options.state ?? "visible";
    const timeout = options.timeout ?? 30_000;
    abortIfSignaled(options.signal);
    await this.page.evaluate(waitForExpression(this.chain, state, timeout), undefined, {
      timeout: timeout + 5_000,
      signal: options.signal,
    });
    abortIfSignaled(options.signal);
  }

  async click(options: LocatorOptions = {}): Promise<void> {
    await this.withResolvedPath(options, async path => {
      await this.page.client.click(this.tabId, this.userId, path);
    });
  }

  async fill(text: string, options: LocatorOptions = {}): Promise<void> {
    await this.withResolvedPath(options, async path => {
      await this.page.client.type(this.tabId, this.userId, path, text, "fill");
    });
  }

  async pressSequentially(text: string, options: LocatorOptions = {}): Promise<void> {
    await this.withResolvedPath(options, async path => {
      await this.page.client.type(this.tabId, this.userId, path, text, "keyboard");
    });
  }

  async press(key: string, options: LocatorOptions = {}): Promise<void> {
    await this.withResolvedPath(options, async path => {
      await this.focusPath(path, options);
      await this.page.client.press(this.tabId, this.userId, key);
    });
  }

  async clear(options: LocatorOptions = {}): Promise<void> {
    await this.withResolvedPath(options, async path => {
      await this.page.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(path)});
        if (!el) throw new Error("Element no longer matches the locator");
        if ("value" in el) {
          el.value = "";
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (el.isContentEditable) {
          el.focus();
          document.execCommand("selectAll", false);
          document.execCommand("delete");
        }
        return true;
      })()`);
    });
  }

  async focus(options: LocatorOptions = {}): Promise<void> {
    await this.withResolvedPath(options, async path => {
      await this.focusPath(path, options);
    });
  }

  async setInputFiles(files: Array<{ name: string; mimeType: string; buffer: Uint8Array | Buffer }>): Promise<void> {
    const path = await this.resolvePath({ strict: true });
    const encoded = files.map(file => ({
      name: file.name,
      mimeType: file.mimeType,
      base64: Buffer.from(file.buffer).toString("base64"),
    }));
    await this.page.evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(path)});
      if (!input) throw new Error("File input no longer matches the locator");
      const transfer = new DataTransfer();
      for (const file of ${JSON.stringify(encoded)}) {
        const bytes = Uint8Array.from(atob(file.base64), char => char.charCodeAt(0));
        transfer.items.add(new File([bytes], file.name, { type: file.mimeType }));
      }
      input.files = transfer.files;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return input.files.length;
    })()`);
  }

  async evaluate<R>(fn: RemoteFunction, arg?: unknown, options: EvaluateOptions = {}): Promise<R> {
    abortIfSignaled(options.signal);
    const path = await this.resolvePath({ strict: true, timeout: options.timeout, signal: options.signal });
    const expression = `(() => {
      const el = document.querySelector(${JSON.stringify(path)});
      if (!el) throw new Error("Element no longer matches the locator");
      return (${fn.toString()})(el${arg === undefined ? "" : ", " + JSON.stringify(arg)});
    })()`;
    try {
      return this.page.evaluate(expression, undefined, options) as Promise<R>;
    } catch (error) {
      console.error("[shim locator.evaluate failed]", {
        chain: this.chain.map(describeSpec),
        path,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async evaluateAll<R>(fn: RemoteFunction, arg?: unknown, options: EvaluateOptions = {}): Promise<R[]> {
    abortIfSignaled(options.signal);
    const result = await this.resolve({ strict: false });
    const expression = `(() => {
      const elements = ${JSON.stringify(result.paths)}.map(path => document.querySelector(path));
      return (${fn.toString()})(elements${arg === undefined ? "" : ", " + JSON.stringify(arg)});
    })()`;
    return this.page.evaluate(expression, undefined, options) as Promise<R[]>;
  }

  async evaluateHandle(fn: RemoteFunction, arg?: unknown): Promise<CamofoxJSHandle> {
    try {
      const path = await this.resolvePath({ strict: true });
      return CamofoxJSHandle.create(this.page, `(${fn.toString()})(document.querySelector(${JSON.stringify(path)})${arg === undefined ? "" : ", " + JSON.stringify(arg)})`);
    } catch (error) {
      console.error("[shim locator.evaluateHandle failed]", {
        chain: this.chain.map(describeSpec),
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private async focusPath(path: string, options: LocatorOptions): Promise<void> {
      try {
        await this.page.client.evaluate(
          this.tabId,
          this.userId,
          `(() => { const el = document.querySelector(${JSON.stringify(path)}); if (!el) throw new Error("Element no longer matches the locator"); el.focus(); return true; })()`,
          withTimeout(options, 120_000),
        );
      } catch (error) {
        console.error("[shim focusPath failed]", {
          path,
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        });
        throw error;
      }
    }

  private async withResolvedPath(options: LocatorOptions, action: (path: string) => Promise<void>): Promise<void> {
    const timeout = options.timeout ?? 30_000;
    abortIfSignaled(options.signal);
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      abortIfSignaled(options.signal);
      const path = await this.resolvePath({ strict: true, timeout, signal: options.signal });
      try {
        await action(path);
        return;
      } catch (error) {
        lastError = error;
        if (attempt === 2) break;
        if (!(await this.canRetryAfterActionFailure(error))) break;
      }
    }
    throw lastError;
  }

  private async canRetryAfterActionFailure(error: unknown): Promise<boolean> {
    const message = error instanceof Error ? error.message : String(error);
    if (!/not (visible|attached|stable|enabled|receiving events)|no longer matches|strict mode|does not resolve|not actionable/i.test(message)) {
      return false;
    }
    try {
      const count = await this.count();
      return count === 0 || count > 1;
    } catch {
      return true;
    }
  }

  private async evaluateState(attribute?: string, name?: string) {
    const count = await this.count();
    const index = this.index(count);
    if (index >= count) {
      return { found: false, visible: false, enabled: false, editable: false, text: null, attribute: null };
    }
    return this.page.evaluate<{ found: boolean; visible: boolean; enabled: boolean; editable: boolean; text: string | null; attribute: string | null }>(
      elementExpression(this.chain, index, name, attribute === undefined && name === undefined),
    );
  }

  private async resolve(options: { strict?: boolean } = {}): Promise<ResolveResult> {
    const result = await this.page.evaluate<ResolveResult>(resolveExpression(this.chain));
    if (options.strict) {
      if (result.count === 0) throw new Error("Locator does not match any elements");
      if (this.pick === undefined && result.count !== 1) {
        throw new Error(`Locator resolved to ${result.count} elements; expected exactly 1`);
      }
    }
    return result;
  }

  private async resolvePath(options: { strict?: boolean; timeout?: number; signal?: AbortSignal } = {}): Promise<string> {
    const result = await this.resolve(options);
    const index = this.index(result.count);
    if (index < result.paths.length) return result.paths[index] ?? result.path ?? "";
    const path = await this.page.client.evaluate<string | null>(
      this.tabId,
      this.userId,
      pathAtExpression(this.chain, index),
    );
    if (!path) throw new Error("Locator does not match any elements");
    return path;
  }

  private index(count: number): number {
    if (this.pick === undefined) return 0;
    return this.pick < 0 ? count + this.pick : this.pick;
  }

  get tabId(): string {
    return this.page.tabId;
  }

  get userId(): string {
    return this.page.userId;
  }
}

export function parseSelector(selector: string): LocatorSpec {
  if (selector.startsWith("xpath=")) return { xpath: selector.slice("xpath=".length) };
  if (selector.startsWith("css=")) return { css: selector.slice("css=".length) };
  if (selector.startsWith("text=")) return { text: selector.slice("text=".length) };
  return { css: selector };
}

export class CamofoxPage {
  private readonly frame = {
    page: () => this,
    parentFrame: () => null,
    childFrames: () => [],
    parentFrameId: "",
    id: "main",
  };
  private networkListeners = new Map<string, Set<(event: unknown) => void>>();
  private networkTimer?: ReturnType<typeof setInterval>;
  private lastNetworkSeq = 0;
  private readonly networkStates = new Map<number, { requestSent: boolean; responseSent: boolean; finishedSent: boolean }>();
  private closed = false;
  private currentUrl = "about:blank";

  constructor(
    readonly tabId: string,
    readonly userId: string,
    readonly client: CamofoxClient,
    private readonly options: { headed: boolean },
  ) {}

  url(): string {
    if (this.closed) return "about:blank";
    return this.currentUrl;
  }

  mainFrame(): unknown {
    return this.frame;
  }

  locator(selector: string): CamofoxLocator {
    return new CamofoxLocator(this, [parseSelector(selector)]);
  }

  getByRole(role: string, options: { name?: string | RegExp; exact?: boolean } = {}): CamofoxLocator {
    return this.locator("html").getByRole(role, options);
  }

  getByText(text: string | RegExp, options: { exact?: boolean } = {}): CamofoxLocator {
    return this.locator("html").getByText(text, options);
  }

  getByTestId(testId: string): CamofoxLocator {
    return this.locator("html").getByTestId(testId);
  }

  get keyboard(): { press: (key: string) => Promise<void>; type: (text: string) => Promise<void> } {
    return {
      press: async (key: string) => {
        await this.client.press(this.tabId, this.userId, key);
      },
      type: async (text: string) => {
        await this.client.evaluate<void>(this.tabId, this.userId, `(() => {
          const el = document.activeElement;
          if (!el) return false;
          if (el.isContentEditable) { el.focus(); document.execCommand("insertText", false, ${JSON.stringify(text)}); }
          else { el.value = (el.value ?? "") + ${JSON.stringify(text)}; el.dispatchEvent(new InputEvent("input", { bubbles: true, data: ${JSON.stringify(text)} })); }
          return true;
        })()`);
      },
    };
  }

  async goto(_url: string, _options?: { waitUntil?: string; timeout?: number }): Promise<null> {
    const result = await this.client.navigate(this.tabId, this.userId, _url);
    this.currentUrl = isUsableUrl(result.url) ? result.url : _url;
    return null;
  }

  async reload(_options?: { waitUntil?: string; timeout?: number }): Promise<null> {
    const result = await this.client.refresh(this.tabId, this.userId);
    this.currentUrl = isUsableUrl(result.url) ? result.url : this.currentUrl;
    return null;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopNetworkObserver();
    try {
      await this.client.closeTab(this.tabId);
    } catch {
      // Already closed by the server.
    }
  }

  async isClosed(): Promise<boolean> {
    return this.closed;
  }

  async screenshot(_options?: { fullPage?: boolean; animations?: string; caret?: string; timeout?: number; type?: string }): Promise<Buffer> {
    return this.client.screenshot(this.tabId, this.userId);
  }

  async evaluate<R>(fn: RemoteFunction, arg?: unknown, options: EvaluateOptions = {}): Promise<R> {
    abortIfSignaled(options.signal);
    const expression = typeof fn === "function"
      ? `(() => (${fn.toString()})(${argumentExpression(arg)}))()`
      : fn;
    try {
      return this.client.evaluate<R>(this.tabId, this.userId, expression, withTimeout(options, 120_000));
    } catch (error) {
      console.error("[shim page.evaluate failed]", {
        arg: typeof arg === "string" ? arg.slice(0, 200) : undefined,
        expression: expression.slice(0, 500),
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async evaluateHandle(fn: RemoteFunction, arg?: unknown): Promise<CamofoxJSHandle> {
    try {
      return CamofoxJSHandle.create(this, handleStorageExpression(
        typeof fn === "function" ? `(${fn.toString()})(${argumentExpression(arg)})` : fn,
      ));
    } catch (error) {
      console.error("[shim page.evaluateHandle failed]", {
        arg: typeof arg === "string" ? arg.slice(0, 200) : undefined,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async waitForFunction<R>(fn: RemoteFunction, arg?: unknown, options: { polling?: number | "raf"; timeout?: number } = {}): Promise<R> {
    const timeout = options.timeout ?? 30_000;
    const polling = typeof options.polling === "number" ? options.polling : 100;
    const expression = `(() => new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = async () => {
        if (Date.now() - started > ${timeout}) {
          reject(new Error("page.waitForFunction timed out"));
          return;
        }
        try {
          const value = await (${fn.toString()})(${argumentExpression(arg)});
          if (value) resolve(value);
          else setTimeout(tick, ${polling});
        } catch (error) {
          reject(error);
        }
      };
      tick();
    }))()`;
    return this.evaluate(expression, undefined, { timeout: timeout + 5_000 }) as Promise<R>;
  }

  on(event: string, handler: (event: unknown) => void): void {
    let handlers = this.networkListeners.get(event);
    if (!handlers) {
      handlers = new Set();
      this.networkListeners.set(event, handlers);
    }
    handlers.add(handler);
    this.startNetworkObserver();
  }

  off(event: string, handler: (event: unknown) => void): void {
    this.networkListeners.get(event)?.delete(handler);
    if (this.networkListeners.size === 0) this.stopNetworkObserver();
  }

  private startNetworkObserver(): void {
    if (this.networkTimer || this.networkListeners.size === 0) return;
    this.lastNetworkSeq = 0;
    this.networkStates.clear();
    this.networkTimer = setInterval(() => void this.pollNetwork(), 400);
  }

  private stopNetworkObserver(): void {
    if (this.networkTimer) clearInterval(this.networkTimer);
    this.networkTimer = undefined;
    this.networkListeners.clear();
    this.networkStates.clear();
  }

  private async pollNetwork(): Promise<void> {
    if (this.networkListeners.size === 0) return;
    let snapshot: { seq: number; entries: NetworkEntry[] };
    try {
      snapshot = await this.client.evaluate<{ seq: number; entries: NetworkEntry[] }>(
        this.tabId,
        this.userId,
        `(() => ({ seq: window.__camofoxNet?.seq ?? 0, entries: window.__camofoxNet?.entries ?? [] }))()`,
        10_000,
      );
    } catch {
      return;
    }
    if (snapshot.seq < this.lastNetworkSeq) {
      this.lastNetworkSeq = 0;
      this.networkStates.clear();
    }
    for (const entry of snapshot.entries) {
      const state = this.networkStates.get(entry.seq);
      if (state?.finishedSent && entry.seq <= this.lastNetworkSeq) continue;
      if (entry.seq > this.lastNetworkSeq) this.lastNetworkSeq = entry.seq;
      this.dispatchNetworkEntry(entry);
    }
  }

  private dispatchNetworkEntry(entry: NetworkEntry): void {
    const state = this.networkStates.get(entry.seq) ?? { requestSent: false, responseSent: false, finishedSent: false };
    this.networkStates.set(entry.seq, state);
    const frame = this.frame;
    const request = {
      method: () => entry.method,
      url: () => entry.url,
      frame: () => frame,
      resourceType: () => "fetch",
    };
    if (!state.requestSent) {
      state.requestSent = true;
      this.emit("request", request);
    }
    const contentType = entry.headers["content-type"] ?? "";
    const streaming = entry.status === 200 && contentType.includes("text/event-stream");
    let response: ReturnType<typeof responseFor> | undefined;
    if (entry.status !== 0 && !state.responseSent && (streaming || entry.done)) {
      state.responseSent = true;
      response = responseFor(entry, request, frame);
      this.emit("response", response);
    }
    if (entry.done && !state.finishedSent) {
      state.finishedSent = true;
      this.emit("requestfinished", response ?? responseFor(entry, request, frame));
    }
    if (entry.error && !state.finishedSent) {
      state.finishedSent = true;
      this.emit("requestfailed", request);
    }
  }

  private emit(event: string, eventData: unknown): void {
    for (const handler of this.networkListeners.get(event) ?? []) {
      try {
        handler(eventData);
      } catch {
        // Listener failures must not stop observation of later events.
      }
    }
  }
}

function responseFor(entry: NetworkEntry, request: unknown, frame: unknown): unknown {
  return {
    status: () => entry.status,
    headers: () => entry.headers,
    request: () => request,
    url: () => entry.url,
    frame: () => frame,
    text: async () => entry.body,
    json: async () => JSON.parse(entry.body),
    buffer: async () => Buffer.from(entry.body),
  };
}

const NETWORK_INIT_SCRIPT = `(() => {
  if (window.__camofoxNet) return;
  const TARGET = __CAMOFOX_TARGET__;
  const entries = [];
  let seq = 0;
  const publish = entry => {
    seq += 1;
    entry.seq = seq;
    entries.push(entry);
    if (entries.length > 300) entries.shift();
  };
  const isTarget = url => url === TARGET;
  const headersFrom = source => {
    const headers = {};
    source.forEach((value, key) => { headers[key.toLowerCase()] = value; });
    return headers;
  };
  const originalFetch = window.fetch;
  if (originalFetch) {
    window.fetch = function (input, init) {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      const method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
      const promise = originalFetch.apply(this, arguments);
      if (!isTarget(url) || method !== "POST") return promise;
      const entry = { seq: 0, url, method, status: 0, headers: {}, body: "", done: false, error: null };
      publish(entry);
      promise.then(response => {
        entry.status = response.status;
        entry.headers = headersFrom(response.headers);
        const contentType = entry.headers["content-type"] || "";
        if ((response.status === 200 && contentType.includes("text/event-stream")) || response.status === 413) {
          const reader = response.clone().body?.getReader();
          if (!reader) { entry.done = true; return; }
          const decoder = new TextDecoder();
          const read = () => reader.read().then(({ done, value }) => {
            if (done) { entry.done = true; return; }
            entry.body += decoder.decode(value, { stream: true });
            read();
          }).catch(error => { entry.error = String(error); entry.done = true; });
          read();
        } else {
          entry.done = true;
        }
      }).catch(error => { entry.error = String(error); entry.done = true; });
      return promise;
    };
  }
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__camofoxMethod = method;
    this.__camofoxUrl = url;
    return originalOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const method = (this.__camofoxMethod || "GET").toUpperCase();
    if (isTarget(this.__camofoxUrl) && method === "POST") {
      const entry = { seq: 0, url: this.__camofoxUrl, method, status: 0, headers: {}, body: "", done: false, error: null };
      publish(entry);
      this.addEventListener("loadend", () => {
        entry.status = this.status;
        const headers = {};
        this.getAllResponseHeaders().split(/\\r?\\n/).forEach(line => {
          const index = line.indexOf(":");
          if (index > 0) headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
        });
        entry.headers = headers;
        entry.body = this.responseType === "" || this.responseType === "text" ? this.responseText : "";
        entry.done = true;
      });
      this.addEventListener("error", () => { entry.error = "xhr_error"; entry.done = true; });
    }
    return originalSend.apply(this, arguments);
  };
  window.__camofoxNet = {
    entries,
    get seq() { return seq; },
    clear() { entries.length = 0; seq = 0; },
  };
})()`;


export const DEFAULT_NETWORK_TARGET = "https://chatgpt.com/backend-api/f/conversation";

export function networkInitScript(target: string): string {
  return NETWORK_INIT_SCRIPT.replace("__CAMOFOX_TARGET__", JSON.stringify(target));
}

export class CamofoxContext {
  private readonly initScripts: string[];
  private readonly pages = new Set<CamofoxPage>();
  private closed = false;

  constructor(
    private readonly client: CamofoxClient,
    readonly userId: string,
    readonly sessionKey: string,
    private readonly options: { headed: boolean },
    private readonly networkTarget: string = DEFAULT_NETWORK_TARGET,
  ) {
    this.initScripts = [networkInitScript(networkTarget)];
  }

  async addInitScript(script: string | { content?: string }): Promise<void> {
    const content = typeof script === "string" ? script : script.content ?? "";
    if (!content.trim()) return;
    this.initScripts.push(content);
    for (const page of this.pages) {
      await this.client.addInitScript(page.tabId, this.userId, content).catch(() => {});
    }
  }

  async newPage(): Promise<CamofoxPage> {
    if (this.closed) throw new Error("Camoufox context has been closed");
    const result = await this.client.createTab(this.userId, this.sessionKey);
    const page = new CamofoxPage(result.tabId, this.userId, this.client, this.options);
    for (const script of this.initScripts) {
      await this.client.addInitScript(page.tabId, this.userId, script);
    }
    this.pages.add(page);
    return page;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const page of this.pages) await page.close().catch(() => {});
    this.pages.clear();
    const tabs = await this.client.listTabs(this.userId).catch(() => []);
    await Promise.all(tabs
      .filter(tab => tab.listItemId === this.sessionKey)
      .map(tab => this.client.closeTab(tab.tabId).catch(() => {})));
  }
}

export class CamofoxBrowser {
  private context?: CamofoxContext;

  constructor(
    private readonly client: CamofoxClient,
    readonly userId: string,
    readonly sessionKey: string,
    private readonly options: { headed: boolean },
  ) {}

  async newContext(_options?: { storageState?: unknown }): Promise<CamofoxContext> {
    this.context ??= new CamofoxContext(this.client, this.userId, this.sessionKey, this.options);
    return this.context;
  }

  async close(): Promise<void> {
    await this.context?.close();
  }
}

export async function openCamofoxBrowser(config: {
  camofoxUrl: string;
  camofoxApiKey?: string;
  camofoxUserId: string;
  camofoxSessionKey: string;
  camofoxSeedStorageState: boolean;
  storageStatePath: string;
  headed: boolean;
}): Promise<{ browser: CamofoxBrowser; context: CamofoxContext }> {
  const client = new CamofoxClient(config.camofoxUrl, config.camofoxApiKey);
  await seedCamofoxSession(client, config.camofoxUserId, config.storageStatePath, config.camofoxSeedStorageState);
  const browser = new CamofoxBrowser(client, config.camofoxUserId, config.camofoxSessionKey, { headed: config.headed });
  const context = await browser.newContext();
  return { browser, context: context as unknown as CamofoxContext };
}