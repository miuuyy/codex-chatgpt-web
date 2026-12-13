import { timingSafeEqual } from "node:crypto";

const compat = new Set(["GET /compat/v1/models", "POST /compat/v1/chat/completions"]);
const codex = new Set([
  "GET /v1/models", "GET /v1/responses", "POST /v1/responses",
  "POST /v1/responses/compact", "POST /v1/alpha/search",
  "POST /v1/images/generations", "POST /v1/images/edits",
]);
const hop = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host",
];
const gateHeader = "x-chatgpt-web-codex-token";

export interface GatewayOptions {
  /** Fixed internal bridge address, never supplied by a request. */
  upstream: string;
  compatToken: string;
  codexToken?: string;
  fetcher?: typeof fetch;
}

function matches(value: string | null, secret: string | undefined, prefix = "") {
  if (!secret || secret.length < 32 || value == null) return false;
  const actual = Buffer.from(value);
  const expected = Buffer.from(prefix + secret);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function cleanHeaders(source: Headers) {
  const headers = new Headers(source);
  for (const name of (headers.get("connection") ?? "").split(",").map(value => value.trim()).filter(Boolean)) headers.delete(name);
  for (const name of hop) headers.delete(name);
  headers.delete(gateHeader);
  // Serve adds tailnet identity headers, which are not needed to authenticate
  // the bridge and must not flow through to native Codex upstream.
  for (const name of [...headers.keys()]) {
    if (name.startsWith("tailscale-") || name.startsWith("x-forwarded-") || name === "forwarded") {
      headers.delete(name);
    }
  }
  return headers;
}

function fail(status: number, message: string) {
  return Response.json({ error: { message } }, { status });
}

export async function gatewayRequest(req: Request, options: GatewayOptions): Promise<Response> {
  const url = new URL(req.url);
  const route = `${req.method} ${url.pathname}`;
  if (req.headers.has("origin")) return fail(403, "Browser-origin requests are not accepted");
  if (compat.has(route)) {
    if (!matches(req.headers.get("authorization"), options.compatToken, "Bearer ")) {
      return fail(401, "Bridge token required");
    }
  } else if (codex.has(route)) {
    if (!options.codexToken) return fail(404, "No such endpoint");
    if (!matches(req.headers.get(gateHeader), options.codexToken)) return fail(401, "Codex gateway token required");
  } else {
    return fail(404, "No such endpoint");
  }
  try {
    return await forward(req, options.upstream, cleanHeaders(req.headers), options.fetcher);
  } catch {
    return fail(502, "Local bridge unavailable");
  }
}

export async function forward(req: Request, upstream: string, headers: Headers, fetcher: typeof fetch = fetch) {
  const { pathname, search } = new URL(req.url);
  const target = new URL(upstream);
  target.pathname = pathname;
  target.search = search;
  const response = await fetcher(target, {
    method: req.method, headers, body: req.body, signal: req.signal, redirect: "manual",
  });
  // Never follow an upstream redirect carrying authentication; callers should stay on the bridge.
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    return fail(502, "Unexpected bridge redirect");
  }
  const outgoing = cleanHeaders(response.headers);
  // fetch decodes the body, so its original encoding and length no longer apply.
  outgoing.delete("content-encoding");
  outgoing.delete("content-length");
  return new Response(response.body, { status: response.status, headers: outgoing });
}

/** Local per-workstation relay; adds the gateway token without replacing Codex login. */
export async function codexRelayRequest(req: Request, upstream: string, codexToken: string): Promise<Response> {
  if (req.headers.has("origin")) return fail(403, "Browser-origin requests are not accepted");
  if (!codex.has(`${req.method} ${new URL(req.url).pathname}`)) return fail(404, "No such endpoint");
  const headers = cleanHeaders(req.headers);
  headers.set(gateHeader, codexToken);
  try {
    return await forward(req, upstream, headers);
  } catch {
    return fail(502, "Unraid gateway unavailable");
  }
}
