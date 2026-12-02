import { createDaemon, type KuroDaemon } from "./daemon.ts";
import {
  SupervisionArgumentError,
  installParentWatchdog,
  parseSupervisionOptions,
  publishReadyHandshake,
  removeReadyHandshake,
  type ParentWatchdog,
  type SupervisionOptions,
} from "./supervision.ts";

export interface DaemonMainOptions {
  /** Overrides how the Daemon is built (`main.ts` uses the real boot). */
  createDaemon?: () => Promise<KuroDaemon>;
  /** Defaults to `process.argv.slice(2)`. */
  argv?: readonly string[];
  /** Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * The shared Daemon process body (ADR-0002, ADR-0014).
 *
 * `main.ts` runs this with the real `createDaemon`, while lifecycle tests run it
 * with an injected Harness adapter so they can drive a REAL spawned child
 * process through the exact same supervision, handshake, and teardown path the
 * Desktop sidecar uses. Nothing here is Tauri-specific: every probe is opt-in,
 * so a standalone headless Daemon keeps working with stdin closed or
 * `/dev/null`.
 */
export async function runDaemonMain(
  options: DaemonMainOptions = {},
): Promise<void> {
  const supervision: SupervisionOptions = (() => {
    try {
      return parseSupervisionOptions(
        options.argv ?? process.argv.slice(2),
        options.env ?? process.env,
      );
    } catch (error) {
      // A supervision flag typo must fail loudly: silently disabling the orphan
      // protection the shell asked for is worse than refusing to start.
      console.error(
        error instanceof SupervisionArgumentError
          ? `Kuro Daemon: ${error.message}`
          : error,
      );
      process.exit(2);
    }
  })();

  const daemon = await (options.createDaemon ?? (() => createDaemon()))();
  const address = await daemon.start();

  // Declared before the signal handlers so a signal that arrives the instant
  // they are installed can always call `stop()` (a later `let` would be in its
  // temporal dead zone and turn a graceful shutdown into a crash).
  let watchdog: ParentWatchdog = {
    armed: false,
    stop: () => {
      // Replaced below once the ready handshake is published.
    },
  };
  let shuttingDown = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Disarm first: a watchdog that fires again during teardown would re-enter
    // `shutdown` and could race the store closing.
    watchdog.stop();
    console.log(`\n${reason}; stopping Kuro Daemon…`);
    // Retract the handshake BEFORE the listener goes away, so a shell that reads
    // it can never be pointed at a Daemon that is already decommissioned. A
    // retraction failure is reported but must never skip the Daemon teardown.
    if (supervision.readyFile !== null) {
      await removeReadyHandshake(supervision.readyFile).catch((error: unknown) => {
        console.warn(
          `Kuro Daemon: could not retract the ready handshake: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }
    // `daemon.stop()` aborts and drains every Leader turn, Worker Run, and child
    // Harness process group, then releases the runtime store. Exiting without it
    // would leave Harness children running under a re-parented process.
    await daemon.stop();
    process.exit(0);
  };

  // The signal handlers are installed BEFORE the ready handshake is published:
  // the handshake is the shell's cue that the Daemon is fully managed, so a
  // signal arriving the instant it appears must already run graceful teardown
  // instead of falling back to the OS default and orphaning Harness children.
  process.on("SIGINT", () => void shutdown("Received SIGINT"));
  process.on("SIGTERM", () => void shutdown("Received SIGTERM"));
  // A closing terminal (or a shell that hangs up) must tear down child Harnesses
  // just like an explicit signal does.
  process.on("SIGHUP", () => void shutdown("Received SIGHUP"));

  // The startup banner is written BEFORE the ready handshake is published, so any
  // process that waits for the handshake to appear can rely on the banner
  // already being in its stdout pipe. Publishing first made a test (or a shell)
  // that reads stdout immediately after readiness race an empty buffer.
  console.log(
    [
      `Kuro Daemon listening on ${address.url}`,
      `Home Repo: ${daemon.paths.homeRepoPath}`,
      `Runtime store: ${daemon.paths.stateDbPath}`,
      // Only the FILE is printed: the token itself must never reach stdout logs.
      `Control token file: ${daemon.paths.controlTokenPath}`,
      `Harnesses: ${daemon.descriptors
        .map(
          (descriptor) =>
            `${descriptor.id}${descriptor.installed ? `@${descriptor.version ?? "unknown"}` : " (not installed)"}`,
        )
        .join(", ")}`,
      `Recovered in-flight state: ${daemon.recovery.missions} mission(s), ${daemon.recovery.tasks} task(s), ${daemon.recovery.workerRuns} Worker Run(s)`,
      `Daemon pid: ${process.pid}`,
    ].join("\n"),
  );

  if (supervision.readyFile !== null) {
    try {
      await publishReadyHandshake(supervision.readyFile, {
        version: 1,
        pid: process.pid,
        url: address.url,
        host: address.host,
        port: address.port,
        homeRepoPath: daemon.paths.homeRepoPath,
        stateDbPath: daemon.paths.stateDbPath,
        // The FILE, never the token: the shell reads it as a trusted local client.
        controlTokenPath: daemon.paths.controlTokenPath,
      });
    } catch (error) {
      // A shell that never receives the handshake cannot connect, so a failed
      // publication is fatal: tear the Daemon down instead of listening forever.
      console.error(
        `Kuro Daemon: could not publish the ready handshake at ${supervision.readyFile}`,
        error,
      );
      await daemon.stop();
      process.exit(1);
    }
    // A shutdown that raced the publication must not leave a handshake pointing
    // at a decommissioned listener.
    if (shuttingDown) {
      await removeReadyHandshake(supervision.readyFile).catch(() => {
        // Shutdown is already under way; the retraction is best effort.
      });
    }
  }

  watchdog = installParentWatchdog(supervision, {
    onParentGone: (reason) => void shutdown(reason),
  });
  // The probes armed above may have fired synchronously on an already-closed
  // stdin; in that case the shutdown above is already draining this Daemon.
  if (shuttingDown) watchdog.stop();

}
