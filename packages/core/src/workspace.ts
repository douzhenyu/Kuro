import { z } from "zod";
import {
  agentArgsError,
  agentPermissionModeSchema,
  harnessIdSchema,
} from "./harness.ts";

/**
 * Home Repo documents (ADR-0003, ADR-0009). These are parse/serialize
 * contracts for human-readable Markdown assets, kept runtime-agnostic so the
 * Daemon owns filesystem access and the desktop app can reuse the types.
 */

/**
 * A Home Repo document id. It becomes a file name, so path separators, dots,
 * and whitespace are rejected outright; Unicode letters keep human names usable.
 */
export const documentIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(
    /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?$/u,
    "Ids may contain letters, numbers, and internal hyphens only",
  );

/**
 * Derives a stable document id from a human name: `Review Agent` becomes
 * `review-agent`. The caller still checks uniqueness against the Home Repo.
 */
export function slugifyDocumentId(value: string): string {
  const slug = value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : "item";
}

export const habitScopeSchema = z.enum(["global", "project"]);
export const habitPrioritySchema = z.enum(["high", "normal"]);

export const habitFrontmatterSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  scope: habitScopeSchema.default("global"),
  priority: habitPrioritySchema.default("normal"),
  locked: z.boolean().default(false),
  /**
   * A consolidated Habit that Dream retired from active compilation. The body
   * stays intact (and `git revert` restores `archived: false`), so a single-line
   * Habit can be archived without violating the non-empty-body invariant.
   */
  archived: z.boolean().default(false),
  tags: z.array(z.string().min(1)).default([]),
});

export type HabitFrontmatter = z.infer<typeof habitFrontmatterSchema>;

export interface HabitDocument extends HabitFrontmatter {
  /** Markdown body: the guardrail text compiled into context by scope. */
  body: string;
  /** The Home-Repo-relative path the document was actually discovered at. */
  relativePath?: string;
  /** Exact on-disk Markdown, for source previews in the UI. */
  rawMarkdown?: string;
  /**
   * Deterministic content revision (sha256 of the raw file bytes). An edit,
   * lock, or delete may name it as `expectedRevision` to detect a stale read.
   */
  revision: string;
}

/**
 * Whether a writable Agent always, never, or automatically (only when the Task
 * needs it) runs inside a Daemon-managed worktree.
 */
export const agentWorktreePreferenceSchema = z.enum([
  "auto",
  "always",
  "never",
]);

export type AgentWorktreePreference = z.infer<
  typeof agentWorktreePreferenceSchema
>;

const agentFrontmatterShape = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  harness: harnessIdSchema,
  skills: z.array(z.string().min(1)).default([]),
  /** `workspace-write` Agents run in Daemon-managed worktrees and deliver ChangeSets. */
  permissionMode: agentPermissionModeSchema.default("read-only"),
  locked: z.boolean().default(false),
  /** Optional model override passed to the Harness CLI. */
  model: z.string().trim().min(1).optional(),
  /** Optional extra Harness CLI arguments. */
  args: z.array(z.string()).default([]),
  worktreePreference: agentWorktreePreferenceSchema.default("auto"),
});

/**
 * Agent arguments are user-authored CLI flags, so every one must be on the
 * selected Harness's strict tuning allowlist. The invocation builder validates
 * again immediately before a real CLI process is spawned.
 */
export const agentFrontmatterSchema = agentFrontmatterShape
  .superRefine((agent, context) => {
    const error = agentArgsError(agent.harness, agent.args);
    if (error !== null) {
      context.addIssue({
        code: "custom",
        message: error,
        path: ["args"],
      });
    }
  })
  // ADR-0007: a writable Agent only ever writes inside a Daemon worktree, so it
  // can never opt out of that isolation.
  .refine(
    (agent) =>
      !(
        agent.permissionMode === "workspace-write" &&
        agent.worktreePreference === "never"
      ),
    {
      message:
        "A workspace-write Agent must use a Daemon-managed worktree; worktreePreference \"never\" is refused (ADR-0007)",
      path: ["worktreePreference"],
    },
  );

export type AgentFrontmatter = z.infer<typeof agentFrontmatterSchema>;

