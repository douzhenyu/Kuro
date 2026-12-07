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
import { createKuroWsClient, type KuroWsClient } from "./wsClient";

/**
 * Builds the Workbench's one API + realtime client pair for this session
 * (`control-plane.md` §6, §8.2).
 *
 * Inside Electron the supervised Daemon supplies the URL and the in-memory
 * control token; in a browser the client keeps the established default (the
 * Vite proxy in dev, `127.0.0.1:4317` in a preview build) and the user unlocks
 * control in-session when an action needs it. The token lives only in these two
 * closures.
 *
 * A failure here NEVER prevents a render: the caller receives the shell's own
 * startup error and a client pointed at the default URL, so the Workbench can
 * explain the problem instead of showing a blank window.
 */
export interface KuroBootstrapResult {
  bridge: KuroHostBridge;
  api: KuroApiClient;
  ws: KuroWsClient;
  connection: HostDaemonConnection | null;
  /** The Electron shell's own startup error, when it could not boot a Daemon. */
  shellError: string | null;
}

export interface BootstrapOptions {
  bridge?: KuroHostBridge;
  createClient?: typeof createKuroApiClient;
  createWsClient?: typeof createKuroWsClient;
}

const GENERIC_SHELL_ERROR =
  "the Kuro shell could not start its local Daemon; no connection details were provided";

export async function bootstrapKuroClient(
  options: BootstrapOptions = {},
): Promise<KuroBootstrapResult> {
  const bridge = options.bridge ?? resolveHostBridge();
  const createClient = options.createClient ?? createKuroApiClient;
  const createWs = options.createWsClient ?? createKuroWsClient;

  let connection: HostDaemonConnection | null = null;
  let shellError: string | null = null;

  try {
    connection = await bridge.connect();
    if (connection === null && bridge.kind === "electron") {
      const status = await bridge.status().catch(() => null);
      // The shell's own startup error is authoritative; the bridge's last
      // failure explains a broken IPC layer when there is no status at all.
      shellError = status?.error ?? bridge.lastError() ?? GENERIC_SHELL_ERROR;
    }
  } catch (error) {
    // A broken host bridge must never prevent the Workbench from rendering.
    if (bridge.kind === "electron") {
      shellError = error instanceof Error ? error.message : String(error);
    }
  }

  const baseUrl = connection?.url ?? resolveDaemonBaseUrl();
  const api = createClient({
    baseUrl,
    controlToken: connection?.controlToken ?? null,
  });
  const ws = createWs({
    baseUrl: api.baseUrl,
    controlToken: connection?.controlToken ?? null,
  });
  return { bridge, api, ws, connection, shellError };
}
