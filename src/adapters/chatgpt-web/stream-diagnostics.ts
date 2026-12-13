import type { CDPSession, Page } from "playwright-core";

const MAX_FRAME_CHARS = 256_000;
const MAX_MESSAGES = 32;
const MAX_RECOVERED_TEXT_CHARS = 32_000;
const ROLES = new Set(["assistant", "user", "tool", "system"]);
const CHANNELS = new Set(["analysis", "commentary", "final", "summary", "notification", "justify", "confidence"]);
const STATUSES = new Set(["in_progress", "finished_successfully", "finished_partial", "error"]);
// CDP errorText is free text. Export only recognized Chromium network codes,
// never arbitrary messages, URLs, certificate subjects or proxy details.
const NETWORK_ERRORS = new Set([
  "net::ERR_FAILED", "net::ERR_ABORTED", "net::ERR_CONNECTION_RESET", "net::ERR_CONNECTION_CLOSED",
  "net::ERR_CONNECTION_REFUSED", "net::ERR_CONNECTION_TIMED_OUT", "net::ERR_TIMED_OUT",
  "net::ERR_NETWORK_CHANGED", "net::ERR_INTERNET_DISCONNECTED", "net::ERR_NAME_NOT_RESOLVED",
  "net::ERR_CERT_AUTHORITY_INVALID", "net::ERR_CERT_DATE_INVALID", "net::ERR_CERT_COMMON_NAME_INVALID",
  "net::ERR_SSL_PROTOCOL_ERROR", "net::ERR_HTTP2_PROTOCOL_ERROR", "net::ERR_QUIC_PROTOCOL_ERROR",
]);
// No provider-supplied free text or unknown code is retained.
const SERVICE_ERROR_CODES = new Set([
  "rate_limit_exceeded", "context_length_exceeded", "message_length_exceeds_limit",
  "server_error", "internal_server_error", "service_unavailable", "overloaded",
]);
type MessageState = { message: number; role?: string; channel?: string; status?: string; endTurn?: boolean };
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Diagnostic observation timed out")), 2_000);
    })]);
  } finally { clearTimeout(timer); }
}

/** Logs are metadata only. Optional final text is held in memory for the owning compatibility request. */
export class ChatGptStreamProjection {
  private buffer = "";
  private discarding = false;
  private readonly decoder = new TextDecoder();
  private readonly messages = new Map<string, MessageState>();
  private current?: MessageState;
  private readonly finalText = new Map<number, string>();
  private textTainted = false;

  constructor(private readonly collectFinalText = false) {}

  /** Return only an explicit, complete public-text sequence; never guess missing text or authorship. */
  completedReply(): string | undefined {
    if (!this.collectFinalText || this.textTainted || !this.done || this.serviceError
      || this.malformed || this.oversized || this.omittedMessages || this.discarding || this.buffer.trim()) return;
    const messages = [...this.messages.values()];
    const users = messages.filter(m => m.role === "user");
    if (users.length !== 1) return;
    const finals = messages.filter(m => m.message > users[0]!.message && m.role === "assistant" && m.channel === "final");
    if (!finals.length || !finals.every((m, i) => m.status === "finished_successfully"
      && m.endTurn === (i === finals.length - 1) && this.finalText.has(m.message))) return;
    const parts = finals.map(m => this.finalText.get(m.message)!).filter(t => t.trim());
    // Multiple nonempty messages can be revisions, not pieces. Until the service gives
    // an unambiguous relationship, only one nonempty final message is recoverable.
    if (parts.length === 1) return parts[0];
  }
  private path?: string;
  private operation?: string;
  private frames = 0;
  private malformed = 0;
  private unresolved = 0;
  private oversized = 0;
  private omittedMessages = 0;
  private messageSequence = 0;
  private done = false;
  private serviceError = false;
  private explicitEarlyError = false;
  private serviceErrorCode?: string;
  private sizeRejection = false;
  private readonly formats = new Map<string, number>();
  private omittedFormats = 0;

