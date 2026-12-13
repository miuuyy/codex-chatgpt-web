import { codexRelayRequest } from "./gateway";

const token = process.env.CHATGPT_WEB_CODEX_TOKEN ?? "";
const upstream = new URL(process.env.CHATGPT_WEB_UNRAID_URL ?? "http://127.0.0.1:17842");
if (token.length < 32 || upstream.username || upstream.password || upstream.pathname !== "/") {
  throw new Error("Set CHATGPT_WEB_CODEX_TOKEN and a gateway origin (no path or credentials).");
}
if (upstream.protocol !== "https:" && !(upstream.protocol === "http:" && upstream.hostname === "127.0.0.1")) {
  throw new Error("Use an SSH-forwarded loopback address or authenticated HTTPS to the Unraid gateway.");
}
const server = Bun.serve({
  hostname: "127.0.0.1", port: 17841, idleTimeout: 0,
  fetch: req => codexRelayRequest(req, upstream.origin, token),
});
console.log(`Local Codex relay ready at http://127.0.0.1:${server.port}/v1`);
