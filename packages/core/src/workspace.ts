import { z } from "zod";
import { agentPermissionModeSchema, harnessIdSchema } from "./harness.ts";

/**
 * Home Repo documents (ADR-0003, ADR-0009). These are parse/serialize
 * contracts for human-readable Markdown assets, kept runtime-agnostic so the
 * Daemon owns filesystem access and the desktop app can reuse the types.
 */

export const habitScopeSchema = z.enum(["global", "project"]);
export const habitPrioritySchema = z.enum(["high", "normal"]);

export const habitFrontmatterSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  scope: habitScopeSchema.default("global"),
  priority: habitPrioritySchema.default("normal"),
  locked: z.boolean().default(false),
  tags: z.array(z.string().min(1)).default([]),
});

export type HabitFrontmatter = z.infer<typeof habitFrontmatterSchema>;

export interface HabitDocument extends HabitFrontmatter {
  /** Markdown body: the guardrail text compiled into context by scope. */
  body: string;
}

export const agentFrontmatterSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  harness: harnessIdSchema,
  skills: z.array(z.string().min(1)).default([]),
  /** `workspace-write` Agents run in Daemon-managed worktrees and deliver ChangeSets. */
  permissionMode: agentPermissionModeSchema.default("workspace-write"),
  locked: z.boolean().default(false),
});

export type AgentFrontmatter = z.infer<typeof agentFrontmatterSchema>;

/** A reusable Agent persona stored under `agents/` in the Home Repo. */
export interface AgentDefinition extends AgentFrontmatter {
  /** Markdown body: the Agent's role instructions. */
  instructions: string;
}

export const squadFrontmatterSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    leader: z.string().min(1),
    members: z.array(z.string().min(1)).default([]),
    description: z.string().default(""),
  })
  .refine((squad) => !squad.members.includes(squad.leader), {
    message: "A Squad Leader cannot also be a subordinate member",
    path: ["members"],
  });

export type SquadFrontmatter = z.infer<typeof squadFrontmatterSchema>;

/** A reusable Squad composition stored under `squads/`. */
export interface SquadDefinition extends SquadFrontmatter {
  body: string;
}

export const projectModeSchema = z.enum(["solo", "squad"]);

/**
 * A Project binding stored under `projects/<id>/project.md`. A solo Agent is
 * unified as a zero-member Squad (ADR-0006), so `squadId` always points at a
 * Squad document whose `members` array is empty for Solo projects.
 */
/** YAML frontmatter parsers may resolve ISO timestamps to Date values. */
const timestampSchema = z.union([
  z.string().min(1),
  z.date().transform((value) => value.toISOString()),
]);

export const projectFrontmatterSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1),
  squad: z.string().min(1),
  leader: z.string().min(1),
  mode: projectModeSchema.default("solo"),
  /**
   * Optional shell command run inside every Daemon-managed worktree before a
   * writable Worker Run starts (for example symlinking `.env*` files).
   */
  setupHook: z.string().trim().min(1).optional(),
  registeredAt: timestampSchema,
});

export type ProjectFrontmatter = z.infer<typeof projectFrontmatterSchema>;

export interface ProjectBinding extends ProjectFrontmatter {
  body: string;
}

/** Solo is not a code path: it is a Squad with zero subordinate members. */
export function isSoloSquad(squad: Pick<SquadDefinition, "members">): boolean {
  return squad.members.length === 0;
}

export interface HomeReposSnapshot {
  homeRepoPath: string;
  headCommit: string | null;
  habits: HabitDocument[];
  agents: AgentDefinition[];
  squads: SquadDefinition[];
  projects: ProjectBinding[];
}
