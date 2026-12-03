import { z } from "zod";
import { agentArgsError, harnessIdSchema } from "./harness.ts";
import type { HarnessId } from "./domain.ts";
import {
  agentFrontmatterSchema,
  agentWorktreePreferenceSchema,
  documentIdSchema,
} from "./workspace.ts";

/**
 * The Zod-validated local HTTP contract shared by the Daemon and the Desktop.
 * Only the Brain v2.1 boundaries live here: Project registration, the editable
 * Agent role library, Squad blueprints, and the error envelope.
 */

export const registerProjectInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  // A repository path is never trimmed: a trailing space is a meaningful part
  // of a directory name, so only an entirely blank path is rejected.
  path: z.string().refine((value) => value.trim().length > 0, {
    message: "Project path must not be blank",
  }),
  agentId: z.string().trim().min(1).optional(),
  squadId: z.string().trim().min(1).optional(),
  setupHook: z.string().trim().min(1).max(4000).optional(),
});

export type RegisterProjectInput = z.infer<typeof registerProjectInputSchema>;

/** ADR-0007: a writable Agent may not opt out of worktree isolation. */
function worktreeIsSafe(agent: {
  permissionMode: "read-only" | "workspace-write";
  worktreePreference: "auto" | "always" | "never";
}): boolean {
  return !(agent.permissionMode === "workspace-write" && agent.worktreePreference === "never");
}

/**
 * Agent `args` are checked against the strict per-Harness tuning allowlist. An
 * empty entry is NOT silently dropped: it is a validation error, so the UI, the
 * HTTP API, and the CLI builder all agree on exactly which tokens are sent.
 */
function refineAgentArgs<T extends { harness: HarnessId; args: string[] }>(schema: z.ZodType<T>): z.ZodType<T> {
  return schema.superRefine((agent, context) => {
    const error = agentArgsError(agent.harness, agent.args);
    if (error !== null) context.addIssue({ code: "custom", message: error, path: ["args"] });
  }) as z.ZodType<T>;
}

const WORKTREE_SAFETY_MESSAGE =
  "A workspace-write Agent must use a Daemon-managed worktree; worktreePreference \"never\" is refused (ADR-0007)";

const agentInputShape = z.object({
  id: documentIdSchema.optional(),
  name: z.string().trim().min(1).max(120),
  role: z.string().trim().min(1).max(400),
  harness: harnessIdSchema,
  skills: z.array(z.string().trim().min(1)).default([]).transform((skills) => [...new Set(skills)]),
  permissionMode: agentFrontmatterSchema.shape.permissionMode.default("read-only"),
  locked: z.boolean().default(false),
  model: z.string().trim().min(1).max(200).optional(),
  args: z.array(z.string()).default([]),
  worktreePreference: agentWorktreePreferenceSchema.default("auto"),
  instructions: z.string().trim().min(1).max(20_000),
});

/** The fields required to create or fully replace a reusable Agent document. */
export const agentInputSchema = refineAgentArgs(agentInputShape).refine(worktreeIsSafe, {
  message: WORKTREE_SAFETY_MESSAGE,
  path: ["worktreePreference"],
});

export type AgentInput = z.infer<typeof agentInputSchema>;

export const updateAgentInputSchema = refineAgentArgs(
  agentInputShape.omit({ id: true }).extend({
    expectedRevision: z.string().trim().min(1).optional(),
  }),
).refine(worktreeIsSafe, { message: WORKTREE_SAFETY_MESSAGE, path: ["worktreePreference"] });

export type UpdateAgentInput = z.infer<typeof updateAgentInputSchema>;

const squadInputShape = z.object({
  id: documentIdSchema.optional(),
  name: z.string().trim().min(1).max(120),
  leader: documentIdSchema,
  members: z.array(documentIdSchema).default([]).transform((members) => [...new Set(members)]),
  description: z.string().trim().max(2000).default(""),
  body: z.string().max(20_000).optional(),
});

export const squadInputSchema = squadInputShape.refine((squad) => !squad.members.includes(squad.leader), {
  message: "A Squad Leader cannot also be a subordinate member",
  path: ["members"],
});

export type SquadInput = z.infer<typeof squadInputSchema>;

/** The one error envelope every HTTP route answers with. */
export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    issues?: { path: string; message: string }[];
  };
}
