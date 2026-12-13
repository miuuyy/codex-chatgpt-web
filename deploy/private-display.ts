// The X server and its wrapper must never inherit the authenticated service's environment.
import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";

function exitOf(proc: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    proc.once("error", reject);
    proc.once("exit", (code, signal) => resolve(code ?? (signal === "SIGTERM" ? 143 : 1)));
  });
}

function delay(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout>;
  const promise = new Promise<void>(resolve => { timer = setTimeout(resolve, ms); timer.unref(); });
  return { promise, cancel: () => clearTimeout(timer) };
}

async function readDisplay(stream: Readable): Promise<{ DISPLAY: string; XAUTHORITY: string }> {
  let record = "";
  // Only the display number and a private cookie *path* travel in this direction; no secrets go to Xvfb.
  for await (const bytes of stream) {
    record += bytes.toString("utf8");
    if (record.length > 4096) break;
    if (!record.endsWith("\n")) continue;
    const [display, auth, extra] = record.split("\n");
    if (!/^:\d+$/.test(display) || !/^\/tmp\/[^\r\n]+$/.test(auth) || extra !== "" || record.split("\n").length !== 3) break;
    return { DISPLAY: display, XAUTHORITY: auth };
  }
  throw new Error("Invalid private display readiness record.");
}

async function reap(child: ChildProcess, exited: Promise<number>, requestStop: () => void): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  requestStop();
  const timer = delay(3000);
  try { await Promise.race([exited, timer.promise]); } finally { timer.cancel(); }
  if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
}

export async function runPrivateDisplay(command: string[], xvfbRun = "/usr/bin/xvfb-run", appEnv = process.env): Promise<number> {
  if (!command.length) throw new Error("Private display requires a service command.");
  // xvfb-run owns the Xauthority cookie and selects a free display. It and all its
  // children get only these three values. No credential files/FDs are passed to them.
  const display = spawn(xvfbRun, ["-a", "-s", "-screen 0 1440x1000x24 -nolisten tcp",
    "/bin/sh", "-eu", "-c", 'printf "%s\\n%s\\n" "$DISPLAY" "$XAUTHORITY"; exec cat >/dev/null'], {
    env: { HOME: "/tmp", LANG: "C", PATH: "/usr/local/bin:/usr/bin:/bin" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const displayExit = exitOf(display);
  let app: ChildProcess | undefined;
  let appExit: Promise<number> | undefined;
  let signal!: (code: number) => void;
  const stopped = new Promise<number>(resolve => { signal = resolve; });
  const onTerm = () => signal(143), onInt = () => signal(130);
  process.on("SIGTERM", onTerm); process.on("SIGINT", onInt);
  const timeout = delay(15000);
  try {
    const state = await Promise.race([
      readDisplay(display.stdout!), stopped,
      displayExit.then(() => { throw new Error("Private display exited before startup."); }),
      timeout.promise.then(() => { throw new Error("Private display startup timed out."); }),
    ]);
    if (typeof state === "number") return state;
    timeout.cancel();
    app = spawn(command[0], command.slice(1), { env: { ...appEnv, ...state }, stdio: "inherit" });
    appExit = exitOf(app);
    return await Promise.race([appExit, stopped, displayExit.then(() => {
      throw new Error("Private display exited while the service was running.");
    })]);
  } finally {
    timeout.cancel();
    try {
      if (app && appExit) { const current = app; await reap(current, appExit, () => current.kill("SIGTERM")); }
    } finally {
      try {
        // EOF ends the harmless "cat", allowing xvfb-run to clean up Xvfb and its private cookie.
        await reap(display, displayExit, () => display.stdin!.end());
      } finally {
        process.off("SIGTERM", onTerm); process.off("SIGINT", onInt);
      }
    }
  }
}

if (import.meta.main) {
  try { process.exitCode = await runPrivateDisplay(process.argv.slice(2)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