/** A reusable Agent persona stored under `agents/` in the Home Repo. */
export interface AgentDefinition extends AgentFrontmatter {
  /** Markdown body: the Agent's role instructions. */
  instructions: string;
  /** Exact on-disk Markdown, for source previews in the UI. */
  rawMarkdown?: string;
  /** Deterministic content revision (sha256 of the raw file bytes). */
  revision: string;
}

export const squadFrontmatterSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    leader: z.string().min(1),
    members: z.array(z.string().min(1)).default([]),
    description: z.string().default(""),
    /**
     * True only for a zero-member Solo Squad Kuro generated for a Project.
     * A hand-authored or user-edited Squad never carries it, so a rebind cannot
     * mistake the user's reusable Squad for a disposable generated one merely
     * because of its file name.
     */
    generated: z.boolean().optional(),
  })
  .refine((squad) => !squad.members.includes(squad.leader), {
    message: "A Squad Leader cannot also be a subordinate member",
    path: ["members"],
  });

export type SquadFrontmatter = z.infer<typeof squadFrontmatterSchema>;

/** A reusable Squad composition stored under `squads/`. */
export interface SquadDefinition extends SquadFrontmatter {
  body: string;
  /** Exact on-disk Markdown, for source previews in the UI. */
  rawMarkdown?: string;
  /** Deterministic content revision (sha256 of the raw file bytes). */
  revision: string;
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
  // A Project id becomes a directory name under `projects/`, so it is held to
  // the same safe document-id contract as every other Home Repo id.
  id: documentIdSchema,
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
  /** Exact on-disk Markdown, for source previews in the UI. */
  rawMarkdown?: string;
}

/** Solo is not a code path: it is a Squad with zero subordinate members. */
export function isSoloSquad(squad: Pick<SquadDefinition, "members">): boolean {
  return squad.members.length === 0;
}

/**
 * A discovered Skill. Home Repo Skills shadow an external Skill with the same
 * name; `overriddenExternalPaths` records exactly which read-only files were
 * shadowed so precedence is auditable (ADR-0003).
 */
export const skillOriginSchema = z.enum(["home-repo", "external-readonly"]);

export type SkillOrigin = z.infer<typeof skillOriginSchema>;

export const skillDocumentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  origin: skillOriginSchema,
  /** Absolute path of the discovered `SKILL.md` or `<name>.md` file. */
  filePath: z.string().min(1),
  /** Path relative to the skills root it was discovered in. */
  relativePath: z.string().min(1),
  /** The skills root directory (`<Home Repo>/skills` or an external dir). */
  sourceRoot: z.string().min(1),
  body: z.string(),
  rawMarkdown: z.string(),
  /** True when this Home Repo Skill shadows an external Skill of the same name. */
  overridesExternal: z.boolean().default(false),
  /** External files shadowed by this Home Repo Skill. */
  overriddenExternalPaths: z.array(z.string()).default([]),
});

export type SkillDocument = z.infer<typeof skillDocumentSchema>;

/** A Markdown note stored beside a Project binding (`projects/<id>/...md`). */
export const projectNoteDocumentSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string().min(1),
  filePath: z.string().min(1),
  relativePath: z.string().min(1),
  body: z.string(),
  rawMarkdown: z.string(),
  updatedAt: z.string().nullable().default(null),
  /** Whether this note's frontmatter pins it against autonomous changes. */
  locked: z.boolean().default(false),
  /** Deterministic content revision (sha256 of the raw file bytes). */
  revision: z.string().min(1),
});

export type ProjectNoteDocument = z.infer<typeof projectNoteDocumentSchema>;

/** A Project binding together with the notes kept inside its Home Repo folder. */
export interface ProjectSnapshot extends ProjectBinding {
  notes: ProjectNoteDocument[];
}

export interface HomeReposSnapshot {
  homeRepoPath: string;
  headCommit: string | null;
  /** Configured read-only Skill roots, in precedence order after the Home Repo. */
  externalSkillsDirs: string[];
  /** External Skills discovered before Home Repo overrides are applied. */
  externalSkillCount: number;
  habits: HabitDocument[];
  skills: SkillDocument[];
  agents: AgentDefinition[];
  squads: SquadDefinition[];
  projects: ProjectSnapshot[];
}
