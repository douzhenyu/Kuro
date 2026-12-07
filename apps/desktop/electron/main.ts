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
const indexHtml = path.join(shellDir, "..", "dist", "index.html");
const supervisor = new DaemonSupervisor();
let mainWindow: BrowserWindow | null = null;
let quitRequested = false;

/**
 * The one renderer URL a development shell may load: an `http:` page on a
 * LITERAL loopback host. It is ignored in a packaged app and refused for any
 * other scheme or host, so `KURO_RENDERER_URL` can never point the renderer (and
 * the control token it receives over IPC) at a remote page.
 */
function trustedRendererUrl(raw: string | undefined): string | null {
  if (app.isPackaged) return null;
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:") return null;
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname !== "localhost" &&
    hostname !== "127.0.0.1" &&
    hostname !== "[::1]"
  ) {
    return null;
  }
  return parsed.toString();
}

/** True only for the trusted dev renderer origin or the bundled `index.html`. */
function isTrustedNavigation(targetUrl: string, rendererUrl: string | null): boolean {
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return false;
  }
  if (rendererUrl !== null) {
    try {
      return target.origin === new URL(rendererUrl).origin;
    } catch {
      return false;
    }
  }
  if (target.protocol !== "file:") return false;
  try {
    return path.resolve(fileURLToPath(target)) === path.resolve(indexHtml);
  } catch {
    return false;
  }
}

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

  const rendererUrl = trustedRendererUrl(process.env.KURO_RENDERER_URL);

  // External links leave the app; the Workbench itself never navigates away.
  // Only web schemes reach the OS: a `file:`, `javascript:`, or custom-scheme
  // handler must never be launched by a page.
  window.webContents.setWindowOpenHandler(({ url }) => {
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    if (parsed !== null && (parsed.protocol === "https:" || parsed.protocol === "http:")) {
      void shell.openExternal(parsed.toString());
    }
    return { action: "deny" };
  });

  // A compromised or redirected renderer cannot navigate the main frame away
  // from the trusted dev origin (or the bundled app).
  window.webContents.on("will-navigate", (event, targetUrl) => {
    if (!isTrustedNavigation(targetUrl, rendererUrl)) event.preventDefault();
  });

  if (rendererUrl !== null) {
    void window.loadURL(rendererUrl);
  } else {
    void window.loadFile(indexHtml);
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
    registerIpcHandlers(supervisor, () => mainWindow);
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
