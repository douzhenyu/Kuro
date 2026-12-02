import {
  createKuroApiClient,
  resolveDaemonBaseUrl,
  type KuroApiClient,
} from "./api";
import {
  resolveHostBridge,
  type HostDaemonConnection,
  type KuroHostBridge,
} from "./hostBridge";

/**
 * Builds the Workbench's one API client for this session (ADR-0002, ADR-0014).
 *
 * Inside the Tauri shell the supervised Daemon supplies its URL and the human
 * control token; in a browser the client keeps the established default (the Vite
 * proxy in dev, `127.0.0.1:4317` in a preview build) and the user unlocks control
 * in-session if an action needs it. The token lives only in the client closure.
 */
export interface BootstrapResult {
  api: KuroApiClient;
  connection: HostDaemonConnection | null;
  /**
   * The native shell's own startup error, when it failed to supervise a Daemon.
   * Surfaced in the UI instead of silently falling back to the default URL: a
   * packaged app has no separate Daemon a developer can start by hand.
   */
  shellError: string | null;
}

export async function bootstrapKuroApi(
  options: {
    bridge?: KuroHostBridge;
    createClient?: typeof createKuroApiClient;
  } = {},
): Promise<BootstrapResult> {
  const bridge = options.bridge ?? resolveHostBridge();
  const createClient = options.createClient ?? createKuroApiClient;

  let connection: HostDaemonConnection | null = null;
  let shellError: string | null = null;
  try {
    connection = await bridge.connect();
    if (connection === null && bridge.kind === "tauri") {
      const status = await bridge.status().catch(() => null);
      // The shell's own startup error is authoritative; the bridge's last
      // failure explains a broken IPC layer when there is no status at all.
      shellError =
        status?.error ??
        bridge.lastError() ??
        "the Kuro shell could not start its local Daemon; no connection details were provided";
    }
  } catch (error) {
    // A broken host bridge must never prevent the Workbench from rendering.
    if (bridge.kind === "tauri") {
      shellError =
        error instanceof Error ? error.message : String(error);
    }
  }

  if (connection === null) {
    // Browser development, or a shell that could not start its Daemon: keep the
    // app usable (and report the shell error) instead of rendering nothing.
    const api = createClient({ baseUrl: resolveDaemonBaseUrl() });
    return { api, connection: null, shellError };
  }
  const api = createClient({
    baseUrl: connection.url,
    controlToken: connection.controlToken,
  });
  return { api, connection, shellError: null };
}
