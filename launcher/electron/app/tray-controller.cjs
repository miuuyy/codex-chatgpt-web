const path = require("node:path");
const { Menu, nativeImage, Tray } = require("electron");

const NATIVE_COPY = Object.freeze({
  "en": Object.freeze({
    openLauncher: "Open Codex Web GPT",
    quit: "Quit",
    exportDiagnostics: "Export privacy-safe diagnostics",
    cancel: "Cancel",
    remove: "Remove",
    removeTitle: "Remove Codex Web GPT",
    removeMessage: "Remove the ChatGPT Web models from Codex and restore the previous model route?",
    removeDetail: "The launcher's ChatGPT login profile will be preserved. Codex must be restarted once.",
    retry: "Retry",
    startupTitle: "Codex Web GPT could not start",
    startupDetail: "Retry starts the launcher again without changing your saved settings or ChatGPT profile.",
    startupCleanupFailed: "Startup cleanup failed",
    catalogFailure: "Codex reached the launcher, but loading its model catalog failed (HTTP {status}; {reason}). Restart the launcher and review the local launcher log if the problem persists.",
    updateAvailableTitle: "Update available: v{version}",
    updateAvailableBody: "Current version is v{currentVersion}. Open Settings to review release notes and download.",
    updateDownloadedTitle: "Update v{version} ready to install",
    updateDownloadedBody: "SHA-256 verified. Open Settings to install and restart.",
  }),
});

function nativeCopyFor(language) {
  return NATIVE_COPY[language] || NATIVE_COPY.en;
}

class TrayController {
  constructor({ logger, appIconPath, displayName, showMainWindow, requestQuit, platform = process.platform }) {
    this.logger = logger;
    this.appIconPath = appIconPath;
    this.displayName = displayName;
    this.showMainWindow = showMainWindow;
    this.requestQuit = requestQuit;
    this.platform = platform;
    this.tray = null;
  }

  trayImage() {
    if (this.platform !== "darwin") {
      return nativeImage.createFromPath(this.appIconPath).resize({ width: 18, height: 18 });
    }
    const image = nativeImage.createFromPath(path.join(__dirname, "../..", "assets", "trayTemplate.png"));
    if (image.isEmpty()) throw new Error("The macOS menu-bar icon is missing or invalid");
    image.setTemplateImage(true);
    return image;
  }

  create(language) {
    try {
      this.tray = new Tray(this.trayImage());
      this.tray.setToolTip(this.displayName);
      this.updateMenu(language);
      this.tray.on("click", () => this.showMainWindow());
      return true;
    } catch (error) {
      this.tray = null;
      this.logger.warn("launcher.tray_unavailable", {
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  updateMenu(language) {
    if (!this.tray) return;
    const copy = nativeCopyFor(language);
    this.tray.setContextMenu(Menu.buildFromTemplate([
      { label: copy.openLauncher, click: () => this.showMainWindow() },
      { type: "separator" },
      { label: copy.quit, click: () => { void this.requestQuit(); } },
    ]));
  }

  isAvailable() {
    return Boolean(this.tray);
  }
}

module.exports = {
  NATIVE_COPY,
  nativeCopyFor,
  TrayController,
};

