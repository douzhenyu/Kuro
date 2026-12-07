import { contextBridge, ipcRenderer } from "electron";

/**
 * The only bridge the renderer ever sees (`control-plane.md` §8.1).
 *
 * `contextIsolation: true` + `sandbox: true` mean the renderer has no Node
 * access at all: it can ask these four questions and nothing else. The control
 * token crosses this boundary once, into renderer memory, and is never written
 * to storage, a URL, or a log.
 */
const kuroDesktop = {
  getDaemonConnection: (): Promise<unknown> =>
    ipcRenderer.invoke("kuro:daemon-connection"),
  getDaemonStatus: (): Promise<unknown> => ipcRenderer.invoke("kuro:daemon-status"),
  selectDirectory: (): Promise<string | null> =>
    ipcRenderer.invoke("kuro:select-directory"),
  openPath: (targetPath: string): Promise<string> =>
    ipcRenderer.invoke("kuro:open-path", targetPath),
};

contextBridge.exposeInMainWorld("kuroDesktop", kuroDesktop);
