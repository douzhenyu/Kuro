import { z } from "zod";
import { harnessDescriptorSchema, harnessIdSchema } from "./harness.ts";
import {
  changeSetRecordSchema,
  frictionRecordSchema,
  missionAcceptanceRecordSchema,
  missionIntegrationRecordSchema,
  missionPlanRecordSchema,
  missionRecordSchema,
  missionReviewRecordSchema,
  workerRunRecordSchema,
} from "./mission.ts";
import {
  missionAcceptanceViewSchema,
  missionAcceptanceResultSchema,
  missionCompleteResultSchema,
  missionIntegrateResultSchema,
  missionIntegrationDiffSchema,
  missionVerifyResultSchema,
  planSubmitInputSchema,
  workerMessageResultSchema,
  workerRunControlResultSchema,
} from "./commander.ts";
import { projectFileOverlapSchema } from "./overlap.ts";
import { missionTokenUsageSchema } from "./usage.ts";
import {
  humanInterventionRecordSchema,
  permissionRequestRecordSchema,
} from "./permission.ts";
import {
  contextSnapshotRecordSchema,
  handoffPacketRecordSchema,
  missionBriefRecordSchema,
  missionPinRecordSchema,
  missionTurnRecordSchema,
} from "./continuity.ts";
import { agentArgsError } from "./harness.ts";
import {
  agentFrontmatterSchema,
  agentWorktreePreferenceSchema,
  documentIdSchema,
  habitFrontmatterSchema,
  projectFrontmatterSchema,
  projectNoteDocumentSchema,
  skillDocumentSchema,
  squadFrontmatterSchema,
} from "./workspace.ts";
import type { HarnessDescriptor } from "./harness.ts";
import type { HarnessId } from "./domain.ts";
import type { MissionRecord } from "./mission.ts";
import type { ProjectBinding } from "./workspace.ts";

/**
 * Zod-validated local HTTP contract shared by the Daemon and future desktop
 * clients. Validation is the Daemon's boundary against malformed input.
 */

export const registerProjectInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  // A repository path is never trimmed: a trailing space is a meaningful part
  // of a directory name, so only an entirely blank path is rejected.
  path: z.string().refine((value) => value.trim().length > 0, {
    message: "Project path must not be blank",
  }),
  agentId: z.string().trim().min(1).optional(),
  /** Bind a reusable Squad; a non-empty Squad runs in Squad mode. */
  squadId: z.string().trim().min(1).optional(),
  /** Optional per-Project worktree setup hook (shell command). */
  setupHook: z.string().trim().min(1).max(4000).optional(),
});

export type RegisterProjectInput = z.infer<typeof registerProjectInputSchema>;

/**
 * Re-binds an existing Project to a different Squad or Solo Agent and may
 * replace (or clear) its worktree setup hook. At least one field is required;
 * a blank patch would only mean "touch the document".
 */
export const updateProjectBindingInputSchema = z
  .object({
    squadId: documentIdSchema.optional(),
    agentId: documentIdSchema.optional(),
    setupHook: z.string().trim().min(1).max(4000).nullable().optional(),
  })
  .refine(
    (input) =>
      input.squadId !== undefined ||
      input.agentId !== undefined ||
      input.setupHook !== undefined,
    {
      message: "Name a Squad or an Agent (or set setupHook) to rebind the Project",
    },
  )
  .refine((input) => !(input.squadId !== undefined && input.agentId !== undefined), {
    message: "Choose either a Squad or a Solo Agent, not both",
    path: ["squadId"],
  });

export type UpdateProjectBindingInput = z.infer<
  typeof updateProjectBindingInputSchema
>;

export const startMissionInputSchema = z.object({
  projectId: z.string().trim().min(1),
  objective: z.string().trim().min(1).max(4000),
});

export type StartMissionInput = z.infer<typeof startMissionInputSchema>;

/**
 * A follow-up Leader turn. An explicit `harnessId` switches Harnesses mid-Mission;
 * omitting it keeps the previous turn's Harness so the native resume fast path
 * stays available.
 */
export const missionFollowUpInputSchema = z.object({
  message: z.string().trim().min(1).max(4000),
  harnessId: harnessIdSchema.optional(),
});

export type MissionFollowUpInput = z.infer<typeof missionFollowUpInputSchema>;

export const addMissionPinInputSchema = z.object({
  text: z.string().trim().min(1).max(4000),
  locked: z.boolean().optional(),
});

