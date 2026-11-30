import { z } from "zod";
import { harnessDescriptorSchema } from "./harness.ts";
import { missionDetailSchema, missionRecordSchema } from "./mission.ts";
import {
  agentFrontmatterSchema,
  habitFrontmatterSchema,
  projectFrontmatterSchema,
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
});

export type RegisterProjectInput = z.infer<typeof registerProjectInputSchema>;

export const startMissionInputSchema = z.object({
  projectId: z.string().trim().min(1),
  objective: z.string().trim().min(1).max(4000),
});

export type StartMissionInput = z.infer<typeof startMissionInputSchema>;

export const projectBindingSchema = z.object({
  ...projectFrontmatterSchema.shape,
  body: z.string(),
});

export const habitDocumentSchema = z.object({
  ...habitFrontmatterSchema.shape,
  body: z.string(),
});

export const agentDefinitionSchema = z.object({
  ...agentFrontmatterSchema.shape,
  instructions: z.string(),
});

export const squadDefinitionSchema = z.object({
  ...squadFrontmatterSchema.shape,
  body: z.string(),
});

export const homeRepoSnapshotSchema = z.object({
  homeRepoPath: z.string(),
  headCommit: z.string().nullable(),
  habits: z.array(habitDocumentSchema),
  agents: z.array(agentDefinitionSchema),
  squads: z.array(squadDefinitionSchema),
  projects: z.array(projectBindingSchema),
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
