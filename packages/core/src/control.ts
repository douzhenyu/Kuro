import { z } from "zod";
import {
  agentPermissionModeSchema,
  harnessIdSchema,
} from "./primitives.ts";

/**
 * The dual control-surface contract (ADR-0016, `control-plane.md` §1.1/§6.1):
 * the few short, non-blocking calls an Agent may make back into the Daemon,
 * exposed through a Thread-scoped MCP server (Claude/ACP) and the `kuro-ctl`
 * CLI (Codex/OpenCode/Pi). PURE schemas only.
 */

/** The MCP server name a Harness session sees for the control surface. */
export const CONTROL_MCP_SERVER_NAME = "kuro-control";

/** The complete control-tool vocabulary. */
export const CONTROL_TOOL_NAMES = [
  "read_context",
  "search_threads",
  "delegate",
  "ask_human",
] as const;

export type ControlToolName = (typeof CONTROL_TOOL_NAMES)[number];

export const controlToolNameSchema = z.enum(CONTROL_TOOL_NAMES);

/* ---------------------------------------------------------------------------
 * read_context
 * ------------------------------------------------------------------------- */

export const readContextInputSchema = z.object({
  target: z.string().trim().min(1).max(500),
});

export type ReadContextInput = z.infer<typeof readContextInputSchema>;

export const readContextResultSchema = z.object({
  target: z.string(),
  kind: z.string(),
  content: z.string(),
  truncated: z.boolean(),
});

export type ReadContextResult = z.infer<typeof readContextResultSchema>;

/* ---------------------------------------------------------------------------
 * search_threads
 * ------------------------------------------------------------------------- */

export const searchThreadsInputSchema = z.object({
  query: z.string().trim().min(1).max(500),
  limit: z.number().int().min(1).max(20).optional(),
});

export type SearchThreadsInput = z.infer<typeof searchThreadsInputSchema>;

export const threadSearchHitSchema = z.object({
  threadId: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string(),
  snippet: z.string(),
  updatedAt: z.string().min(1),
});

export type ThreadSearchHit = z.infer<typeof threadSearchHitSchema>;

export const searchThreadsResultSchema = z.object({
  hits: z.array(threadSearchHitSchema),
});

export type SearchThreadsResult = z.infer<typeof searchThreadsResultSchema>;

/* ---------------------------------------------------------------------------
 * delegate
 * ------------------------------------------------------------------------- */

export const delegateTaskInputSchema = z.object({
  agentLabel: z.string().trim().min(1).max(120),
  harnessId: harnessIdSchema.optional(),
  permissionMode: agentPermissionModeSchema.optional(),
  objective: z.string().trim().min(1).max(4000),
  /** Project-relative POSIX paths the sub-agent may write. */
  writeScope: z.array(z.string().min(1)).max(20).optional(),
  runVerify: z.boolean().optional(),
});

export type DelegateTaskInput = z.infer<typeof delegateTaskInputSchema>;

export const delegateInputSchema = z.object({
  tasks: z.array(delegateTaskInputSchema).min(1).max(10),
  /** Replaying the same key never spawns the same batch twice. */
  idempotencyKey: z.string().trim().min(1).max(120).optional(),
});

export type DelegateInput = z.infer<typeof delegateInputSchema>;

/* ---------------------------------------------------------------------------
 * ask_human
 * ------------------------------------------------------------------------- */

export const askHumanInputSchema = z.object({
  question: z.string().trim().min(1).max(2000),
});

export type AskHumanInput = z.infer<typeof askHumanInputSchema>;
