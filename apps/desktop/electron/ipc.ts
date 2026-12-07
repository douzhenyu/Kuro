import { dialog, ipcMain, shell } from "electron";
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

export function registerIpcHandlers(supervisor: DaemonSupervisor): void {
  ipcMain.handle(IPC_CHANNELS.daemonConnection, () => supervisor.getConnection());

  ipcMain.handle(IPC_CHANNELS.daemonStatus, () => supervisor.getStatus());

  ipcMain.handle(IPC_CHANNELS.selectDirectory, async () => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  ipcMain.handle(IPC_CHANNELS.openPath, async (_event, targetPath: unknown) => {
    if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
      return "A non-empty path is required";
    }
    // `shell.openPath` resolves with "" on success and an error message otherwise.
    return shell.openPath(targetPath);
  });
}
