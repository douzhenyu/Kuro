import type { Context, Hono } from "hono";
import {
  askHumanInputSchema,
  delegateInputSchema,
  readContextInputSchema,
  searchThreadsInputSchema,
} from "@kuro/core";
import {
  CONTROL_ASK_HUMAN_PATH,
  CONTROL_DELEGATE_PATH,
  CONTROL_MCP_PATH,
  CONTROL_READ_CONTEXT_PATH,
  CONTROL_SEARCH_THREADS_PATH,
  ControlSessionFencedError,
  assertControlTool,
  type ControlSession,
} from "../../kernel/auth.ts";
import type { TransportDeps } from "../deps.ts";
import { executeReadContext, executeSearchThreads } from "../mcp/server.ts";
import { extractBearerToken, jsonError, readJson } from "./support.ts";

/**
 * The Agent control surface (`control-plane.md` §6.1).
 *
 * Four short calls plus the Thread-scoped MCP endpoint. Every route re-derives
 * its Thread, Project, Turn, and tool grant from the bearer token — never from
 * the body — so a Harness can only ever reach its own Thread.
 */
export function registerControlRoutes(app: Hono, deps: TransportDeps): void {
  app.post(CONTROL_READ_CONTEXT_PATH, async (c) => {
    const authorized = authorize(c, deps);
    if (!authorized.ok) return authorized.response;
    const parsed = await readJson(c, readContextInputSchema);
    if (!parsed.ok) return parsed.response;
    assertControlTool(deps.auth, authorized.session, "read_context");
    const result = await executeReadContext(authorized.session, parsed.data, {
      threads: deps.threads,
      projects: deps.projects,
    });
    return c.json(result);
  });

  app.post(CONTROL_SEARCH_THREADS_PATH, async (c) => {
    const authorized = authorize(c, deps);
    if (!authorized.ok) return authorized.response;
    const parsed = await readJson(c, searchThreadsInputSchema);
    if (!parsed.ok) return parsed.response;
    assertControlTool(deps.auth, authorized.session, "search_threads");
    const result = executeSearchThreads(authorized.session, parsed.data, {
      threads: deps.threads,
      projects: deps.projects,
    });
    return c.json(result);
  });

  app.post(CONTROL_DELEGATE_PATH, async (c) => {
    const authorized = authorize(c, deps);
    if (!authorized.ok) return authorized.response;
    const parsed = await readJson(c, delegateInputSchema);
    if (!parsed.ok) return parsed.response;
    assertControlTool(deps.auth, authorized.session, "delegate");
    return c.json(await deps.surface.delegate(authorized.session, parsed.data));
  });

  app.post(CONTROL_ASK_HUMAN_PATH, async (c) => {
    const authorized = authorize(c, deps);
    if (!authorized.ok) return authorized.response;
    const parsed = await readJson(c, askHumanInputSchema);
    if (!parsed.ok) return parsed.response;
    assertControlTool(deps.auth, authorized.session, "ask_human");
    return c.json(await deps.surface.askHuman(authorized.session, parsed.data));
  });

  app.all(CONTROL_MCP_PATH, (c) => deps.mcp.handle(c.req.param("threadId"), c.req.raw));
}

type Authorization =
  | { ok: true; session: ControlSession }
  | { ok: false; response: Response };

function authorize(c: Context, deps: TransportDeps): Authorization {
  const token = extractBearerToken(c.req.header("authorization"));
  let session: ControlSession | null;
  try {
    session = deps.auth.authorize(token);
  } catch (error) {
    if (error instanceof ControlSessionFencedError) {
      return {
        ok: false,
        response: jsonError(c, 409, error.code, error.message),
      };
    }
    throw error;
  }
  if (session === null) {
    return {
      ok: false,
      response: jsonError(
        c,
        401,
        "unauthorized",
        "Control endpoints require Authorization: Bearer <session token>",
      ),
    };
  }
  return { ok: true, session };
}
