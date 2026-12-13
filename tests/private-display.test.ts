import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPrivateDisplay } from "../deploy/private-display";

it.skipIf(process.platform === "win32")("separates display and service environments, preserving operator credentials only for the trusted service", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-x-fixture-"));
  try {
    const stub = join(dir, "fixture-xvfb");
    writeFileSync(stub, '#!/bin/sh\nset -eu\n[ -z "${CHATGPT_WEB_COMPAT_TOKEN+x}" ] && [ -z "${CHATGPT_WEB_OPERATOR_PASSWORD+x}" ] || exit 10\n[ "$HOME" = /tmp ] || exit 11\nprintf ":123\\n/tmp/fixture-Xauthority\\n"\nexec cat >/dev/null\n', { mode: 0o700 });
    const code = await runPrivateDisplay(["/bin/sh", "-ec",
      '[ "$DISPLAY" = :123 ] && [ "$XAUTHORITY" = /tmp/fixture-Xauthority ] && [ "$CHATGPT_WEB_COMPAT_TOKEN" = "fixture-one" ] && [ "$CHATGPT_WEB_OPERATOR_PASSWORD" = "fixture-two" ]'],
      stub, { CHATGPT_WEB_COMPAT_TOKEN: "fixture-one", CHATGPT_WEB_OPERATOR_PASSWORD: "fixture-two" });
    expect(code).toBe(0);
    writeFileSync(stub, '#!/bin/sh\nprintf "oops\\n/tmp/invalid\\n"\n');
    await expect(runPrivateDisplay(["/bin/sh", "-c", "exit 0"], stub)).rejects.toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
