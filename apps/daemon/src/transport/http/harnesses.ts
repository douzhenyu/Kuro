import type { Hono } from "hono";
import type { TransportDeps } from "../deps.ts";

/**
 * Health and Harness discovery (`control-plane.md` §6.1).
 *
 * `/health` is the shell's liveness probe and the event cursor a reconnecting
 * client resumes from; `/api/harnesses` is the Harness picker's data source.
 */
export function registerHarnessRoutes(app: Hono, deps: TransportDeps): void {
  app.get("/health", (c) =>
    c.json({
      status: "ok" as const,
      stateDbPath: deps.stateDbPath,
      latestSeq: deps.eventLog.latestSeq(),
    }),
  );

  app.get("/api/harnesses", (c) => c.json({ harnesses: [...deps.descriptors] }));
}