  push(bytes: Uint8Array): void {
    this.buffer += this.decoder.decode(bytes, { stream: true });
    let boundary: RegExpExecArray | null;
    while ((boundary = /\r?\n\r?\n/.exec(this.buffer))) {
      const frame = this.buffer.slice(0, boundary.index);
      this.buffer = this.buffer.slice(boundary.index + boundary[0].length);
      if (!this.discarding && frame.length <= MAX_FRAME_CHARS) this.frame(frame);
      else if (!this.discarding) this.oversized += 1;
      this.discarding = false;
    }
    if (this.buffer.length > MAX_FRAME_CHARS) {
      if (!this.discarding) this.oversized += 1;
      this.discarding = true;
      this.buffer = this.buffer.slice(-3); // Retain a possible split CRLF delimiter only.
    }
  }

  hasExplicitErrorBeforeAnyMessage(): boolean {
    return this.explicitEarlyError && this.messages.size === 0;
  }

  /** #1037: ChatGPT can cancel the stream right after this event, so it never finishes normally. */
  hasSizeRejection(): boolean { return this.sizeRejection; }

  snapshot() {
    return { frames: this.frames, doneMarker: this.done, serviceError: this.serviceError,
      ...(this.serviceErrorCode ? { serviceErrorCode: this.serviceErrorCode } : {}),
      malformedFrames: this.malformed, unresolvedPatches: this.unresolved,
      oversizedFrames: this.oversized, omittedMessages: this.omittedMessages,
      incompleteFrame: this.discarding || this.buffer.trim().length > 0,
      messages: [...this.messages.values()].map(state => ({ ...state })),
      omittedFormats: this.omittedFormats,
      formats: [...this.formats].map(([shape, count]) => ({ ...JSON.parse(shape), count })) };
  }

