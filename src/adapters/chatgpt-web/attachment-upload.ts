import type { Page } from "playwright-core";
import { StringDecoder } from "node:string_decoder";
import { chatGptAttachmentNamePattern } from "../../chatgpt-ui/composer";
import { ChatGptWebAdapterError } from "./adapter-error";

/** Observe only processing requests for files attached by this turn, on its owned frame. */
export async function observeChatGptAttachmentUploads(page: Page, files: { name: string; mimeType: string }[]) {
  const session = await page.context().newCDPSession(page);
  const origin = new URL(page.url()).origin;
  const { frameTree } = await session.send("Page.getFrameTree").catch(async error => {
    await session.detach().catch(() => {});
    throw error;
  });
  const extensionOf = (name: string) => {
    const dot = name.lastIndexOf(".");
    return dot > 0 ? name.slice(dot).toLowerCase() : "";
  };
  const expected = files.map((file, id) => ({
    id,
    name: file.name,
    extension: extensionOf(file.name),
    pattern: chatGptAttachmentNamePattern(file.name, file.mimeType),
  }));
  const isExpectedName = (candidate: unknown) =>
    typeof candidate === "string" && expected.some(entry => entry.pattern.test(candidate));
  const assigned = new Set<number>();
  const assignExpectedId = (candidate: unknown): number | undefined => {
    if (typeof candidate !== "string") return undefined;
    const candidateExtension = extensionOf(candidate);
    let best: { id: number; priority: number } | undefined;
    for (const entry of expected) {
      if (assigned.has(entry.id) || !entry.pattern.test(candidate)) continue;
      const priority = candidate === entry.name ? 0 : candidateExtension === entry.extension ? 1 : 2;
      if (!best || priority < best.priority) best = { id: entry.id, priority };
    }
    if (!best) return undefined;
    assigned.add(best.id);
    return best.id;
  };
  const completed = new Set<number>();
  const creations = new Set<string>();
  const streams = new Map<string, { expectedId: number; fileId?: string; decoder: StringDecoder; pending: string; buffered?: string[]; activation?: Promise<void> }>();
  let failure: Error | undefined;
  let disposed = false;
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const ready = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  // Uploads can fail before the caller finishes waiting for the attachment cards.
  void ready.catch(() => {});
  const fail = (message: string, status = 502) => {
    if (disposed || failure) return;
    const limited = status === 429;
    failure = new ChatGptWebAdapterError(
      limited
        ? "ChatGPT has reached its file-upload limit. Wait until the limit shown in ChatGPT clears before retrying. The original prompt and attachments were preserved."
        : `ChatGPT attachment upload failed before the prompt was sent: ${message}. The original prompt and attachments were preserved.`,
      { status, errorType: limited ? "rate_limit_error" : "server_error",
        code: limited ? "upload_quota_exceeded" : "chatgpt_attachment_upload_failed", retryable: false },
    );
    reject(failure);
  };
  const consume = (id: string, data: string, final = false) => {
    const stream = streams.get(id);
    if (!stream || disposed || completed.has(stream.expectedId)) return;
    stream.pending += data;
    const lines = stream.pending.split(/\r?\n/);
    stream.pending = final ? "" : lines.pop()!;
    if (stream.pending.length > 1024 * 1024) return fail("unrecognized upload processing stream");
    for (const line of lines) {
      if (!line.trim()) continue;
      let envelope;
      try { envelope = JSON.parse(line); } catch { continue; }
      const event = envelope.data && typeof envelope.data === "object" ? envelope.data : envelope;
      const name = event.event ?? envelope.event;
      if (typeof name !== "string") continue;
      if (stream.fileId && event.file_id && event.file_id !== stream.fileId) continue;
      if (/\.(error|failed|cancelled|unknown)$/.test(name)) return fail(`processing event ${name}`);
      if (name === "file.processing.completed") {
        completed.add(stream.expectedId);
        if (expected.every(entry => completed.has(entry.id))) resolve();
        return;
      }
    }
  };
  const onRequest = (event: any) => {
    if (disposed || event.frameId !== frameTree.frame.id || event.request.method !== "POST") return;
    const url = new URL(event.request.url);
    // Captured in the DEV launcher: uploads first POST /files. A rejection here
    // precedes the processing stream. Track this owned request too.
    const creation = url.pathname === "/backend-api/files";
    if (url.origin !== origin || !(creation || url.pathname === "/backend-api/files/process_upload_stream"
      || /^\/backend-api\/files\/upload_reservations\/[^/]+\/claim_and_finish$/.test(url.pathname))) return;
    let body;
    try { body = JSON.parse(event.request.postData ?? ""); } catch { return; }
    if (creation) {
      if (isExpectedName(body?.file_name)) creations.add(event.requestId);
      return;
    }
    const expectedId = assignExpectedId(body?.file_name);
    if (expectedId === undefined) return;
    streams.set(event.requestId, { expectedId, fileId: body.file_id, decoder: new StringDecoder("utf8"), pending: "", buffered: [] });
  };
  const onResponse = (event: any) => {
    if (creations.has(event.requestId)) {
      if (!disposed && (event.response.status < 200 || event.response.status >= 300)) {
        fail(`file creation HTTP ${event.response.status}`, event.response.status);
      }
      // A file ID is not proof that the upload completed. Wait for processing.
      return;
    }
    const stream = streams.get(event.requestId);
    if (!stream || disposed) return;
    if (event.response.status < 200 || event.response.status >= 300) {
      fail(`upload processing HTTP ${event.response.status}`, event.response.status);
      return;
    }
    // Processing-completed can arrive before the response closes; ChatGPT may then cancel it.
    // Stream the observed bytes rather than waiting for response.text() or a loadingfinished event.
    stream.activation = session.send("Network.streamResourceContent", { requestId: event.requestId }).then(result => {
      consume(event.requestId, stream.decoder.write(Buffer.from(result.bufferedData, "base64")));
      for (const data of stream.buffered ?? []) consume(event.requestId, stream.decoder.write(Buffer.from(data, "base64")));
      stream.buffered = undefined;
    }).catch(() => {
      // A short response may already be complete when streaming is enabled. A CDP
      // observation failure is not an upload failure: loadingFinished must validate
      // the complete body, or loadingFailed must report the transport failure.
      // Keep ready pending until that authoritative terminal event is processed.
    });
  };
  const onData = (event: any) => {
    const stream = streams.get(event.requestId);
    if (!stream || !event.data) return;
    if (stream.buffered) stream.buffered.push(event.data);
    else consume(event.requestId, stream.decoder.write(Buffer.from(event.data, "base64")));
  };
  const onFinished = (event: any) => {
    creations.delete(event.requestId);
    const stream = streams.get(event.requestId);
    if (!stream || disposed || completed.has(stream.expectedId)) return;
    // Handles a short response which finished before streamResourceContent was enabled.
    void (stream.activation ?? Promise.resolve()).then(async () => {
      if (disposed || completed.has(stream.expectedId)) return;
      const body = await session.send("Network.getResponseBody", { requestId: event.requestId });
      stream.pending = "";
      consume(event.requestId, body.base64Encoded ? Buffer.from(body.body, "base64").toString("utf8") : body.body, true);
      if (!completed.has(stream.expectedId)) fail("upload processing ended without a completion event");
    }).catch(() => { if (!completed.has(stream.expectedId)) fail("upload processing ended without confirmation"); });
  };
  const onFailed = (event: any) => {
    if (creations.delete(event.requestId)) fail("file creation connection failed");
    const stream = streams.get(event.requestId);
    if (stream) void (stream.activation ?? Promise.resolve()).then(() => {
      if (!completed.has(stream.expectedId)) fail("upload processing connection failed");
    });
  };
  const listeners: Record<string, (event: any) => void> = { "Network.requestWillBeSent": onRequest, "Network.responseReceived": onResponse,
    "Network.dataReceived": onData, "Network.loadingFinished": onFinished, "Network.loadingFailed": onFailed };
  const onEvent = (event: { method: string; params?: object }) => listeners[event.method]?.(event.params);
  session.on("event", onEvent);
  const dispose = async () => {
    disposed = true;
    reject(new DOMException("Upload observation ended", "AbortError"));
    session.off("event", onEvent);
    await session.detach().catch(() => {});
  };
  try { await session.send("Network.enable"); } catch (error) { await dispose(); throw error; }
  return {
    get completedCount() { return completed.size; },
    throwIfFailed: () => { if (failure) throw failure; },
    wait: (signal?: AbortSignal) => new Promise<void>((yes, no) => {
      const abort = () => no(signal?.reason ?? new DOMException("Upload observation aborted", "AbortError"));
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener("abort", abort, { once: true });
      ready.then(yes, no).finally(() => signal?.removeEventListener("abort", abort));
    }),
    dispose,
  };
}
