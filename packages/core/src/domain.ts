/**
 * Runtime-agnostic domain shapes shared by the Daemon, the Desktop app, and the
 * tests. The Home Repo document contracts live in `workspace.ts`, the Mission
 * state machine in `mission.ts`, and autonomous evolution in `evolution.ts`.
 */

export type HarnessId = "claude" | "codex" | "opencode" | "pi";

export interface HarnessInfo {
  id: HarnessId;
  name: string;
  shortName: string;
  version: string;
  protocol: "ACP" | "CLI";
  /** Subtle semantic accent used for badges and handoff dividers */
  accentHex: string;
  bgTintClass: string;
  textClass: string;
  dotClass: string;
  tagline: string;
}

/** The Daemon-maintained Mission Brief (CONTEXT.md), owned by no Harness. */
export interface ThreadBrief {
  goal: string;
  settledDecisions: string[];
  workspaceState: {
    branch: string;
    modifiedFiles: string[];
    statusSummary: string;
  };
}

/** Whether an `Evolution` is in force, withdrawn by a human, or rolled back. */
export type EvolutionStatus = "applied" | "reverted" | "auto-reverted";

/** One line of the compact delta diff an `Evolution` record carries. */
export interface DiffLine {
  type: "ctx" | "add" | "del";
  text: string;
}
