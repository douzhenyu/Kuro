import type { Hono } from "hono";
import { permissionDecisionInputSchema } from "@kuro/core";
import type { TransportDeps } from "../deps.ts";
import { readJson } from "./support.ts";

/**
 * Run-level permission routes (`control-plane.md` §3.2, §6.1).
 *
 * A pending request never changes the Thread's state: the Desktop answers it
 * here and the paused Harness resumes with the decision.
 */
export function registerPermissionRoutes(app: Hono, deps: TransportDeps): void {
  app.get("/api/permissions", (c) =>
    c.json({ requests: deps.permissions.list(c.req.query("threadId")) }),
  );

  app.post("/api/permissions/:requestId/decide", async (c) => {
    const parsed = await readJson(c, permissionDecisionInputSchema);
    if (!parsed.ok) return parsed.response;
    const request = deps.permissions.decide(c.req.param("requestId"), parsed.data);
    return c.json({ request });
  });
}
