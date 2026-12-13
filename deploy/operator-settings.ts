/** Do not reinterpret missing/invalid settings as permission to expose the signed-in browser. */
export function dockerBrowserSettings(
  env: Pick<NodeJS.ProcessEnv, string>,
  browserHost: "managed-chrome" | "camofox" = "managed-chrome",
) {
  const flag = (name: string) => {
    const value = env[name] ?? "0";
    if (value !== "0" && value !== "1") throw new Error(`${name} must be 0 or 1`);
    return value === "1";
  };
  const consoleEnabled = flag("CHATGPT_WEB_OPERATOR_CONSOLE");
  const headless = flag("CHATGPT_WEB_HEADLESS");
  if (consoleEnabled && headless && browserHost === "managed-chrome") {
    throw new Error("Operator console requires headed Chromium (CHATGPT_WEB_HEADLESS=0).");
  }
  return { consoleEnabled, headed: browserHost === "camofox" ? true : !headless };
}

export function dockerLoginAction(
  consoleEnabled: boolean, configExists: boolean, stateExists: boolean, stateVerified: boolean,
): "serve" | "bootstrap" | "stop" {
  if (configExists && stateVerified) return "serve";
  // Never replace partial, unreadable, or unverified existing credentials automatically.
  return consoleEnabled && !configExists && !stateExists && !stateVerified ? "bootstrap" : "stop";
}
