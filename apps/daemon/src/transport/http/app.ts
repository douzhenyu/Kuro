import { Hono } from "hono";
import { DomainError } from "@kuro/core";
import { isLoopbackHost, normalizeOrigin } from "../../kernel/auth.ts";
import type { TransportDeps } from "../deps.ts";
import { registerControlRoutes } from "./control.ts";
import { registerHarnessRoutes } from "./harnesses.ts";
import { registerPermissionRoutes } from "./permissions.ts";
import { registerProjectRoutes } from "./projects.ts";
import { jsonError, requireControlToken } from "./support.ts";
import { registerThreadRoutes } from "./threads.ts";
import { registerWorkspaceRoutes } from "./workspace.ts";

/**
 * The one HTTP application (`control-plane.md` §6.1).
 *
 * Three cross-cutting policies live here — DNS-rebinding defence, origin
 * allowlisting with CORS, and the single `DomainError` mapping — so no route can
 * forget one of them and no route needs its own error handling.
 */
export function createHttpApp(deps: TransportDeps): Hono {
  const app = new Hono();
  const allowedOrigins = new Set(deps.allowedOrigins.map(normalizeOrigin));

  // A browser page on another origin (DNS rebinding, a hostile local site) must
  // be refused before any route runs.
  app.use("*", async (c, next) => {
    const host = c.req.header("host");
    if (!isLoopbackHost(host)) {
      return jsonError(
        c,
        403,
        "forbidden_host",
        `Requests with non-loopback Host ${host ?? "(missing)"} are rejected`,
      );
    }
    return next();
  });

  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    const allowed = origin !== undefined && allowedOrigins.has(normalizeOrigin(origin));
    if (origin !== undefined && !allowed) {
      return jsonError(
        c,
        403,
        "forbidden_origin",
        `Requests from untrusted Origin ${origin} are rejected`,
      );
    }
    if (allowed) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
      c.header(
        "Access-Control-Allow-Methods",
        "GET, POST, PATCH, DELETE, OPTIONS",
      );
      c.header(
        "Access-Control-Allow-Headers",
        c.req.header("access-control-request-headers") ??
          "content-type, authorization",
      );
      c.header("Access-Control-Max-Age", "600");
    }
    if (c.req.method.toUpperCase() === "OPTIONS") return c.body(null, 204);
    return next();
  });

  // EVERY `/api/*` call carries human authority, so one middleware enforces it
  // after CORS/OPTIONS: `/health` stays an unauthenticated liveness probe and
  // `/control/*` + `/mcp/*` keep their own scoped session-token auth.
  app.use("/api/*", async (c, next) => {
    const unauthorized = requireControlToken(c, deps.controlToken);
    if (unauthorized !== null) return unauthorized;
    return next();
  });

  // ONE mapping: every domain failure already knows its status and code.
  app.onError((error, c) => {
    if (error instanceof DomainError) {
      return jsonError(c, error.status, error.code, error.message);
    }
    return jsonError(
      c,
      500,
      "internal_error",
      error instanceof Error ? error.message : String(error),
    );
  });

  registerHarnessRoutes(app, deps);
  registerProjectRoutes(app, deps);
  registerThreadRoutes(app, deps);
  registerWorkspaceRoutes(app, deps);
  registerPermissionRoutes(app, deps);
  registerControlRoutes(app, deps);

  return app;
}
