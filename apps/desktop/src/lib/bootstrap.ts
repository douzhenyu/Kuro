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
export async function bootstrapKuroApi(
  options: {
    bridge?: KuroHostBridge;
    createClient?: typeof createKuroApiClient;
  } = {},
): Promise<{ api: KuroApiClient; connection: HostDaemonConnection | null }> {
  const bridge = options.bridge ?? resolveHostBridge();
  const createClient = options.createClient ?? createKuroApiClient;
  const connection = await bridge.connect();
  if (connection === null) {
    // Browser development, or a shell that could not start its Daemon: keep the
    // app usable and let its own error surface explain the failure.
    const api = createClient({ baseUrl: resolveDaemonBaseUrl() });
    return { api, connection: null };
  }
  const api = createClient({
    baseUrl: connection.url,
    controlToken: connection.controlToken,
  });
  return { api, connection };
}
