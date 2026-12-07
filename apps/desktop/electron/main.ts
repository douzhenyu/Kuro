import { app, BrowserWindow, shell } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerIpcHandlers } from "./ipc";
import { DaemonSupervisor } from "./supervisor";

/**
 * The thin Electron shell (`control-plane.md` §8.1).
 *
 * Responsibilities, all of them: one window, one single-instance lock, the four
 * whitelisted IPC channels, and the supervised Daemon's lifetime. No business
 * logic lives here — the Daemon owns state and the renderer owns the Workbench.
 */

const shellDir = path.dirname(fileURLToPath(import.meta.url));
const supervisor = new DaemonSupervisor();
let mainWindow: BrowserWindow | null = null;
let quitRequested = false;

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    title: "Kuro",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    backgroundColor: "#ffffff",
    webPreferences: {
      preload: path.join(shellDir, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  // External links leave the app; the Workbench itself never navigates away.
  window.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  const rendererUrl = process.env.KURO_RENDERER_URL;
  if (rendererUrl !== undefined && rendererUrl.trim().length > 0) {
    void window.loadURL(rendererUrl.trim());
  } else {
    void window.loadFile(path.join(shellDir, "..", "dist", "index.html"));
  }

  window.on("closed", () => {
    if (mainWindow === window) mainWindow = null;
  });
  return window;
}

function focusMainWindow(): void {
  if (mainWindow === null) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", focusMainWindow);

  app.whenReady().then(async () => {
    registerIpcHandlers(supervisor);
    try {
      await supervisor.start();
    } catch (error) {
      // Critical: the window STILL opens. `kuro:daemon-status` carries the
      // failure, so the renderer shows a ShellErrorBanner instead of a blank app.
      console.error(
        "Kuro shell could not start its Daemon:",
        error instanceof Error ? error.message : String(error),
      );
    }
    mainWindow = createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
      else focusMainWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", (event) => {
    if (quitRequested) return;
    quitRequested = true;
    event.preventDefault();
    void supervisor.stop().finally(() => app.quit());
  });
}
