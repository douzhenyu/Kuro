import { createDaemon } from "./daemon.ts";

const daemon = await createDaemon();
const address = await daemon.start();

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
  ].join("\n"),
);

let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nReceived ${signal}; stopping Kuro Daemon…`);
  await daemon.stop();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
