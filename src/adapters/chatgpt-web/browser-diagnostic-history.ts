import { chmodSync, mkdirSync } from "node:fs";
import { lstat, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "../../config";

const RECENT_LIMIT = 10;
const FAILURE_RETENTION_MS = 3 * 24 * 60 * 60_000;
const FINISHED_CAPTURE_BUDGET_BYTES = 100 * 1024 * 1024;
const STATE_FILE = ".trace-state";

function ownerIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    // Lack of permission is not proof that another helper has stopped.
    throw error;
  }
}

/** Keep three days of failures within 100 MB, ahead of recent successes; never prune a live capture. */
export async function pruneBrowserDiagnosticHistory(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  const traces: Array<{ path: string; failed: boolean; modifiedAt: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[A-Za-z0-9_-]{6,137}$/.test(entry.name)) continue;
    const path = join(root, entry.name);
    try {
      let state: { status: "active" | "completed" | "failed"; pid: number } | undefined;
      try {
        state = JSON.parse(await readFile(join(path, STATE_FILE), "utf8"));
        if (!state || !["active", "completed", "failed"].includes(state.status)
          || !Number.isSafeInteger(state.pid) || state.pid <= 0) {
          throw new Error("Invalid browser diagnostic lifecycle state");
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (state?.status === "active" && ownerIsAlive(state.pid)) continue;
      const modifiedAt = (await lstat(path)).mtimeMs;
      let failed: boolean;
      if (state) failed = state.status !== "completed";
      else {
        const files = await readdir(path);
        // Another helper may be between mkdir and the atomic lifecycle marker.
        if (files.includes(STATE_FILE) || (!files.some(name => /^\d+-.*\.json$/.test(name))
          && modifiedAt >= Date.now() - FAILURE_RETENTION_MS)) continue;
        failed = files.some(name => /^\d+-(?:turn|connector-verification)-failed\.json$/.test(name));
      }
      traces.push({ path, failed, modifiedAt });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  traces.sort((left, right) => right.modifiedAt - left.modifiedAt || left.path.localeCompare(right.path));
  const cutoff = Date.now() - FAILURE_RETENTION_MS;
  const candidates = [
    ...traces.filter(trace => trace.failed && trace.modifiedAt >= cutoff),
    ...traces.filter(trace => !trace.failed).slice(0, RECENT_LIMIT),
  ];
  const keep = new Set<string>();
  let remainingBytes = FINISHED_CAPTURE_BUDGET_BYTES;
  for (const trace of candidates) {
    try {
      // Captures contain flat checkpoint files. Ignore symlinks and never follow
      // them into other directories when measuring the finished-history budget.
      let bytes = 0;
      for (const entry of await readdir(trace.path, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const file = await lstat(join(trace.path, entry.name));
        if (file.isFile()) bytes += file.size;
        if (bytes > remainingBytes) break;
      }
      if (bytes > remainingBytes) continue;
      keep.add(trace.path);
      remainingBytes -= bytes;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  for (const trace of traces) {
    if (!keep.has(trace.path)) await rm(trace.path, { recursive: true, force: true });
  }
}

/** Coalesce same-tick completions. A finish during an active scan requests one follow-up. */
export function createDiagnosticPruneScheduler(prune: (root: string) => Promise<void>) {
  const pending = new Map<string, { dirty: boolean; result: Promise<void> }>();
  return (root: string): Promise<void> => {
    const previous = pending.get(root);
    if (previous) {
      previous.dirty = true;
      return previous.result;
    }
    const job = { dirty: true, result: Promise.resolve() };
    pending.set(root, job);
    job.result = (async () => {
      try {
        await new Promise<void>(resolve => setImmediate(resolve));
        do {
          job.dirty = false;
          await prune(root);
        } while (job.dirty);
      } finally {
        pending.delete(root);
      }
    })();
    return job.result;
  };
}

const schedulePrune = createDiagnosticPruneScheduler(pruneBrowserDiagnosticHistory);

export class BrowserDiagnosticHistory {
  private initialized = false;

  constructor(readonly root: string, readonly directory: string) {}

  start(): void {
    if (this.initialized) return;
    for (const directory of [this.root, this.directory]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      try { chmodSync(directory, 0o700); } catch { /* Windows uses installer ACLs. */ }
    }
    atomicWriteFile(join(this.directory, STATE_FILE), JSON.stringify({ status: "active", pid: process.pid }));
    this.initialized = true;
  }

  async finish(status: "completed" | "failed"): Promise<void> {
    if (!this.initialized) return;
    atomicWriteFile(join(this.directory, STATE_FILE), JSON.stringify({ status, pid: process.pid }));
    await schedulePrune(this.root);
  }
}