  private frame(frame: string): void {
    const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data) return;
    if (data === "[DONE]") { this.done = true; return; }
    if (this.done) this.textTainted = true;
    this.frames += 1;
    let value: unknown;
    try { value = JSON.parse(data); } catch { this.malformed += 1; return; }
    const event = object(value);
    if (!event) { this.unresolved += 1; return; }
    const keys = (item: Record<string, unknown> | undefined) => item
      ? Object.keys(item).filter(key => ["message", "messages", "id", "author", "role", "channel", "status", "end_turn", "content", "p", "o", "v", "type", "message_id", "delta", "metadata"].includes(key)).sort() : [];
    const shape = JSON.stringify({ keys: keys(event), valueKeys: keys(object(event.v)),
      operation: ["add", "append", "replace", "patch"].includes(String(event.o)) ? event.o : "unspecified",
      path: typeof event.p === "string" ? event.p === "" ? "root" : event.p === "/message" ? "message"
        : event.p.startsWith("/message/content/") ? "content" : ["/message/author/role", "/message/channel", "/message/status", "/message/end_turn"].includes(event.p) ? event.p : "other" : "inherited",
      valueType: Array.isArray(event.v) ? "array" : typeof event.v });
    if (!this.formats.has(shape) && this.formats.size >= 8) {
      this.formats.delete(this.formats.keys().next().value!);
      this.omittedFormats += 1;
    }
    this.formats.set(shape, (this.formats.get(shape) ?? 0) + 1);
    if (event.error || event.error_code) {
      this.serviceError = true;
      // A protocol-level error may end the stream before ChatGPT sends [DONE].
      // Only recognize an explicit top-level error, never a nested tool payload.
      const error = object(event.error);
      const nonempty = (value: unknown): boolean => typeof value === "string" && value.trim().length > 0;
      if (event.p === undefined && event.o === undefined && event.v === undefined
        && (nonempty(event.error_code) || nonempty(event.error)
          || nonempty(error?.code) || nonempty(error?.error_code) || nonempty(error?.message))) {
        this.explicitEarlyError = true;
      }
      for (const code of [event.error_code, object(event.error)?.code, object(event.error)?.error_code]) {
        if (typeof code === "string" && SERVICE_ERROR_CODES.has(code)) {
          this.serviceErrorCode ??= code;
          break;
        }
      }
    }
    // These are top-level service fields, not model text or a localized error message.
    if (event.p === undefined && event.o === undefined && event.v === undefined
      && event.error_code === "input_too_large" && event.error_reason === "last_user_message"
      && typeof event.error === "string" && event.error.length > 0) this.sizeRejection = true;
    if (object(event.message)) { this.message(event.message); return; }
    this.patch(event);
  }

  private message(value: unknown): void {
    const message = object(value);
    if (!message || typeof message.id !== "string" || message.id.length > 200) {
      this.current = undefined;
      this.unresolved += 1;
      return;
    }
    let state = this.messages.get(message.id);
    if (!state) {
      if (this.messages.size >= MAX_MESSAGES) {
        const oldest = this.messages.keys().next().value!;
        this.finalText.delete(this.messages.get(oldest)!.message);
        this.messages.delete(oldest);
        this.omittedMessages += 1;
      }
      state = { message: ++this.messageSequence };
      this.messages.set(message.id, state);
    }
    this.current = state;
    this.field("/message/author/role", object(message.author)?.role);
    this.field("/message/channel", message.channel);
    this.field("/message/status", message.status);
    this.field("/message/end_turn", message.end_turn);
    if (!this.collectFinalText) return;
    if (state.role !== "assistant" || state.channel !== "final" || message.recipient !== "all"
      || object(message.metadata)?.is_visually_hidden_from_conversation === true) {
      this.finalText.delete(state.message);
      return;
    }
    const content = object(message.content);
    if (content?.content_type === "text" && Array.isArray(content.parts)
      && content.parts.length <= 1 && (content.parts.length === 0 || typeof content.parts[0] === "string")
      && (content.parts[0]?.length ?? 0) <= MAX_RECOVERED_TEXT_CHARS) {
      this.finalText.set(state.message, content.parts[0] ?? "");
    } else this.finalText.delete(state.message);
  }

  private patch(event: Record<string, unknown>, depth = 0, previousPath = this.path, previousOperation = this.operation): void {
    if (depth > 8) { this.textTainted = true; this.unresolved += 1; return; }
    const path = typeof event.p === "string" ? event.p : previousPath;
    const operation = typeof event.o === "string" ? event.o : previousOperation;
    // A patch array has its own path/operation context. Its last child must not
    // redirect the next root-level value-only message into a message field.
    if (depth === 0) { this.path = path; this.operation = operation; }
    if (operation === "patch" && Array.isArray(event.v)) {
      let childPath = path;
      let childOperation: string | undefined;
      for (const entry of event.v.slice(0, 256)) {
        const child = object(entry);
        if (child) {
          childPath = typeof child.p === "string" ? child.p : childPath;
          childOperation = typeof child.o === "string" ? child.o : childOperation;
          this.patch(child, depth + 1, childPath, childOperation);
        }
        else { this.textTainted = true; this.unresolved += 1; }
      }
      if (event.v.length > 256) {
        this.textTainted = true;
        this.unresolved += event.v.length - 256;
      }
      return;
    }
    if (!Object.hasOwn(event, "v")) return;
    const value = object(event.v);
    if (value?.message && (path === "" || path === undefined)) { this.message(value.message); return; }
    if (path === "/message" && value) { this.message(value); return; }
    if (this.collectFinalText && this.current?.channel === "final") {
      const key = this.current.message;
      if (path === "/message/content/parts/0" && typeof event.v === "string"
        && (operation === "append" || operation === "replace" || operation === "add") && this.finalText.has(key)) {
        const text = operation === "append" ? this.finalText.get(key)! + event.v : event.v;
        if (text.length <= MAX_RECOVERED_TEXT_CHARS) this.finalText.set(key, text);
        else this.finalText.delete(key);
      } else if (!path || path === "/message" || path.startsWith("/message/content")
        || path.startsWith("/message/recipient") || path === "/message/author"
        || path === "/message/metadata" || path.startsWith("/message/metadata/is_visually_hidden")) {
        this.finalText.delete(key);
      }
    }
    if (path === undefined || operation === undefined) { this.unresolved += 1; return; }
    if (operation !== "replace" && operation !== "add" && operation !== "append") {
      this.unresolved += 1;
      return;
    }
    // The diagnostic projection never stores content or arbitrary keys.
    // Value-only deltas inherit only an explicitly observed path and operation.
    if (["/message/author/role", "/message/channel", "/message/status", "/message/end_turn"].includes(path)) {
      if (operation === "append") { this.unresolved += 1; return; }
      this.field(path, event.v);
    }
  }

  private field(path: string, value: unknown): void {
    if (value === undefined || value === null) return;
    if (!this.current) { this.unresolved += 1; return; }
    if (path === "/message/end_turn") {
      if (typeof value === "boolean") this.current.endTurn = value;
      else this.unresolved += 1;
      return;
    }
    const [key, allowed] = path === "/message/author/role" ? ["role", ROLES] as const
      : path === "/message/channel" ? ["channel", CHANNELS] as const : ["status", STATUSES] as const;
    if (typeof value === "string" && allowed.has(value)) {
      if ((key === "role" || key === "channel") && this.current[key] !== value) {
        this.finalText.delete(this.current.message);
      }
      this.current[key] = value;
    } else {
      this.finalText.delete(this.current.message);
      this.unresolved += 1;
    }
  }
}

