export type HarnessId = "claude" | "codex" | "opencode" | "pi";

/** Whether an `Evolution` is in force, withdrawn by a human, or rolled back. */
export type EvolutionStatus = "applied" | "reverted" | "auto-reverted";

/** One line of the compact delta diff an `Evolution` record carries. */
export interface DiffLine {
  type: "ctx" | "add" | "del";
  text: string;
}

/* ---------------------------------------------------------------------------
 * Evolution (ADR-0005): autonomous, reversible knowledge refinement.
 * ------------------------------------------------------------------------- */

export type EvolutionOrigin = "reflection" | "onboarding" | "dream";
export type EvolutionTargetKind = "habit" | "agent" | "rule" | "note";
export type EvolutionDeltaKind = "append" | "replace" | "remove";
export type EvolutionAuthorityImpact = "none" | "reinforce" | "weaken";
export type EvolutionSignal =
  | "clean-acceptance"
  | "human-intervention"
  | "review-rejection"
  | "manual-revert"
  | "friction"
  | "idle-dream"
  | "onboarding-import";

/** One atomic rule-line edit: it names at most one existing line and adds one. */
export interface EvolutionDelta {
  kind: EvolutionDeltaKind;
  /** The exact existing line a `replace`/`remove` targets. */
  target: string | null;
  /** The single new rule line an `append`/`replace` contributes. */
  content: string | null;
  occurrence?: number | null;
}

/** One Home Repo document an Evolution is allowed to refine. */
export interface EvolutionTargetDocument {
  kind: EvolutionTargetKind;
  id: string;
  relativePath: string;
  locked: boolean;
  archived?: boolean;
  raw: string;
  /** The Markdown body (everything after the frontmatter). */
  body: string;
  title: string;
}

export type EvolutionGuardrailCode =
  | "unknown_target"
  | "path_escape"
  | "locked_target"
  | "full_file_rewrite"
  | "permission_escalation"
  | "safety_guardrail"
  | "reserved_frontmatter"
  | "delta_target_missing"
  | "delta_target_ambiguous"
  | "duplicate_rule"
  | "empty_delta";

/** One reason a proposed Evolution was refused before a byte was written. */
export interface EvolutionGuardrailViolation {
  code: EvolutionGuardrailCode;
  message: string;
}

/**
 * One applied (or reverted) Evolution (Brain v2, `evolutions_v2`): a real Home
 * Repo commit plus the deterministic evidence the Daemon attributed it to.
 *
 * Brain v2 deliberately drops the v1 `targetKind`/`targetId`/`evidence` payload:
 * the target IS `targetPath`, and provenance lives in `context_provenance_v2`.
 */
export interface EvolutionRecord {
  id: string;
  missionId: string;
  projectId: string;
  /** Home-Repo-relative POSIX path the commit refined. */
  targetPath: string;
  title: string;
  signal: EvolutionSignal;
  delta: EvolutionDelta;
  commitHash: string;
  status: EvolutionStatus;
  revertCommit: string | null;
  rollbackReason: string | null;
  /** `onboarding` seeds are user-approved preferences, never auto-rolled back. */
  origin: EvolutionOrigin;
  appliedAt: string;
  revertedAt: string | null;
}

export type EvolutionEventType =
  | "evolution.applied"
  | "evolution.reverted"
  | "evolution.auto-reverted"
  | "evolution.revert-failed"
  | "evolution.skipped";

/** One live Evolution event; an Evolution outlives the Mission that made it. */
export interface EvolutionEvent {
  type: EvolutionEventType;
  missionId: string;
  evolution: EvolutionRecord | null;
  reason: string | null;
  createdAt: string;
}

