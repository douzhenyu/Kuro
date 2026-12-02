import { runDaemonMain } from "./daemonMain.ts";

/**
 * The headless Daemon entry point (ADR-0002, ADR-0004).
 *
 * - Headless development: `pnpm dev:daemon` (or a bare `node src/main.ts`) boots
 *   the HTTP/SSE control plane, prints its address, and stops on SIGINT/SIGTERM/
 *   SIGHUP. It never requires Tauri and it works with stdin closed or
 *   `/dev/null`, because every supervision probe is opt-in.
 * - Desktop sidecar: the Tauri shell passes `--exit-on-stdin-eof`,
 *   `--parent-pid <pid>`, and `--ready-file <path>` (see `supervision.ts`).
 */
await runDaemonMain();