export type AddMissionPinInput = z.infer<typeof addMissionPinInputSchema>;

export const updateMissionPinInputSchema = z.object({
  locked: z.boolean(),
});

export type UpdateMissionPinInput = z.infer<typeof updateMissionPinInputSchema>;

export const projectBindingSchema = z.object({
  ...projectFrontmatterSchema.shape,
  body: z.string(),
});

export const habitDocumentSchema = z.object({
  ...habitFrontmatterSchema.shape,
  body: z.string(),
  rawMarkdown: z.string().optional(),
  revision: z.string().min(1),
});

export const agentDefinitionSchema = z.object({
  ...agentFrontmatterSchema.shape,
  instructions: z.string(),
  rawMarkdown: z.string().optional(),
  revision: z.string().min(1),
});

export const squadDefinitionSchema = z.object({
  ...squadFrontmatterSchema.shape,
  body: z.string(),
  rawMarkdown: z.string().optional(),
  revision: z.string().min(1),
});

/** ADR-0007: a writable Agent may not opt out of worktree isolation. */
function worktreeIsSafe(agent: {
  permissionMode: "read-only" | "workspace-write";
  worktreePreference: "auto" | "always" | "never";
}): boolean {
  return !(
    agent.permissionMode === "workspace-write" &&
    agent.worktreePreference === "never"
  );
}

/**
 * Agent `args` are checked against the strict per-Harness tuning allowlist. An
 * empty entry is NOT silently dropped: it is a validation error, so the UI, the
 * HTTP API, and the CLI builder all agree on exactly which tokens are sent.
 */
function refineAgentArgs<T extends { harness: HarnessId; args: string[] }>(
  schema: z.ZodType<T>,
): z.ZodType<T> {
  return schema.superRefine((agent, context) => {
    const error = agentArgsError(agent.harness, agent.args);
    if (error !== null) {
      context.addIssue({ code: "custom", message: error, path: ["args"] });
    }
  }) as z.ZodType<T>;
}

const WORKTREE_SAFETY_MESSAGE =
  "A workspace-write Agent must use a Daemon-managed worktree; worktreePreference \"never\" is refused (ADR-0007)";

const agentInputShape = z.object({
  id: documentIdSchema.optional(),
  name: z.string().trim().min(1).max(120),
  role: z.string().trim().min(1).max(400),
  harness: harnessIdSchema,
  skills: z
    .array(z.string().trim().min(1))
    .default([])
    .transform((skills) => [...new Set(skills)]),
  permissionMode: agentFrontmatterSchema.shape.permissionMode.default("read-only"),
  locked: z.boolean().default(false),
  model: z.string().trim().min(1).max(200).optional(),
  args: z.array(z.string()).default([]),
  worktreePreference: agentWorktreePreferenceSchema.default("auto"),
  instructions: z.string().trim().min(1).max(20_000),
});

/** The fields required to create or fully replace a reusable Agent document. */
export const agentInputSchema = refineAgentArgs(agentInputShape).refine(
  worktreeIsSafe,
  {
    message: WORKTREE_SAFETY_MESSAGE,
    path: ["worktreePreference"],
  },
);

export type AgentInput = z.infer<typeof agentInputSchema>;

export const updateAgentInputSchema = refineAgentArgs(
  agentInputShape.omit({ id: true }).extend({
    /** Rejects the write when the on-disk document no longer matches. */
    expectedRevision: z.string().trim().min(1).optional(),
  }),
).refine(worktreeIsSafe, {
  message: WORKTREE_SAFETY_MESSAGE,
  path: ["worktreePreference"],
});
export type UpdateAgentInput = z.infer<typeof updateAgentInputSchema>;

export const duplicateAgentInputSchema = z.object({
  id: documentIdSchema.optional(),
  name: z.string().trim().min(1).max(120).optional(),
});

export type DuplicateAgentInput = z.infer<typeof duplicateAgentInputSchema>;

const squadInputShape = z.object({
  id: documentIdSchema.optional(),
  name: z.string().trim().min(1).max(120),
  leader: documentIdSchema,
  members: z
    .array(documentIdSchema)
    .default([])
    .transform((members) => [...new Set(members)]),
  description: z.string().trim().max(2000).default(""),
  /** Optional Markdown body; a plain description body is generated when omitted. */
  body: z.string().max(20_000).optional(),
});

function leaderIsNotMember() {
  return {
    message: "A Squad Leader cannot also be a subordinate member",
    path: ["members"],
  };
}

