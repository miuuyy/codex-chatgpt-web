import { expect, test } from "bun:test";
import { codexRelayRequest, gatewayRequest } from "../deploy/gateway";

const compatToken = "0123456789demo-demo-compatibility-token";
const codexToken = "0123456789demo-demo-native-codex-token";
const upstream = "http://127.0.0.1:17841";
const request = (path: string, options?: RequestInit) => new Request("http://bridge.test" + path, options);

test("container gateway refuses admin, browser requests, weak or crossed tokens", async () => {
  const options = { compatToken, codexToken, upstream, fetcher: (() => {
    throw new Error("request must not reach bridge");
  }) as unknown as typeof fetch };
  const auth = { authorization: `Bearer ${compatToken}` };
  expect((await gatewayRequest(request("/admin/shutdown", { method: "POST", headers: auth }), options)).status).toBe(404);
  expect((await gatewayRequest(request("/compat/v1/models", { headers: { ...auth, origin: "https://evil.invalid" } }), options)).status).toBe(403);
  expect((await gatewayRequest(request("/v1/models", { headers: auth }), options)).status).toBe(401);
  expect((await gatewayRequest(request("/compat/v1/models", { headers: { "x-chatgpt-web-codex-token": codexToken } }), options)).status).toBe(401);
  expect((await gatewayRequest(request("/v1/models"), { ...options, codexToken: undefined })).status).toBe(404);
});

test("container gateway preserves query, request body, native bearer, and streaming response", async () => {
  const bridge = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    expect(req.headers.has("x-chatgpt-web-codex-token")).toBeFalse();
    for (const name of ["tailscale-user-login", "tailscale-user-name", "tailscale-app-capabilities", "x-forwarded-for", "forwarded"]) {
      expect(req.headers.has(name)).toBeFalse();
    }
    expect(req.headers.get("authorization")).toBe("Bearer native-auth");
    expect(await req.text()).toBe("test body");
    expect(new URL(req.url).search).toBe("?client_version=test");
    return new Response("data: sample\n\n", { headers: { "content-type": "text/event-stream" } });
  } });
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => gatewayRequest(req, {
    compatToken, codexToken, upstream: bridge.url.origin,
  }) });
  try {
    // Inject proxy metadata after the local Codex relay, as Serve would.
    const serve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => {
      const headers = new Headers(req.headers);
      headers.set("tailscale-user-login", "fixture-user");
      headers.set("tailscale-user-name", "Test User");
      headers.set("tailscale-app-capabilities", "{}");
      headers.set("x-forwarded-for", "100.64.0.10");
      headers.set("forwarded", "for=100.64.0.10");
      return fetch(new URL(new URL(req.url).pathname + new URL(req.url).search, gateway.url),
        { method: req.method, headers, body: req.body });
    } });
    try {
      const response = await codexRelayRequest(request("/v1/responses?client_version=test", {
        method: "POST", headers: { authorization: "Bearer native-auth" }, body: "test body",
      }), serve.url.origin, codexToken);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      expect(await response.text()).toBe("data: sample\n\n");
    } finally {
      serve.stop(true);
    }
  } finally {
    gateway.stop(true);
    bridge.stop(true);
  }
});

test("compatibility auth reaches only the exact upstream endpoint; redirects are blocked", async () => {
  const options = { compatToken, upstream, fetcher: (async (target: URL, init?: RequestInit) => {
    expect(target.href).toBe(upstream + "/compat/v1/models");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${compatToken}`);
    expect(init?.redirect).toBe("manual");
    return Response.redirect("https://other.invalid");
  }) as typeof fetch };
  expect((await gatewayRequest(request("/compat/v1/models", {
    headers: { authorization: `Bearer ${compatToken}` },
  }), options)).status).toBe(502);
});
