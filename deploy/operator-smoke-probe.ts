import { strict as assert } from "node:assert";
import { connect } from "node:net";
import { chromium } from "playwright-core";

const [mode, host] = process.argv.slice(2);
if (!host) throw new Error("Missing fixture host");
const port = 17843;
const url = `http://${host}:${port}/vnc.html`;

function httpUpgradeStatus(origin: string | undefined, authorization: string | undefined): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, host);
    socket.setTimeout(4000, () => socket.destroy(new Error("Upgrade timed out")));
    socket.once("error", reject);
    socket.once("end", () => reject(new Error("Connection closed without upgrade response")));
    socket.once("connect", () => socket.write([
      "GET /websockify HTTP/1.1", `Host: ${host}:${port}`, "Upgrade: websocket", "Connection: Upgrade",
      "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      ...(origin ? [`Origin: ${origin}`] : []), ...(authorization ? [`Authorization: ${authorization}`] : []),
      "", "",
    ].join("\r\n")));
    let response = "";
    socket.on("data", chunk => {
      response += chunk.toString();
      if (!response.includes("\r\n")) return;
      const status = /^HTTP\/1\.1 (\d{3})/.exec(response)?.[1];
      socket.destroy();
      if (!status) reject(new Error("Invalid HTTP upgrade response"));
      else resolve(Number(status));
    });
  });
}

function assertPortClosed(rawPort: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(rawPort, host);
    socket.once("connect", () => {
      socket.destroy();
      reject(new Error(`Private TCP port ${rawPort} is exposed to a Docker peer`));
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") resolve();
      else reject(error);
    });
    socket.setTimeout(3000, () => socket.destroy(new Error("TCP probe timed out")));
  });
}

if (mode === "disabled") {
  await assertPortClosed(port);
} else {
  const password = process.env.CHATGPT_WEB_OPERATOR_PASSWORD;
  assert.ok(password, "Missing fixture password");
  const authorization = `Basic ${Buffer.from(`operator:${password}`).toString("base64")}`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Authorization: "Basic b3BlcmF0b3I6YmFk" } })).status, 401);
  const html = await fetch(url, { headers: { Authorization: authorization } });
  assert.equal(html.status, 200);
  assert.equal(html.headers.get("cache-control"), "no-store");
  assert.match(await html.text(), /noVNC/i);
  const origin = `http://${host}:${port}`;
  assert.equal(await httpUpgradeStatus(origin, undefined), 401);
  assert.equal(await httpUpgradeStatus(origin, "Basic b3BlcmF0b3I6YmFk"), 401);
  assert.equal(await httpUpgradeStatus(undefined, authorization), 403);
  assert.equal(await httpUpgradeStatus("http://different-origin.invalid", authorization), 403);
  assert.equal(await httpUpgradeStatus(`http://${host}:${port}.different-origin.invalid`, authorization), 403);
  await assertPortClosed(15900);
  await assertPortClosed(16080);

  // Authenticate through the browser-facing socket and read the actual VNC server greeting.
  await new Promise<void>((resolve, reject) => {
    const BunWebSocket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;
    const ws = new BunWebSocket(`ws://${host}:${port}/websockify`, {
      protocols: ["binary"], headers: { Origin: origin, Authorization: authorization },
    });
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error("No RFB greeting from operator console"));
    }, 5000);
    ws.binaryType = "arraybuffer";
    ws.addEventListener("message", event => {
      clearTimeout(timeout);
      ws.close();
      if (!Buffer.from(event.data).toString().startsWith("RFB ")) reject(new Error("Invalid RFB greeting"));
      else resolve();
    }, { once: true });
    ws.addEventListener("error", () => {
      clearTimeout(timeout);
      reject(new Error("Operator WebSocket connection failed"));
    }, { once: true });
  });

  // Browser WebSockets cannot attach an Authorization header. Verify the normal
  // browser auth cache carries the same-origin Basic challenge to the socket.
  const browser = await chromium.launch({
    executablePath: "/app/deploy/chromium.sh", headless: true, timeout: 20_000,
  });
  try {
    const context = await browser.newContext({
      httpCredentials: { username: "operator", password, origin },
    });
    const page = await context.newPage();
    assert.equal((await page.goto(url, { timeout: 10_000 }))?.status(), 200);
    const greeting = await page.evaluate(() => new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/websockify`, "binary");
      ws.binaryType = "arraybuffer";
      const timeout = setTimeout(() => { ws.close(); reject(new Error("Browser greeting timed out")); }, 5000);
      ws.addEventListener("message", event => {
        clearTimeout(timeout);
        ws.close();
        resolve(new TextDecoder().decode(event.data));
      }, { once: true });
      ws.addEventListener("error", () => {
        clearTimeout(timeout);
        reject(new Error("Browser WebSocket authentication failed"));
      }, { once: true });
    }));
    assert.match(greeting, /^RFB /);
  } finally {
    await browser.close();
  }
}
console.log("Operator console isolation probe passed.");