export const squadInputSchema = squadInputShape.refine(
  (squad) => !squad.members.includes(squad.leader),
  leaderIsNotMember(),
);

export type SquadInput = z.infer<typeof squadInputSchema>;

export const updateSquadInputSchema = squadInputShape
  .omit({ id: true })
  .extend({
    /** Rejects the write when the on-disk document no longer matches. */
    expectedRevision: z.string().trim().min(1).optional(),
  })
  .refine(
    (squad) => !squad.members.includes(squad.leader),
    leaderIsNotMember(),
  );
export type UpdateSquadInput = z.infer<typeof updateSquadInputSchema>;

export const setHabitLockedInputSchema = z.object({
  locked: z.boolean(),
  /** Refuses the toggle when the Habit changed after the UI read it. */
  expectedRevision: z.string().trim().min(1).optional(),
});
export type SetHabitLockedInput = z.infer<typeof setHabitLockedInputSchema>;

/** Locks or unlocks a reusable Agent document against autonomous edits. */
export const setAgentLockedInputSchema = setHabitLockedInputSchema;
export type SetAgentLockedInput = z.infer<typeof setAgentLockedInputSchema>;

export const setProjectNoteLockedInputSchema = z.object({
  locked: z.boolean(),
  /** Refuses the toggle when the note changed after the UI read it. */
  expectedRevision: z.string().trim().min(1).optional(),
});
export type SetProjectNoteLockedInput = z.infer<
  typeof setProjectNoteLockedInputSchema
>;

export const agentListResponseSchema = z.object({
  agents: z.array(agentDefinitionSchema),
});

export const agentResponseSchema = z.object({ agent: agentDefinitionSchema });

export const squadListResponseSchema = z.object({
  squads: z.array(squadDefinitionSchema),
});

export const squadResponseSchema = z.object({ squad: squadDefinitionSchema });

export const habitListResponseSchema = z.object({
  habits: z.array(habitDocumentSchema),
});

export const habitResponseSchema = z.object({ habit: habitDocumentSchema });

export const skillListResponseSchema = z.object({
  skills: z.array(skillDocumentSchema),
  externalSkillsDirs: z.array(z.string()),
  externalSkillCount: z.number().int().nonnegative(),
});

export const projectNotesResponseSchema = z.object({
  notes: z.array(projectNoteDocumentSchema),
});

export const removedResponseSchema = z.object({ removed: z.literal(true) });

export const projectSnapshotSchema = z.object({
  ...projectFrontmatterSchema.shape,
  body: z.string(),
  rawMarkdown: z.string().optional(),
  notes: z.array(projectNoteDocumentSchema),
});

export const homeRepoSnapshotSchema = z.object({
  homeRepoPath: z.string(),
  headCommit: z.string().nullable(),
  externalSkillsDirs: z.array(z.string()),
  externalSkillCount: z.number().int().nonnegative(),
  habits: z.array(habitDocumentSchema),
  skills: z.array(skillDocumentSchema),
  agents: z.array(agentDefinitionSchema),
  squads: z.array(squadDefinitionSchema),
  projects: z.array(projectSnapshotSchema),
});

export interface HealthResponse {
  status: "ok";
  homeRepoPath: string;
  homeHeadCommit: string | null;
  stateDbPath: string;
}

export const healthResponseSchema = z.object({
  status: z.literal("ok"),
  homeRepoPath: z.string(),
  homeHeadCommit: z.string().nullable(),
  stateDbPath: z.string(),
});

export interface HarnessListResponse {
  harnesses: HarnessDescriptor[];
}

export const harnessListResponseSchema = z.object({
  harnesses: z.array(harnessDescriptorSchema),
});

export interface ProjectListResponse {
  projects: ProjectBinding[];
}

export const projectListResponseSchema = z.object({
  projects: z.array(projectBindingSchema),
});

export interface MissionListResponse {
  missions: MissionRecord[];
}

export const missionListResponseSchema = z.object({
  missions: z.array(missionRecordSchema),
});

export interface MissionCreatedResponse {
  mission: MissionRecord;
}

export const missionCreatedResponseSchema = z.object({
  mission: missionRecordSchema,
});

export const missionBriefResponseSchema = z.object({
  brief: missionBriefRecordSchema.nullable(),
});

export const missionTurnsResponseSchema = z.object({
  turns: z.array(missionTurnRecordSchema),
});

export const missionPinsResponseSchema = z.object({
  pins: z.array(missionPinRecordSchema),
});

