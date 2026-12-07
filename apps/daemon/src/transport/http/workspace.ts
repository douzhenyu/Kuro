import type { Hono } from "hono";
import { revertFileInputSchema } from "@kuro/core";
import type { TransportDeps } from "../deps.ts";
import { readJson } from "./support.ts";

/**
 * Code-workspace routes (`control-plane.md` §6.1, §8.2 inspector).
 *
 * Read the live diff, discard one file, or roll the checkout back to a Turn
 * checkpoint. All three answer with the refreshed diff, so the inspector never
 * needs a second round trip.
 */
export function registerWorkspaceRoutes(app: Hono, deps: TransportDeps): void {
  app.get("/api/threads/:threadId/diff", async (c) =>
    c.json({ diff: await deps.turnRunner.getThreadDiff(c.req.param("threadId")) }),
  );

  app.post("/api/threads/:threadId/revert-file", async (c) => {
    const parsed = await readJson(c, revertFileInputSchema);
    if (!parsed.ok) return parsed.response;
    const diff = await deps.turnRunner.revertThreadFile(
      c.req.param("threadId"),
      parsed.data.path,
    );
    return c.json({ diff });
  });

  app.post("/api/threads/:threadId/checkpoints/:checkpointId/restore", async (c) => {
    const restored = await deps.turnRunner.restoreCheckpoint(
      c.req.param("threadId"),
      c.req.param("checkpointId"),
    );
    return c.json(restored);
  });
}
