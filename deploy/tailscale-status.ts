export const bridgeTarget = "http://127.0.0.1:17842";

const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

/** Inspect host-level Serve state without changing unrelated routes. */
export function bridgeServeState(status: unknown, port: string): "free" | "bridge" | "occupied" {
  // Tailscale can report "null" before any Serve configuration is created.
  const root = status === null ? {} : record(status);
  if (!root) throw new Error("Unexpected Tailscale Serve status response");
  const map = (cfg: Record<string, unknown>, name: string) => {
    const value = cfg[name];
    if (value === undefined || value === null) return {};
    const result = record(value);
    if (!result) throw new Error(`Unexpected Tailscale Serve ${name} map`);
    return result;
  };
  const atPort = (name: string) => name.endsWith(`:${port}`);
  const tcp = (config: Record<string, unknown>) => map(config, "TCP")[port];
  const web = (config: Record<string, unknown>) => Object.entries(map(config, "Web")).filter(([key]) => atPort(key));
  const funnel = (config: Record<string, unknown>) => Object.entries(map(config, "AllowFunnel"))
    .some(([key, enabled]) => atPort(key) && enabled === true);
  for (const raw of Object.values(map(root, "Foreground"))) {
    const cfg = record(raw);
    if (!cfg) throw new Error("Unexpected Tailscale foreground configuration");
    if (tcp(cfg) !== undefined || web(cfg).length || funnel(cfg)) return "occupied";
  }
  if (funnel(root)) return "occupied";
  const listener = tcp(root);
  const entries = web(root);
  if (listener === undefined && !entries.length) return "free";
  const config = record(listener);
  const handlers = record(record(entries[0]?.[1])?.Handlers);
  if (config?.HTTPS === true && entries.length === 1
    && handlers && Object.keys(handlers).length === 1
    && record(handlers["/"])?.Proxy === bridgeTarget) return "bridge";
  return "occupied";
}

if (import.meta.main) {
  const port = process.argv[2];
  if (!port || !/^\d{1,5}$/.test(port) || String(Number(port)) !== port || Number(port) < 1 || Number(port) > 65_535) {
    throw new Error("Choose a valid HTTPS port");
  }
  const content = await Bun.stdin.text();
  console.log(bridgeServeState(JSON.parse(content), port));
}
