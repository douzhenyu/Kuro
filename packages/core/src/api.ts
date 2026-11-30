import { z } from "zod";
import { harnessDescriptorSchema, harnessIdSchema } from "./harness.ts";
import {
  changeSetRecordSchema,
  frictionRecordSchema,
  missionDetailSchema,
  missionRecordSchema,
  workerRunRecordSchema,
} from "./mission.ts";
import {
  contextSnapshotRecordSchema,
  handoffPacketRecordSchema,
  missionBriefRecordSchema,
  missionPinRecordSchema,
  missionTurnRecordSchema,
} from "./continuity.ts";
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
});

export const agentDefinitionSchema = z.object({
  ...agentFrontmatterSchema.shape,
  instructions: z.string(),
  rawMarkdown: z.string().optional(),
});

export const squadDefinitionSchema = z.object({
  ...squadFrontmatterSchema.shape,
  body: z.string(),
  rawMarkdown: z.string().optional(),
});

/** The fields required to create or fully replace a reusable Agent document. */
export const agentInputSchema = z.object({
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

export type AgentInput = z.infer<typeof agentInputSchema>;

export const updateAgentInputSchema = agentInputSchema.omit({ id: true });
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
  .refine(
    (squad) => !squad.members.includes(squad.leader),
    leaderIsNotMember(),
  );
export type UpdateSquadInput = z.infer<typeof updateSquadInputSchema>;

export const setHabitLockedInputSchema = z.object({ locked: z.boolean() });
export type SetHabitLockedInput = z.infer<typeof setHabitLockedInputSchema>;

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