export const missionPinResponseSchema = z.object({
  pin: missionPinRecordSchema,
});

export const missionHandoffPacketsResponseSchema = z.object({
  handoffPackets: z.array(handoffPacketRecordSchema),
});

export const missionContextSnapshotsResponseSchema = z.object({
  snapshots: z.array(contextSnapshotRecordSchema),
});

export const missionContextSnapshotResponseSchema = z.object({
  snapshot: contextSnapshotRecordSchema,
});

export const missionChangeSetsResponseSchema = z.object({
  changeSets: z.array(changeSetRecordSchema),
});

export const missionChangeSetResponseSchema = z.object({
  changeSet: changeSetRecordSchema,
});

export const missionWorkerRunsResponseSchema = z.object({
  workerRuns: z.array(workerRunRecordSchema),
});

export const missionFrictionResponseSchema = z.object({
  friction: z.array(frictionRecordSchema),
});

export const missionInterventionsResponseSchema = z.object({
  interventions: z.array(humanInterventionRecordSchema),
});

export const workerMessageResponseSchema = workerMessageResultSchema;

/** The user's answer to one explicit authorization request. */
export const permissionDecisionInputSchema = z.object({
  decision: z.enum(["allow", "deny"]),
  note: z.string().trim().min(1).max(2000).optional(),
});

export type PermissionDecisionInput = z.infer<
  typeof permissionDecisionInputSchema
>;

export const missionPermissionRequestsResponseSchema = z.object({
  requests: z.array(permissionRequestRecordSchema),
});

export const missionPermissionRequestResponseSchema = z.object({
  request: permissionRequestRecordSchema,
});

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    issues?: { path: string; message: string }[];
  };
}

export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    issues: z
      .array(z.object({ path: z.string(), message: z.string() }))
      .optional(),
  }),
});

/**
 * Human decisions on a proposed dispatch plan. Approving starts execution;
 * rejecting or editing returns the Mission to planning so the Leader can
 * revise (or abandon) the plan without ever starting work the user refused.
 */
export const approveMissionPlanInputSchema = z.object({
  note: z.string().trim().min(1).max(2000).optional(),
});

export type ApproveMissionPlanInput = z.infer<
  typeof approveMissionPlanInputSchema
>;

export const rejectMissionPlanInputSchema = z.object({
  reason: z.string().trim().min(1).max(2000).optional(),
});

export type RejectMissionPlanInput = z.infer<
  typeof rejectMissionPlanInputSchema
>;

/** Editing replaces the pending plan with the user's revision. */
export const editMissionPlanInputSchema = planSubmitInputSchema;

export type EditMissionPlanInput = z.infer<typeof editMissionPlanInputSchema>;

export const missionReviewsResponseSchema = z.object({
  reviews: z.array(missionReviewRecordSchema),
});

export const missionIntegrationResponseSchema = z.object({
  integration: missionIntegrationRecordSchema.nullable(),
});

export const missionIntegrateResponseSchema = missionIntegrateResultSchema;

export const missionVerifyResponseSchema = missionVerifyResultSchema;

export const missionCompleteResponseSchema = missionCompleteResultSchema;

export const missionAcceptanceViewResponseSchema = missionAcceptanceViewSchema;

export const missionAcceptanceRecordResponseSchema = z.object({
  acceptance: missionAcceptanceRecordSchema,
});

/** The exact Integration HEAD a human reviewed; a stale value is refused. */
const expectedHeadCommitSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/, {
    message: "expectedHeadCommit must be a full lowercase Git commit SHA",
  });

export const mergeMissionInputSchema = z.object({
  /** Merge commit message; a default is generated when omitted. */
  message: z.string().trim().min(1).max(2000).optional(),
  /**
   * The exact Integration HEAD the human reviewed. The Daemon refuses a stale
   * value, so a re-integration or an external commit can never be merged
   * unreviewed.
   */
  expectedHeadCommit: expectedHeadCommitSchema.optional(),
});

export type MergeMissionInput = z.infer<typeof mergeMissionInputSchema>;

export const keepMissionBranchInputSchema = z.object({
  note: z.string().trim().min(1).max(2000).optional(),
  expectedHeadCommit: expectedHeadCommitSchema.optional(),
});

export type KeepMissionBranchInput = z.infer<
  typeof keepMissionBranchInputSchema
>;

export const prHandoffInputSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  body: z.string().trim().max(10_000).optional(),
  expectedHeadCommit: expectedHeadCommitSchema.optional(),
});

