import { z } from "zod";
import type { HarnessId } from "../domain.ts";
import { harnessIdSchema } from "../harness.ts";

/**
 * Brain Layer v2 contracts (ADR-0015, `docs/architecture/brain-v2.md` §2–§4).
 *
 * Everything in this module is PURE: no filesystem, no SQLite, no Git. The
 * Daemon supplies the data and `@kuro/core` decides what the external context
 * looks like, so the Desktop (M2) can render the same contract without a
 * second implementation.
 */

/** Deterministic hard cap on inlined `rules/` bytes (24 KB). */
export const DEFAULT_RULES_MAX_BYTES = 24 * 1024;
/** Deterministic hard cap on inlined `rules/` lines (300). */
export const DEFAULT_RULES_MAX_LINES = 300;
/** Rolling cap for `MissionBriefV2.decisions`; older entries archive. */
export const MISSION_BRIEF_MAX_DECISIONS = 30;
/** Rolling cap for `MissionBriefV2.rejected`; older entries archive. */
export const MISSION_BRIEF_MAX_REJECTED = 20;
/** Rolling cap for `MissionBriefV2.artifacts`; older entries archive. */
export const MISSION_BRIEF_MAX_ARTIFACTS = 30;
/** A `fresh`/`handoff` turn carries at most this many canonical turn tails. */
export const MAX_FRESH_RECENT_TURNS = 2;

/** The two always-available kinds of Home Repo knowledge document. */
export type KnowledgeDocKind = "rule" | "note";

/** One Home Repo knowledge document resolved for external context. */
export interface KnowledgeDoc {
  id: string;
  kind: KnowledgeDocKind;
  scope: "global" | "project";
  /** Owning Project id for a project-scoped document, else `null`. */
  projectId: string | null;
  /** Home-Repo-relative POSIX path (`rules/x.md`, `projects/<dir>/notes/y.md`). */
  relativePath: string;
  title: string;
  summary: string;
  body: string;
  locked: boolean;
  /** UTF-8 size of the whole on-disk document. */
  sizeBytes: number;
  lineCount: number;
  updatedAt?: string;
}

export const knowledgeDocKindSchema = z.enum(["rule", "note"]);
export const knowledgeDocSchema = z.object({
  id: z.string().min(1),
  kind: knowledgeDocKindSchema,
  scope: z.enum(["global", "project"]),
  projectId: z.string().min(1).nullable(),
  relativePath: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  body: z.string(),
  locked: z.boolean(),
  sizeBytes: z.number().int().min(0),
  lineCount: z.number().int().min(1),
  updatedAt: z.string().min(1).optional(),
});

/** One line of the progressive-disclosure catalog in the static prefix. */
export interface ContextCatalogEntry {
  path: string;
  kind: "note" | "rule" | "skill" | "squad";
  title: string;
  summary: string;
}

/** One subordinate's structured delivery, shared through the Mission Brief. */
export interface MissionArtifactV2 {
  taskId: string;
  agentId: string;
  role: string;
  summary: string;
  /** Produced document paths or changed files. */
  paths: string[];
  /** Daemon-enforced checkpoint / delivery commit. */
  commit: string | null;
  createdAt: string;
}

export const missionArtifactV2Schema = z.object({
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  role: z.string().min(1),
  summary: z.string(),
  paths: z.array(z.string()),
  commit: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
});

/**
 * The shared hot state of ONE Mission, versioned with CAS.
 *
 * `goal`, `acceptanceCriteria`, and `constraints` are frozen/user-owned and are
 * NEVER truncated. `decisions`, `rejected`, and `artifacts` roll over into
 * `mission_brief_archive_v2` so a long Mission cannot grow without bound.
 */
export interface MissionBriefV2 {
  missionId: string;
  projectId: string;
  version: number;
  goal: string;
  acceptanceCriteria: string[];
  constraints: string[];
  decisions: string[];
  rejected: string[];
  verification: string | null;
  artifacts: MissionArtifactV2[];
  updatedAt: string;
}

export const missionBriefV2Schema = z.object({
  missionId: z.string().min(1),
  projectId: z.string().min(1),
  version: z.number().int().min(1),
  goal: z.string(),
  acceptanceCriteria: z.array(z.string()),
  constraints: z.array(z.string()),
  decisions: z.array(z.string()),
  rejected: z.array(z.string()),
  verification: z.string().nullable(),
  artifacts: z.array(missionArtifactV2Schema),
  updatedAt: z.string().min(1),
});

