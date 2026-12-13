import { expect, test } from "bun:test";
import { readJsonRequestBody } from "../src/http-body";

test("decodes Codex zstd-compressed JSON request bodies", async () => {
  const body = { model: "chatgpt-web/pro", reasoning: { effort: "ultra" }, input: [{ role: "user", content: "hello" }] };
  const compressed = Bun.zstdCompressSync(Buffer.from(JSON.stringify(body)));
  const encoded = new ArrayBuffer(compressed.byteLength);
  new Uint8Array(encoded).set(compressed);
  const request = new Request("http://127.0.0.1/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "content-encoding": "zstd" },
    body: encoded,
  });

  expect(await readJsonRequestBody(request)).toEqual(body);
});

test("rejects unsupported request content encodings", async () => {
  const request = new Request("http://127.0.0.1/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "content-encoding": "br" },
    body: "{}",
  });

  await expect(readJsonRequestBody(request)).rejects.toThrow("Unsupported Content-Encoding: br");
});

const json = (body: BodyInit, headers?: HeadersInit) =>
  new Request("http://fixture.invalid/", { method: "POST", body, headers });

test("accepts exact byte limits for fragmented UTF-8 JSON", async () => {
  const input = new TextEncoder().encode('{"text":"☀"}');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of input) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  expect(await readJsonRequestBody(json(body), { encoded: input.length, decoded: input.length }))
    .toEqual({ text: "☀" });
});

test("counts actual identity bytes and stops the input reader at the encoded limit", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new TextEncoder().encode("ab")); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  await expect(readJsonRequestBody(json(body), { encoded: 3, decoded: 32 }))
    .rejects.toThrow("Encoded request body exceeds 3 bytes");
  expect(cancelled).toBe(true);
});

test("preserves zstd support and applies the decoded limit inside the codec", async () => {
  const text = JSON.stringify({ greeting: "hello" });
  const compressed = Uint8Array.from(Bun.zstdCompressSync(new TextEncoder().encode(text))).buffer;
  const make = () => json(compressed, { "content-encoding": "zstd" });
  expect(await readJsonRequestBody(make(), { encoded: compressed.byteLength, decoded: text.length }))
    .toEqual({ greeting: "hello" });
  await expect(readJsonRequestBody(make(), { encoded: compressed.byteLength, decoded: text.length - 1 }))
    .rejects.toThrow(`Decoded request body exceeds ${text.length - 1} bytes`);
});
