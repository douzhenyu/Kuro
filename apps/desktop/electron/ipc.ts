import { dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { realpathSync } from "node:fs";
import { realpath, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { DaemonSupervisor } from "./supervisor";

/**
 * The minimal native bridge (`control-plane.md` §8.1).
 *
 * Exactly four whitelisted channels exist. Nothing here holds business logic:
 * the Daemon owns state, and the renderer owns the Workbench. This keeps the
 * Electron main process a thin shell that can never be used as a back door to
 * SQLite, Git, or a Harness CLI.
 */
export const IPC_CHANNELS = {
  daemonConnection: "kuro:daemon-connection",
  daemonStatus: "kuro:daemon-status",
  selectDirectory: "kuro:select-directory",
  openPath: "kuro:open-path",
} as const;

/** Basenames that make up the Daemon's runtime store (never reveal them). */
const RUNTIME_STORE_FILES = [
  "state.db",
  "state.db-wal",
  "state.db-shm",
  "state.db-journal",
  "control.token",
] as const;

function canonical(candidate: string): string {
  try {
    return realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

function isRuntimeStoreFile(candidate: string, stateDbPath: string | null): boolean {
  const directories = new Set<string>([path.join(homedir(), ".kuro")]);
  if (stateDbPath !== null) directories.add(path.dirname(stateDbPath));
  const target = canonical(candidate);
  for (const directory of directories) {
    const canonicalDirectory = canonical(directory);
    for (const name of RUNTIME_STORE_FILES) {
      if (target === path.join(canonicalDirectory, name)) return true;
    }
  }
  return false;
}

/**
 * Rejects any IPC sender that is not this window's main frame. A sub-frame, a
 * devtools-console caller, or a destroyed window must never reach the native
 * surface (and with it the in-memory control token).
 */
function requireTrustedSender(
  event: IpcMainInvokeEvent,
  getMainWindow: () => BrowserWindow | null,
): BrowserWindow {
  const window = getMainWindow();
  const frame = event.senderFrame;
  if (window === null || frame === null || frame !== window.webContents.mainFrame) {
    throw new Error("Unauthorized IPC caller");
  }
  return window;
}

export function registerIpcHandlers(
  supervisor: DaemonSupervisor,
  getMainWindow: () => BrowserWindow | null,
): void {
  ipcMain.handle(IPC_CHANNELS.daemonConnection, (event) => {
    requireTrustedSender(event, getMainWindow);
    return supervisor.getConnection();
  });

  ipcMain.handle(IPC_CHANNELS.daemonStatus, (event) => {
    requireTrustedSender(event, getMainWindow);
    return supervisor.getStatus();
  });

  // One dialog at a time: a second click reuses the in-flight picker instead of
  // stacking native dialogs the user cannot dismiss cleanly.
  let directoryDialog: Promise<string | null> | null = null;
  ipcMain.handle(IPC_CHANNELS.selectDirectory, (event) => {
    const window = requireTrustedSender(event, getMainWindow);
    if (directoryDialog !== null) return directoryDialog;
    let pending: Promise<string | null>;
    pending = dialog
      .showOpenDialog(window, { properties: ["openDirectory"] })
      .then((result) => (result.canceled ? null : (result.filePaths[0] ?? null)))
      .finally(() => {
        if (directoryDialog === pending) directoryDialog = null;
      });
    directoryDialog = pending;
    return pending;
  });

  ipcMain.handle(IPC_CHANNELS.openPath, async (event, targetPath: unknown) => {
    requireTrustedSender(event, getMainWindow);
    if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
      return "A non-empty path is required";
    }
    if (!path.isAbsolute(targetPath)) {
      return "Only absolute paths may be opened";
    }
    let resolved: string;
    try {
      resolved = await realpath(targetPath);
    } catch {
      return `Path does not exist: ${targetPath}`;
    }
    const stateDbPath = supervisor.getConnection()?.stateDbPath ?? null;
    if (isRuntimeStoreFile(resolved, stateDbPath)) {
      return "The Kuro runtime store is not exposed to the renderer";
    }
    let info;
    try {
      info = await lstat(resolved);
    } catch {
      return `Path does not exist: ${targetPath}`;
    }
    // A directory opens in the OS file manager. A FILE is only ever REVEALED:
    // `shell.openPath` on a file would execute a `.app`, `.sh`, or `.command`,
    // turning a "show me this path" action into arbitrary code execution.
    if (info.isDirectory()) return shell.openPath(resolved);
    if (info.isFile()) {
      shell.showItemInFolder(resolved);
      return "";
    }
    return "Path is not a regular file or directory";
  });
}
