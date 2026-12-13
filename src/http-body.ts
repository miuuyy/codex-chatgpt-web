import { promisify } from "node:util";
import { zstdDecompress } from "node:zlib";

const decompress = promisify(zstdDecompress);
const defaultLimits = {
  encoded: 64 * 1024 * 1024,
  decoded: 128 * 1024 * 1024,
};

function tooLarge(limit: number, label: string): RangeError {
  return new RangeError(`${label} exceeds ${limit} bytes`);
}

// Content-Length is an early rejection, not the memory boundary: it may be
// absent. Don't collect an unbounded array of independently allocated chunks.
async function readBoundedBody(request: Request, limit: number, label: string): Promise<Uint8Array> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  let buffer: Uint8Array = new Uint8Array(0);
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return buffer.subarray(0, used);
      if (!value.byteLength) continue;
      const needed = used + value.byteLength;
      if (needed > limit) throw tooLarge(limit, label);
      if (!used) {
        buffer = value;
      } else {
        if (needed > buffer.byteLength) {
          const next = new Uint8Array(Math.min(limit, Math.max(needed, 2 * buffer.byteLength)));
          next.set(buffer.subarray(0, used));
          buffer = next;
        }
        buffer.set(value, used);
      }
      used = needed;
    }
  } catch (error) {
    // Request.clone() creates a sibling branch. Waiting for both branches to
    // cancel can otherwise delay the error until the unused branch drains.
    void reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function readJsonRequestBody(request: Request, limits = defaultLimits): Promise<unknown> {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > limits.encoded) {
    throw tooLarge(limits.encoded, "Encoded request body");
  }

  const encoding = (request.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
  if (encoding !== "" && encoding !== "identity" && encoding !== "zstd") {
    throw new Error(`Unsupported Content-Encoding: ${encoding}`);
  }
  const decodedIsSmaller = encoding !== "zstd" && limits.decoded < limits.encoded;
  const encoded = await readBoundedBody(request, decodedIsSmaller ? limits.decoded : limits.encoded,
    decodedIsSmaller ? "Decoded request body" : "Encoded request body");
  let decoded = encoded;
  if (encoding === "zstd") {
    try {
      // Unlike checking the length of a completed decode, the codec's
      // output ceiling stops collection before returning an oversized buffer.
      decoded = await decompress(encoded, { maxOutputLength: limits.decoded });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE") {
        throw tooLarge(limits.decoded, "Decoded request body");
      }
      throw error;
    }
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decoded)) as unknown;
}
