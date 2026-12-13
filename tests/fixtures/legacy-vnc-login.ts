// Never used by the runtime. This synthetic, no-network Docker smoke consumes
// only its own randomly generated VNC authentication file; never print its contents.
import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
const file = process.env.VNC_PASSFILE;
const expected = process.env.LEGACY_VNC_FIXTURE_HASH;
if (!process.argv.includes("--login") || !file || !expected?.match(/^[a-f0-9]{64}$/) || process.env.VNC_PASSWORD !== undefined) {
  throw new Error("Invalid synthetic login fixture setup.");
}
const info = lstatSync(file);
if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600 || info.size !== 8) {
  throw new Error("Legacy VNC authentication file is not private or has an invalid format.");
}
const result = Bun.spawnSync(["x11vnc", "-showrfbauth", file], { stdout: "pipe", stderr: "pipe" });
const value = result.stdout.toString().match(/^rfbDecryptPasswdFromFile pass: ([0-9a-f]{8})$/m)?.[1];
if (result.exitCode !== 0 || !value || createHash("sha256").update(value).digest("hex") !== expected) {
  throw new Error("Legacy VNC authentication did not round-trip the disposable fixture.");
}
console.log("Legacy VNC auth fixture passed (private file, correct password, no password environment).");
