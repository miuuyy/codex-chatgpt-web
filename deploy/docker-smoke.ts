import { chromium } from "playwright-core";

// Exercise the same Chromium binary and X display used by Docker, without
// opening a real account or relying on the ChatGPT UI.
const browser = await chromium.launch({
  executablePath: "/app/deploy/chromium.sh", headless: false, timeout: 25_000,
});
try {
  const page = await browser.newPage();
  await page.goto("data:text/html,<title>bridge browser smoke</title>", { timeout: 10_000 });
  if (await page.title() !== "bridge browser smoke") throw new Error("Chromium did not load the fixture");
} finally {
  await browser.close();
}
console.log("Chromium opened the local fixture and shut down successfully.");