export type PrHandoffInput = z.infer<typeof prHandoffInputSchema>;

export const missionPolishInputSchema = z.object({
  message: z.string().trim().min(1).max(4000),
  harnessId: harnessIdSchema.optional(),
});

export type MissionPolishInput = z.infer<typeof missionPolishInputSchema>;

export const missionAcceptanceResponseSchema = missionAcceptanceResultSchema;

// ---------------------------------------------------------------------------
// Live Desktop Workbench read models
// ---------------------------------------------------------------------------

/** The list/detail shape of one Mission's proposed Dispatch Plans. */
export const missionPlansResponseSchema = z.object({
  plan: missionPlanRecordSchema.nullable(),
  plans: z.array(missionPlanRecordSchema),
});

export type MissionPlansResponse = z.infer<typeof missionPlansResponseSchema>;

/** The Daemon's answer to a human approve/reject/edit plan decision. */
export const missionPlanTransitionResponseSchema = z.object({
  mission: missionRecordSchema,
  plan: missionPlanRecordSchema,
  /** True when a waiting `plan_submit` call received the decision. */
  decided: z.boolean(),
  /** True when the Daemon itself resumed the Leader after a timed-out submit. */
  resumed: z.boolean(),
});

export type MissionPlanTransitionResponse = z.infer<
  typeof missionPlanTransitionResponseSchema
>;

/** The integrated diff of one Integration Branch (ADR-0010). */
export const missionIntegrationDiffResponseSchema = missionIntegrationDiffSchema;

/** Per-Mission token usage, summed from persisted Harness events. */
export const missionTokenUsageResponseSchema = missionTokenUsageSchema;

/** File overlaps across concurrent Missions of one Project. */
export const projectFileOverlapsResponseSchema = z.object({
  projectId: z.string().min(1),
  overlaps: z.array(projectFileOverlapSchema),
});

export type ProjectFileOverlapsResponse = z.infer<
  typeof projectFileOverlapsResponseSchema
>;

/** The human Worker Run control action (pause/cancel). */
export const workerRunControlResponseSchema = workerRunControlResultSchema;

/** Where a Worker Run's diff came from: its ChangeSet, or its live worktree. */
export const WORKER_RUN_DIFF_SOURCES = [
  "changeset",
  "worktree",
  "none",
] as const;

export type WorkerRunDiffSource = (typeof WORKER_RUN_DIFF_SOURCES)[number];

export const workerRunDiffSourceSchema = z.enum(WORKER_RUN_DIFF_SOURCES);

/**
 * The reviewable diff of one Worker Run attempt. A delivered attempt answers
 * from its committed ChangeSet; a still-running (or paused) attempt answers from
 * its isolated worktree, so the Worker drawer can show progress before the
 * ChangeSet exists.
 */
export interface WorkerRunDiff {
  missionId: string;
  workerRunId: string;
  source: WorkerRunDiffSource;
  baseCommit: string | null;
  headCommit: string | null;
  changedFiles: string[];
  /** Files the attempt created but never staged (worktree source only). */
  untrackedFiles: string[];
  patch: string;
}

export const workerRunDiffSchema = z.object({
  missionId: z.string().min(1),
  workerRunId: z.string().min(1),
  source: workerRunDiffSourceSchema,
  baseCommit: z.string().min(1).nullable(),
  headCommit: z.string().min(1).nullable(),
  changedFiles: z.array(z.string()),
  untrackedFiles: z.array(z.string()),
  patch: z.string(),
});

export const workerRunDiffResponseSchema = workerRunDiffSchema;

/** Which external application the Acceptance Boundary may open. */
export const OPEN_EXTERNAL_TARGETS = ["editor", "terminal"] as const;

export type OpenExternalTarget = (typeof OPEN_EXTERNAL_TARGETS)[number];

export const openExternalTargetSchema = z.enum(OPEN_EXTERNAL_TARGETS);

export const openExternalInputSchema = z.object({
  target: openExternalTargetSchema,
});

export type OpenExternalInput = z.infer<typeof openExternalInputSchema>;

export interface OpenExternalResult {
  missionId: string;
  target: OpenExternalTarget;
  /** The authoritative Integration worktree path that was opened. */
  path: string;
  launched: boolean;
}

export const openExternalResultSchema = z.object({
  missionId: z.string().min(1),
  target: openExternalTargetSchema,
  path: z.string().min(1),
  launched: z.boolean(),
});
