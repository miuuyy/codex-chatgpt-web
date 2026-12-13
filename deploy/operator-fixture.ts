import { chromium } from "playwright-core";
import { readFileSync, readdirSync } from "node:fs";

// Loaded only by the Docker smoke job in place of the bridge entry module.
// No account, profile, or remote site is involved.
const browser = await chromium.launch({
  executablePath: "/app/deploy/chromium.sh", headless: false, timeout: 20_000,
});
const page = await browser.newPage();
await page.goto("data:text/html,<title>Local operator console fixture</title>");
if (await page.title() !== "Local operator console fixture") throw new Error("Failed to open fixture");
// Only this isolated synthetic Docker job uses canaries. Never log env values.
const canaries = ["CHATGPT_WEB_COMPAT_TOKEN", "CHATGPT_WEB_CODEX_TOKEN", "CHATGPT_WEB_MCP_TUNNEL_ID"];
for (const key of canaries) {
  if (!process.env[key]?.startsWith("fixture-") || !process.env[key]?.endsWith("-display-test")) {
    throw new Error("The trusted fixture did not receive its service credential.");
  }
}
if (process.env.CHATGPT_WEB_OPERATOR_PASSWORD) throw new Error("The API child inherited the console password.");
const observed = new Set<string>();
for (const name of readdirSync("/proc").filter(n => /^\d+$/.test(n))) {
  let comm: string;
  try { comm = readFileSync(`/proc/${name}/comm`, "utf8").trim(); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; throw err; }
  if (comm !== "Xvfb" && comm !== "xvfb-run") continue;
  const env = readFileSync(`/proc/${name}/environ`, "utf8").split("\0");
  for (const key of [...canaries, "CHATGPT_WEB_OPERATOR_PASSWORD", "VNC_PASSWORD"]) {
    if (env.some(v => v.startsWith(key + "="))) throw new Error(`${comm} inherited a credential variable.`);
  }
  observed.add(comm);
}
if (!observed.has("Xvfb") || !observed.has("xvfb-run")) throw new Error("The fixture could not attest the actual X server and its wrapper.");
console.log("Operator fixture ready.");
await new Promise<void>(resolve => {
  process.once("SIGTERM", resolve);
  process.once("SIGINT", resolve);
});
await browser.close();