type Capture = {
  request: number; submission: number; projection: ChatGptStreamProjection; status?: number;
  pending: Uint8Array[]; pendingBytes: number; streaming: boolean; unavailable: boolean;
  enabling?: Promise<void>; terminal?: "finished" | "aborted" | "failed" | "detached";
  networkError?: string;
};

/** Passive CDP observation of only the owned page's submissions after Send. */
export class ChatGptStreamDiagnostics {
  private session?: CDPSession;
  private readonly captures = new Map<string, Capture>();
  private submission = 0;
  private sequence = 0;
  private generation = 0;
  private currentRequestCount = 0;
  private currentFailure?: { code?: string };
  private currentFinal = false;
  private currentReply?: string;

  constructor(
    private readonly report: (state: Record<string, unknown>) => void,
    private readonly collectFinalText = false,
    private readonly onSizeRejection?: () => void,
  ) {}

  begin(): void {
    this.submission += 1;
    this.currentRequestCount = 0;
    this.currentFailure = undefined;
    this.currentFinal = false;
    this.currentReply = undefined;
  }

  /** Only an unambiguous, terminal error in the current physical submission may fail it. */
  terminalServiceFailure(): { code?: string } | undefined {
    return this.currentRequestCount === 1 ? this.currentFailure : undefined;
  }

  /** A signal to re-observe the DOM, not evidence that the DOM answer is safe to deliver. */
  hasFinishedFinal(): boolean {
    return this.currentRequestCount === 1 && this.currentFinal;
  }

  takeCompletedReply(): string | undefined {
    const reply = this.currentRequestCount === 1 ? this.currentReply : undefined;
    this.currentReply = undefined;
    return reply;
  }

