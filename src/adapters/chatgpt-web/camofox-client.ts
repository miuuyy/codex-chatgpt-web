import { existsSync, readFileSync } from "node:fs";

export class CamofoxApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "CamofoxApiError";
  }
}

export interface CamofoxCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface CamofoxLocalStorageOrigin {
  origin: string;
  localStorage: Array<{ name: string; value: string }>;
}

export interface CamofoxStorageState {
  cookies: CamofoxCookie[];
  origins: CamofoxLocalStorageOrigin[];
}

interface TabResult {
  tabId: string;
  url?: string;
  httpStatus?: number | null;
  navigationOk?: boolean;
}

/**
 * Minimal client for the camofox-browser REST API. It deliberately exposes only
 * the primitives the Playwright-compatible shim needs; the browser server owns
 * the browser process, profile and lifecycle.
 */
export class CamofoxClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;

  constructor(baseUrl: string, apiKey?: string) {
    const trimmed = baseUrl.trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(trimmed)) throw new Error(`Camoufox URL must be http(s): ${baseUrl}`);
    this.baseUrl = trimmed;
    this.apiKey = apiKey?.trim() || undefined;
  }

  private async request<T>(method: string, path: string, body?: unknown, timeoutMs = 120_000): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if ((error as Error)?.name === "AbortError") {
        throw new CamofoxApiError(`Timed talking to camofox-browser at ${this.baseUrl}${path}`, undefined, "request_timeout", true);
      }
      throw new CamofoxApiError(`Cannot reach camofox-browser at ${this.baseUrl}: ${(error as Error).message}`, undefined, "unreachable", true);
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    if (!response.ok) {
      let detail = text;
      try {
        const parsed = JSON.parse(text) as { error?: string; code?: string };
        detail = parsed.error ?? text;
      } catch { /* keep raw body */ }
      throw new CamofoxApiError(
        `camofox-browser ${method} ${path} failed with ${response.status}: ${detail.slice(0, 500)}`,
        response.status,
        undefined,
        response.status >= 500 || response.status === 429,
      );
    }
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CamofoxApiError(`camofox-browser ${method} ${path} returned invalid JSON`, response.status);
    }
  }

  async health(): Promise<boolean> {
    return this.request<{ ok?: boolean }>("GET", "/health").then(info => info?.ok !== false).catch(() => false);
  }

  /** Create (or reuse) a tab in the user's session and return its id. */
  async createTab(userId: string, sessionKey: string, url?: string): Promise<TabResult> {
    return this.request<TabResult>("POST", "/tabs", { userId, sessionKey, ...(url ? { url } : {}) });
  }

  async closeTab(tabId: string): Promise<void> {
    await this.request<unknown>("DELETE", `/tabs/${encodeURIComponent(tabId)}`);
  }

  async navigate(tabId: string, userId: string, url: string): Promise<TabResult> {
    return this.request<TabResult>("POST", `/tabs/${encodeURIComponent(tabId)}/navigate`, { userId, url });
  }

  async click(tabId: string, userId: string, selector: string): Promise<unknown> {
    return this.request<unknown>("POST", `/tabs/${encodeURIComponent(tabId)}/click`, { userId, selector });
  }

  async type(tabId: string, userId: string, selector: string, text: string, mode: "fill" | "keyboard"): Promise<unknown> {
    return this.request<unknown>("POST", `/tabs/${encodeURIComponent(tabId)}/type`, { userId, selector, text, mode });
  }

  async press(tabId: string, userId: string, key: string): Promise<unknown> {
    return this.request<unknown>("POST", `/tabs/${encodeURIComponent(tabId)}/press`, { userId, key });
  }

  async evaluate<T>(tabId: string, userId: string, expression: string, timeoutMs = 120_000): Promise<T> {
    const result = await this.request<{ ok: boolean; result?: T }>(
      "POST",
      `/tabs/${encodeURIComponent(tabId)}/evaluate`,
      { userId, expression, timeoutMs },
    );
    if (!result?.ok) throw new CamofoxApiError("camofox-browser evaluate returned ok:false", undefined, "evaluate_failed");
    return result.result as T;
  }

  async screenshot(tabId: string, userId: string): Promise<Buffer> {
    const response = await fetch(`${this.baseUrl}/tabs/${encodeURIComponent(tabId)}/screenshot?userId=${encodeURIComponent(userId)}`, {
      headers: this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {},
    });
    if (!response.ok) throw new CamofoxApiError(`camofox-browser screenshot failed with ${response.status}`, response.status);
    return Buffer.from(await response.arrayBuffer());
  }

  async refresh(tabId: string, userId: string): Promise<{ url: string }> {
    return this.request<{ ok: boolean; url: string }>("POST", `/tabs/${encodeURIComponent(tabId)}/refresh`, { userId });
  }

  async tabStats(tabId: string, userId: string): Promise<{ url: string }> {
    return this.request<{ url: string }>("GET", `/tabs/${encodeURIComponent(tabId)}/stats?userId=${encodeURIComponent(userId)}`);
  }

  async addInitScript(tabId: string, userId: string, script: string): Promise<void> {
    await this.request<unknown>("POST", `/tabs/${encodeURIComponent(tabId)}/init-script`, { userId, script });
  }

  async exportStorageState(userId: string): Promise<CamofoxStorageState> {
    return this.request<CamofoxStorageState>("GET", `/sessions/${encodeURIComponent(userId)}/storage_state`);
  }

  async importCookies(userId: string, cookies: CamofoxCookie[]): Promise<void> {
    await this.request<unknown>("POST", `/sessions/${encodeURIComponent(userId)}/cookies`, { cookies });
  }

  async importLocalStorage(userId: string, origins: CamofoxLocalStorageOrigin[]): Promise<void> {
    await this.request<unknown>("POST", `/sessions/${encodeURIComponent(userId)}/local-storage`, { origins });
  }

  async listTabs(userId: string): Promise<Array<{ tabId: string; listItemId: string; url: string }>> {
    const data = await this.request<Array<{ tabId: string; listItemId: string; url: string }> | { tabs: Array<{ tabId: string; listItemId: string; url: string }> }>(
      "GET",
      `/tabs?userId=${encodeURIComponent(userId)}`,
    );
    return Array.isArray(data) ? data : data.tabs ?? [];
  }
}

