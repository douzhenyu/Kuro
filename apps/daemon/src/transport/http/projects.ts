import type { Hono } from "hono";
import {
  createProjectInputSchema,
  updateProjectInputSchema,
} from "@kuro/core";
import type { TransportDeps } from "../deps.ts";
import { jsonError, readJson } from "./support.ts";

/**
 * Project registry routes (`control-plane.md` §6.1).
 *
 * A Project is a registered local Git repository. Registration validates the
 * repository, so this module never re-implements that check — it forwards the
 * body and lets `ProjectStore` answer with the right `DomainError`.
 */
export function registerProjectRoutes(app: Hono, deps: TransportDeps): void {
  app.get("/api/projects", (c) => c.json({ projects: deps.projects.list() }));

  // The local branches a new Thread may start from (the new-Thread form's
  // `baseBranch` picker). The Project itself is resolved by the runtime layer.
  app.get("/api/projects/:projectId/branches", async (c) =>
    c.json(await deps.turnRunner.listProjectBranches(c.req.param("projectId"))),
  );

  app.post("/api/projects", async (c) => {
    const parsed = await readJson(c, createProjectInputSchema);
    if (!parsed.ok) return parsed.response;
    const project = await deps.projects.create(parsed.data);
    return c.json({ project }, 201);
  });

  app.patch("/api/projects/:projectId", async (c) => {
    const parsed = await readJson(c, updateProjectInputSchema);
    if (!parsed.ok) return parsed.response;
    const projectId = c.req.param("projectId");
    if (projectId === undefined) {
      return jsonError(c, 400, "missing_project_id", "A Project id is required");
    }
    return c.json({ project: deps.projects.update(projectId, parsed.data) });
  });

  app.delete("/api/projects/:projectId", (c) => {
    const projectId = c.req.param("projectId");
    if (projectId === undefined) {
      return jsonError(c, 400, "missing_project_id", "A Project id is required");
    }
    deps.projects.delete(projectId);
    return c.body(null, 204);
  });
}
