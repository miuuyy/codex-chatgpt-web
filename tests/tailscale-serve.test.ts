import { expect, test } from "bun:test";
import { bridgeServeState, bridgeTarget } from "../deploy/tailscale-status";

const port = "8443";
const hostname = "unraid.example.ts.net:8443";
const own = { TCP: { [port]: { HTTPS: true } },
  Web: { [hostname]: { Handlers: { "/": { Proxy: bridgeTarget } } } } };

test("recognizes a free port without touching an existing 443 service", () => {
  expect(bridgeServeState(null, port)).toBe("free");
  expect(bridgeServeState({ TCP: { 443: { HTTPS: true } }, AllowFunnel: { "example.ts.net:443": true } }, port)).toBe("free");
});
test("recognizes only the dedicated bridge listener as safe to remove", () => {
  expect(bridgeServeState(own, port)).toBe("bridge");
  expect(bridgeServeState({ ...own, Web: { [hostname]: { Handlers: { "/": { Proxy: bridgeTarget }, "/other": { Text: "other" } } } } }, port)).toBe("occupied");
  expect(bridgeServeState({ ...own, Web: { [hostname]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } } } }, port)).toBe("occupied");
});
test("refuses a public Funnel or active foreground configuration", () => {
  expect(bridgeServeState({ ...own, AllowFunnel: { [hostname]: true } }, port)).toBe("occupied");
  expect(bridgeServeState({ Foreground: { foreground: own } }, port)).toBe("occupied");
  expect(bridgeServeState({ TCP: { [port]: { TCPForward: "127.0.0.1:9000" } } }, port)).toBe("occupied");
  expect(() => bridgeServeState([], port)).toThrow();
});
