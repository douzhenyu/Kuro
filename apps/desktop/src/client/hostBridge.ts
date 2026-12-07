/**
 * The Desktop ↔ Electron bridge (`control-plane.md` §8.1).
 *
 * Inside the Electron shell the renderer asks the preload bridge for the
 * supervised Daemon's URL and its in-memory control token. In a plain browser
 * (`pnpm dev`) the bridge is a deliberate no-op: the Workbench then talks to
 * the Vite pass-through proxy exactly as a headless developer would.
 *
 * Nothing here throws into the app. A shell that cannot provide a connection
 * degrades to the default local Daemon URL and reports the reason, so a
 * packaged app explains itself instead of rendering an empty window.
 */

export interface HostDaemonConnection {
  url: string;
  /** In-memory only. Never persisted, never logged, never placed in a URL. */
  controlToken: string;
  pid: number;
  stateDbPath: string;
}

export interface HostDaemonStatus {
  running: boolean;
  pid: number | null;
  url: string | null;
  /** Why the shell could not start the Daemon, when that happened. */
  error: string | null;
}

/** The exact API `electron/preload.ts` exposes on `window.kuroDesktop`. */
export interface KuroDesktopGlobal {
  getDaemonConnection(): Promise<unknown>;
  getDaemonStatus(): Promise<unknown>;
  selectDirectory(): Promise<string | null>;
  openPath(path: string): Promise<string>;
}

export interface KuroHostBridge {
  readonly kind: "electron" | "browser";
  /** The supervised Daemon's details, or `null` when there is none. */
  connect(): Promise<HostDaemonConnection | null>;
  /** Shell liveness; `null` outside the shell. */
  status(): Promise<HostDaemonStatus | null>;
  /** Native directory picker; `null` outside the shell or when cancelled. */
  selectDirectory(): Promise<string | null>;
  /** Opens a path with the OS handler; `false` when it could not be opened. */
  openPath(path: string): Promise<boolean>;
  /** The most recent failure the shell reported (or `null`). */
  lastError(): string | null;
}

export interface HostBridgeOptions {
  /** Replaces shell detection (tests, or an embedding host). */
  shell?: KuroDesktopGlobal | null;
  /** Forces a shell/browser decision; defaults to real detection. */
  isShell?: () => boolean;
  /** Diagnostics sink; defaults to `console.warn`. */
  warn?: (message: string) => void;
}

function globalShell(): KuroDesktopGlobal | null {
  const scope = globalThis as { kuroDesktop?: unknown };
  const candidate = scope.kuroDesktop;
  if (typeof candidate !== "object" || candidate === null) return null;
  const record = candidate as Record<string, unknown>;
  if (
    typeof record.getDaemonConnection !== "function" ||
    typeof record.getDaemonStatus !== "function" ||
    typeof record.selectDirectory !== "function" ||
    typeof record.openPath !== "function"
  ) {
    return null;
  }
  return candidate as KuroDesktopGlobal;
}

/**
 * True when the page really runs inside the Electron shell. The preload bridge
 * is injected by the shell itself, so a plain browser can never fake it.
 */
export function detectElectronShell(): boolean {
  return globalShell() !== null;
}

/**
 * Literal loopback only. `localhost` is deliberately refused: it resolves
 * through the name resolver, which can be pointed at a non-loopback address, so
 * a shell could otherwise hand the human control token to another machine.
 */
function isLiteralLoopbackHttpUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "[::1]";
}

/**
 * Validates what the shell handed over before the app trusts it. A malformed
 * connection must never become the base URL for every request, and a
 * non-loopback URL must never receive the human control token.
 */
export function validateHostConnection(
  candidate: unknown,
): HostDaemonConnection | null {
  if (typeof candidate !== "object" || candidate === null) return null;
  const record = candidate as Record<string, unknown>;
  const url = typeof record.url === "string" ? record.url.trim() : "";
  const controlToken =
    typeof record.controlToken === "string" ? record.controlToken.trim() : "";
  if (!isLiteralLoopbackHttpUrl(url) || controlToken.length === 0) return null;
  return {
    url,
    controlToken,
    pid: typeof record.pid === "number" ? record.pid : 0,
    stateDbPath:
      typeof record.stateDbPath === "string" ? record.stateDbPath : "",
  };
}

function normaliseStatus(candidate: unknown): HostDaemonStatus | null {
  if (typeof candidate !== "object" || candidate === null) return null;
  const record = candidate as Record<string, unknown>;
  return {
    running: record.running === true,
    pid: typeof record.pid === "number" ? record.pid : null,
    url: typeof record.url === "string" ? record.url : null,
    error: typeof record.error === "string" ? record.error : null,
  };
}

/** Browser development: no native shell, so every native affordance is inert. */
function browserBridge(): KuroHostBridge {
  return {
    kind: "browser",
    async connect() {
      return null;
    },
    async status() {
      return null;
    },
    async selectDirectory() {
      return null;
    },
    async openPath() {
      return false;
    },
    lastError() {
      return null;
    },
  };
}

/**
 * Resolves the host bridge for this page. In browser development it is a
 * deliberate no-op, which is what keeps `pnpm dev` and headless Daemon mode
 * completely independent of Electron.
 */
export function resolveHostBridge(
  options: HostBridgeOptions = {},
): KuroHostBridge {
  const shell = options.shell ?? globalShell();
  const isShell = options.isShell ?? (() => shell !== null);
  const warn = options.warn ?? ((message: string) => console.warn(message));
  if (!isShell() || shell === null) return browserBridge();

  const message = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);
  let lastError: string | null = null;

  return {
    kind: "electron",
    async connect() {
      try {
        const connection = validateHostConnection(
          await shell.getDaemonConnection(),
        );
        if (connection === null) {
          lastError = "the Kuro shell returned unusable Daemon connection details";
          warn(`Kuro shell returned ${lastError}`);
        }
        return connection;
      } catch (error) {
        lastError = message(error);
        warn(`Kuro shell could not provide the Daemon connection: ${lastError}`);
        return null;
      }
    },
    async status() {
      try {
        return normaliseStatus(await shell.getDaemonStatus());
      } catch (error) {
        lastError ??= message(error);
        return null;
      }
    },
    async selectDirectory() {
      try {
        const picked = await shell.selectDirectory();
        return typeof picked === "string" && picked.length > 0 ? picked : null;
      } catch (error) {
        lastError = message(error);
        return null;
      }
    },
    async openPath(targetPath: string) {
      if (targetPath.trim().length === 0) return false;
      try {
        // An empty error string means the OS accepted the path.
        return (await shell.openPath(targetPath)) === "";
      } catch (error) {
        lastError = message(error);
        return false;
      }
    },
    lastError() {
      return lastError;
    },
  };
}
