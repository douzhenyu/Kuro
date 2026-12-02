/**
 * The Desktop ↔ native-shell bridge (ADR-0002, ADR-0014).
 *
 * In a browser (`pnpm dev`) there is no native shell and this bridge is inert:
 * the Workbench talks to the Daemon through the Vite pass-through proxy exactly
 * as before. Inside the Tauri shell it asks the Rust side where the supervised
 * Daemon is listening and receives the human control token, which is held in
 * memory for the session only — never written to `localStorage`, a URL, or a log.
 *
 * Nothing here throws into the app: a shell that cannot provide a connection
 * falls back to the default local Daemon URL so the Workbench can still explain
 * the problem instead of showing a blank window.
 */

export interface HostDaemonConnection {
  url: string;
  /** In-memory only. Never persisted, never logged, never placed in a URL. */
  controlToken: string;
  pid: number;
  homeRepoPath: string;
  stateDbPath: string;
}

export interface HostDaemonStatus {
  running: boolean;
  pid: number | null;
  url: string | null;
  /** Why the shell could not start the Daemon, when that happened. */
  error: string | null;
}

export interface KuroHostBridge {
  readonly kind: "tauri" | "browser";
  /**
   * The supervised Daemon's connection details, or `null` when there is no host
   * shell (browser development) or it could not provide one.
   */
  connect(): Promise<HostDaemonConnection | null>;
  /** Liveness of the supervised Daemon, or `null` outside the shell. */
  status(): Promise<HostDaemonStatus | null>;
  /**
   * The most recent failure the shell reported (or `null`). The Workbench shows
   * it verbatim, so a packaged app that could not start its Daemon explains why
   * instead of looking merely empty.
   */
  lastError(): string | null;
}

/** The exact IPC command names the Rust side registers. */
export const DAEMON_CONNECTION_COMMAND = "daemon_connection";
export const DAEMON_STATUS_COMMAND = "daemon_status";

type InvokeFn = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export interface HostBridgeOptions {
  /** Replaces the real Tauri `invoke` (tests, or an embedding host). */
  invoke?: InvokeFn;
  /** Forces a shell/browser decision; defaults to real detection. */
  isShell?: () => boolean;
  /** Diagnostics sink; defaults to `console.warn`. */
  warn?: (message: string) => void;
}

/**
 * True when the page really runs inside a Tauri webview. `__TAURI_INTERNALS__`
 * is injected by the runtime itself, so a plain browser can never fake it by
 * accident (and a browser dev session never attempts an IPC call).
 */
export function detectTauriShell(): boolean {
  const scope = globalThis as {
    __TAURI_INTERNALS__?: { invoke?: unknown };
  };
  return typeof scope.__TAURI_INTERNALS__ === "object" &&
    scope.__TAURI_INTERNALS__ !== null;
}

async function defaultInvoke<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  // Imported lazily so a browser bundle (and Node tests) never touch the Tauri
  // API unless a real shell is present.
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(command, args);
}

/**
 * Literal loopback only. `localhost` is deliberately refused: it resolves through
 * the name resolver, which can be pointed at a non-loopback address, so a host
 * shell could otherwise hand the human control token to another machine.
 */
function isLoopbackHttpUrl(value: string): boolean {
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
 * connection must never become the base URL for every Workbench request, and a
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
  if (!isLoopbackHttpUrl(url) || controlToken.length === 0) return null;
  return {
    url,
    controlToken,
    pid: typeof record.pid === "number" ? record.pid : 0,
    homeRepoPath:
      typeof record.homeRepoPath === "string" ? record.homeRepoPath : "",
    stateDbPath: typeof record.stateDbPath === "string" ? record.stateDbPath : "",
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

/**
 * Resolves the host bridge for this page. In browser development it is a
 * deliberate no-op, which is what keeps `pnpm dev` and headless Daemon mode
 * completely independent of Tauri.
 */
export function resolveHostBridge(
  options: HostBridgeOptions = {},
): KuroHostBridge {
  const isShell = options.isShell ?? detectTauriShell;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  if (!isShell()) {
    return {
      kind: "browser",
      async connect() {
        return null;
      },
      async status() {
        return null;
      },
      lastError() {
        return null;
      },
    };
  }

  const invoke: InvokeFn = options.invoke ?? defaultInvoke;
  let lastError: string | null = null;

  const message = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

  return {
    kind: "tauri",
    async connect() {
      try {
        const raw = await invoke<unknown>(DAEMON_CONNECTION_COMMAND);
        const connection = validateHostConnection(raw);
        if (connection === null) {
          lastError =
            "the Kuro shell returned unusable Daemon connection details";
          warn(
            "Kuro shell returned an unusable Daemon connection; falling back to the default local Daemon URL",
          );
        }
        return connection;
      } catch (error) {
        lastError = message(error);
        warn(
          `Kuro shell could not provide the Daemon connection: ${message(error)}`,
        );
        return null;
      }
    },
    async status() {
      try {
        return normaliseStatus(await invoke<unknown>(DAEMON_STATUS_COMMAND));
      } catch (error) {
        lastError ??= message(error);
        return null;
      }
    },
    lastError() {
      return lastError;
    },
  };
}
