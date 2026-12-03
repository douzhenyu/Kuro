import type { EvolutionDelta, HarnessId, KnowledgeDoc, ProjectBinding } from "@kuro/core";
import type { HomeAgentV2, HomeStoreReads } from "./reads.ts";

/** A Project binding plus the Brain v2-only worktree fields. */
export interface HomeProjectV2 extends ProjectBinding {
  sharedDirectories: string[];
  verifyCommand: string | null;
}
export interface RegisterProjectInputV2 {
  id?: string; name: string; path: string; squad?: string; leader?: string;
  mode?: "solo" | "squad"; sharedDirectories?: readonly string[]; setupHook?: string; verifyCommand?: string;
}
export interface RegisterProjectResultV2 { project: HomeProjectV2; created: boolean }
export interface SaveAgentInputV2 {
  id?: string; name: string; role?: string; harness?: HarnessId; permissionMode?: string; instructions: string;
  skills?: readonly string[]; locked?: boolean; model?: string; args?: readonly string[]; worktreePreference?: string;
}
export interface ApplyEvolutionWriteInput {
  relativePath: string; delta: EvolutionDelta; title: string; evolutionId: string;
  missionId: string; projectId: string; appliedAt: string; signal: string;
}
export interface ApplyEvolutionWriteResult {
  commitHash: string; baseCommit: string; relativePath: string;
  diffLines: { type: "ctx" | "add" | "del"; text: string }[]; tokenDelta: number;
}
export interface SeedRuleInput {
  id: string; title: string; rule: string; source: string;
  transcriptId?: string; candidateId?: string; redactions?: readonly string[];
}
export interface SeedRuleResult {
  rule: KnowledgeDoc; relativePath: string; baseCommit: string; commitHash: string; rawMarkdown: string;
}
export interface HomeReposSnapshotV2 {
  homeRepoPath: string; headCommit: string | null; rules: KnowledgeDoc[];
  notesByProject: Record<string, KnowledgeDoc[]>;
  skills: Awaited<ReturnType<HomeStoreReads["discoverSkills"]>>;
  agents: HomeAgentV2[];
  squads: Awaited<ReturnType<HomeStoreReads["listSquads"]>>;
  projects: HomeProjectV2[];
}