  async attach(page: Page): Promise<void> {
    await this.dispose();
    const generation = this.generation;
    let session: CDPSession | undefined;
    try {
      const opening = page.context().newCDPSession(page);
      void opening.then(late => {
        if (generation !== this.generation) void bounded(late.detach()).catch(() => {});
      }, () => {});
      session = await bounded(opening);
      const { frameTree } = await bounded(session.send("Page.getFrameTree"));
      if (generation !== this.generation) { await bounded(session.detach()); return; }
      this.session = session;
      session.on("Network.requestWillBeSent", event => {
        if (generation !== this.generation || !this.submission || event.frameId !== frameTree.frame.id || event.request.method !== "POST"
          || event.request.url !== "https://chatgpt.com/backend-api/f/conversation") return;
        this.currentRequestCount += 1;
        if (this.currentRequestCount > 1) this.currentReply = undefined;
        if (this.captures.size >= 12) { this.report({ unavailable: true, reason: "request_limit" }); return; }
        this.captures.set(event.requestId, { request: ++this.sequence, submission: this.submission,
          projection: new ChatGptStreamProjection(this.collectFinalText), pending: [], pendingBytes: 0, streaming: false, unavailable: false });
      });
      session.on("Network.responseReceived", event => {
        if (generation !== this.generation) return;
        const capture = this.captures.get(event.requestId);
        if (!capture) return;
        capture.status = event.response.status;
        if (event.response.mimeType !== "text/event-stream") return;
        capture.enabling = bounded(session!.send("Network.streamResourceContent", { requestId: event.requestId })).then(result => {
          if (generation !== this.generation) return;
          capture.projection.push(Buffer.from(result.bufferedData, "base64"));
          capture.pending.forEach(bytes => capture.projection.push(bytes));
          capture.streaming = true;
        }).catch(() => { capture.unavailable = true; }).finally(() => {
          capture.pending = [];
          capture.pendingBytes = 0;
        });
      });
      session.on("Network.dataReceived", event => {
        if (generation !== this.generation) return;
        const capture = this.captures.get(event.requestId);
        if (!capture || !event.data) return;
        const bytes = Buffer.from(event.data, "base64");
        if (capture.streaming) capture.projection.push(bytes);
        else if (capture.pendingBytes + bytes.length <= 1_000_000) {
          capture.pending.push(bytes); capture.pendingBytes += bytes.length;
        } else capture.unavailable = true;
      });
      const finish = (id: string, terminal: Capture["terminal"], networkError?: string) => {
        if (generation !== this.generation) return;
        const capture = this.captures.get(id);
        if (!capture) return;
        capture.terminal = terminal;
        capture.networkError = networkError;
        void Promise.resolve(capture.enabling).then(() => {
          if (generation !== this.generation || this.captures.get(id) !== capture) return;
          const snapshot = capture.projection.snapshot();
          if (capture.submission === this.submission && this.currentRequestCount === 1
            && capture.status === 200 && capture.streaming && !capture.unavailable
            && !snapshot.incompleteFrame
            && !snapshot.malformedFrames && !snapshot.oversizedFrames && !snapshot.omittedMessages) {
            if (capture.projection.hasSizeRejection()
              && (terminal === "finished" || (terminal === "aborted" && networkError === "net::ERR_ABORTED"))
              && !snapshot.messages.some(message => message.channel === "final")) {
              this.onSizeRejection?.();
            }
            const endedOnEarlyError = capture.projection.hasExplicitErrorBeforeAnyMessage()
              && (terminal === "finished" || (terminal === "aborted" && networkError === "net::ERR_ABORTED"));
            if (snapshot.serviceError && (snapshot.doneMarker || endedOnEarlyError)
              && !snapshot.messages.some(message => message.channel === "final")) {
              this.currentFailure = { code: snapshot.serviceErrorCode };
            } else if (snapshot.doneMarker && !snapshot.serviceError && (terminal === "finished" || terminal === "aborted")) {
              const user = snapshot.messages.findLast(message => message.role === "user");
              const finals = user ? snapshot.messages.filter(message =>
                message.message > user.message && message.role === "assistant" && message.channel === "final") : [];
              const lastFinal = finals.at(-1);
              this.currentFinal = lastFinal?.status === "finished_successfully" && lastFinal.endTurn === true
                && finals.filter(message => message.endTurn === true).length === 1;
              if (this.currentFinal && (terminal === "finished" || networkError === "net::ERR_ABORTED")) {
                this.currentReply = capture.projection.completedReply();
              }
            }
          }
          this.emit(capture, snapshot);
          this.captures.delete(id);
        });
      };
      session.on("Network.loadingFinished", event => finish(event.requestId, "finished"));
      session.on("Network.loadingFailed", event => finish(event.requestId, event.canceled ? "aborted" : "failed",
        NETWORK_ERRORS.has(event.errorText) ? event.errorText : "unknown"));
      await bounded(session.send("Network.enable", { maxTotalBufferSize: 1_000_000, maxResourceBufferSize: 512_000, maxPostDataSize: 0 }));
    } catch {
      if (generation === this.generation) this.generation += 1;
      this.report({ unavailable: true, reason: "observer_unavailable" });
      if (session) await bounded(session.detach()).catch(() => {});
      this.session = undefined;
    }
  }

  private emit(capture: Capture, snapshot = capture.projection.snapshot()): void {
    this.report({ request: capture.request, submission: capture.submission, status: capture.status,
      terminal: capture.terminal, unavailable: capture.unavailable || !capture.streaming,
      ...(capture.networkError ? { networkError: capture.networkError } : {}),
      ...snapshot });
  }

  async dispose(): Promise<void> {
    this.generation += 1;
    this.currentFailure = undefined;
    this.currentFinal = false;
    this.currentReply = undefined;
    // A mid-submission reattach missed some network history. Observe for diagnostics
    // but do not attribute a terminal error until the next explicit Send.
    this.currentRequestCount = this.submission > 0 ? 2 : 0;
    for (const capture of this.captures.values()) {
      capture.terminal ??= "detached";
      this.emit(capture);
    }
    this.captures.clear();
    const session = this.session;
    this.session = undefined;
    if (session) await bounded(session.detach()).catch(() => {});
  }
}