/** One append-only delta applied under a version check. */
export interface MissionBriefPatchV2 {
  goal?: string;
  acceptanceCriteria?: string[];
  addConstraints?: string[];
  addDecisions?: string[];
  addRejected?: string[];
  verification?: string | null;
  addArtifacts?: MissionArtifactV2[];
}

/** A rolling-cap overflow entry moved into the archive table. */
export interface MissionBriefOverflowItem {
  kind: "decision" | "rejected" | "artifact";
  payload: string | MissionArtifactV2;
}

/** A CAS write against a stale brief version. */
export class MissionBriefCasConflictError extends Error {
  readonly missionId: string;
  readonly expectedVersion: number;
  readonly actualVersion: number;

  constructor(
    missionId: string,
    expectedVersion: number,
    actualVersion: number,
  ) {
    super(
      `Mission brief ${missionId} is at version ${actualVersion}, not the expected ${expectedVersion}`,
    );
    this.name = "MissionBriefCasConflictError";
    this.missionId = missionId;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

function normalizeText(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Appends trimmed, non-empty values, skipping exact duplicates. */
function appendUnique(current: string[], additions: string[]): string[] {
  const next = [...current];
  for (const addition of additions) {
    const value = normalizeText(addition);
    if (value === null || next.includes(value)) continue;
    next.push(value);
  }
  return next;
}

function appendText(current: string[], additions: string[]): string[] {
  const next = [...current];
  for (const addition of additions) {
    const value = normalizeText(addition);
    if (value === null) continue;
    next.push(value);
  }
  return next;
}

/**
 * Applies one append-only patch and reports what rolled out of the rolling
 * caps. The newest entries are always kept; the oldest head entries are handed
 * back in history order so the caller can archive them verbatim.
 */
export function applyBriefPatch(
  current: MissionBriefV2,
  patch: MissionBriefPatchV2,
  nowIso: string,
): { next: MissionBriefV2; overflow: MissionBriefOverflowItem[] } {
  const overflow: MissionBriefOverflowItem[] = [];

  const decisions = appendText(current.decisions, patch.addDecisions ?? []);
  const rejected = appendText(current.rejected, patch.addRejected ?? []);
  const artifacts = [...current.artifacts, ...(patch.addArtifacts ?? [])];

  const keptDecisions = capRolling(
    decisions,
    MISSION_BRIEF_MAX_DECISIONS,
    (payload) => overflow.push({ kind: "decision", payload }),
  );
  const keptRejected = capRolling(
    rejected,
    MISSION_BRIEF_MAX_REJECTED,
    (payload) => overflow.push({ kind: "rejected", payload }),
  );
  const keptArtifacts = capRolling(
    artifacts,
    MISSION_BRIEF_MAX_ARTIFACTS,
    (payload) => overflow.push({ kind: "artifact", payload }),
  );

  const goal = normalizeText(patch.goal ?? "");
  const next: MissionBriefV2 = {
    missionId: current.missionId,
    projectId: current.projectId,
    version: current.version + 1,
    goal: goal ?? current.goal,
    acceptanceCriteria: appendUnique(
      current.acceptanceCriteria,
      patch.acceptanceCriteria ?? [],
    ),
    constraints: appendUnique(current.constraints, patch.addConstraints ?? []),
    decisions: keptDecisions,
    rejected: keptRejected,
    verification:
      patch.verification !== undefined
        ? patch.verification
        : current.verification,
    artifacts: keptArtifacts,
    updatedAt: nowIso,
  };
  return { next, overflow };
}

/** Drops the oldest head entries below `cap`, reporting each one. */
function capRolling<T>(
  items: T[],
  cap: number,
  onOverflow: (item: T) => void,
): T[] {
  if (items.length <= cap) return items;
  const overflowCount = items.length - cap;
  for (const item of items.slice(0, overflowCount)) onOverflow(item);
  return items.slice(overflowCount);
}

/** The external context handed to a `HarnessAdapter`. */
export interface BuiltExternalContextV2 {
  /** Byte-stable external prefix (role + rules + catalog). */
  staticPrefix: string;
  /** Volatile Mission state plus this turn's request. */
  dynamicSuffix: string;
  /** Exactly what the adapter receives (`native_resume` sends only the delta). */
  prompt: string;
  staticPrefixHash: string;
  provenance: {
    homeCommit: string | null;
    includedRuleIds: string[];
    demotedRuleIds: string[];
    catalogedPaths: string[];
  };
}

/** How one Harness can reach the control plane (`brain-v2.md` §4.1). */
export interface HarnessCapabilitiesV2 {
  writable: boolean;
  mcpTools: boolean;
  sessionResume: boolean;
  cliControl: boolean;
  notes: string;
}

/**
 * The explicit Harness capability matrix. Never assume the four Harnesses are
 * equivalent: Pi is a read-only participant, Codex/OpenCode reach the control
 * plane only through `kuro-ctl`, and only Claude Code speaks MCP natively.
 */
export const HARNESS_CAPABILITY_MATRIX: Record<HarnessId, HarnessCapabilitiesV2> = {
  claude: {
    writable: true,
    mcpTools: true,
    sessionResume: true,
    cliControl: true,
    notes: "Preferred: native MCP tools with --resume for continuity (kuro-ctl as fallback).",
  },
  codex: {
    writable: true,
    mcpTools: false,
    sessionResume: false,
    cliControl: true,
    notes: "Control plane via kuro-ctl and environment variables; multi-turn sends Brief + last 1-2 turns.",
  },
  opencode: {
    writable: true,
    mcpTools: false,
    sessionResume: false,
    cliControl: true,
    notes: "Control plane via kuro-ctl and environment variables; multi-turn sends Brief + last 1-2 turns.",
  },
  pi: {
    writable: false,
    mcpTools: false,
    sessionResume: false,
    cliControl: true,
    notes: "Read-only/limited: suited to research and review roles; never a writable Builder.",
  },
};

/** The permission boundary of one proposed team member. */
export const launchPermissionModeSchema = z.enum([
  "read-only",
  "docs-write",
  "workspace-write",
]);

export type LaunchPermissionMode = z.infer<typeof launchPermissionModeSchema>;

/** One proposed team member on the editable startup card. */
export const launchTeamMemberSchema = z.object({
  name: z.string().trim().min(1).max(160),
  role: z.string().trim().max(400).default(""),
  harness: harnessIdSchema.default("claude"),
  skills: z.array(z.string().trim().min(1)).max(20).default([]),
  permissionMode: launchPermissionModeSchema.default("read-only"),
  /** Optional per-member model override, passed to the Harness CLI. */
  model: z.string().trim().min(1).max(200).optional(),
});

export type LaunchTeamMember = z.infer<typeof launchTeamMemberSchema>;

/** The editable Solo/Squad startup proposal approved before any workspace work. */
export const launchProposalSchema = z.object({
  mode: z.enum(["solo", "squad"]),
  workspace: z.string().trim().min(1).max(2000),
  brief: z.object({
    goal: z.string().trim().min(1).max(20_000),
    acceptanceCriteria: z.array(z.string().trim().min(1)).max(100).default([]),
  }),
  teamDraft: z.object({
    leader: launchTeamMemberSchema,
    members: z.array(launchTeamMemberSchema).max(16).default([]),
  }),
});

export type LaunchProposal = z.infer<typeof launchProposalSchema>;

/** `read_context({ target })` — one Home Repo path or `mission:<id>`. */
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

/** `search_missions({ query, files?, limit? })`. */
export const searchMissionsInputSchema = z.object({
  query: z.string().trim().min(1).max(500),
  files: z.array(z.string().trim().min(1)).max(20).optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

export type SearchMissionsInput = z.infer<typeof searchMissionsInputSchema>;

export const missionSearchHitSchema = z.object({
  missionId: z.string(),
  projectId: z.string(),
  goal: z.string(),
  verification: z.string().nullable(),
  matchedPaths: z.array(z.string()),
  decisionsPreview: z.array(z.string()),
  updatedAt: z.string(),
  score: z.number(),
});

export type MissionSearchHit = z.infer<typeof missionSearchHitSchema>;

export const searchMissionsResultSchema = z.object({
  hits: z.array(missionSearchHitSchema),
});

export type SearchMissionsResult = z.infer<typeof searchMissionsResultSchema>;