const CHATGPT_COOKIE_HOST = "chatgpt.com";

/** True when the camofox session already carries a ChatGPT cookie (login survived). */
export async function camofoxSessionIsLoggedIn(client: CamofoxClient, userId: string): Promise<boolean> {
  try {
    const state = await client.exportStorageState(userId);
    return state.cookies.some(cookie => cookie.domain === CHATGPT_COOKIE_HOST || cookie.domain.endsWith(`.${CHATGPT_COOKIE_HOST}`));
  } catch (error) {
    if (error instanceof CamofoxApiError && error.status === 404) return false;
    throw error;
  }
}

/**
 * Seed the camofox session from the bridge's Playwright checkpoint when the
 * camofox profile has no ChatGPT cookie yet. Never overwrite an existing login.
 */
export async function seedCamofoxSession(
  client: CamofoxClient,
  userId: string,
  storageStatePath: string,
  enabled: boolean,
): Promise<boolean> {
  if (!enabled) return false;
  if (await camofoxSessionIsLoggedIn(client, userId)) return false;
  if (!existsSync(storageStatePath)) return false;
  const raw = JSON.parse(readFileSync(storageStatePath, "utf8")) as {
    cookies?: CamofoxCookie[];
    origins?: CamofoxLocalStorageOrigin[];
  };
  if (!Array.isArray(raw.cookies)) return false;
  await client.importCookies(userId, raw.cookies);
  if (Array.isArray(raw.origins) && raw.origins.length > 0) {
    await client.importLocalStorage(userId, raw.origins);
  }
  return true;
}