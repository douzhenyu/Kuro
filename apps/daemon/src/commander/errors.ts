import type { MissionState } from "@kuro/core";

/**
 * A control-plane action was invoked while the Mission was not in a state that
 * admits it. The Daemon, never the Harness, decides which state is legal.
 */
export class MissionStateError extends Error {
  readonly missionId: string;
  readonly state: MissionState;
  readonly action: string;
  readonly allowed: readonly MissionState[];

  constructor(
    missionId: string,
    state: MissionState,
    action: string,
    allowed: readonly MissionState[],
  ) {
    super(
      `Mission ${missionId} is ${state}; ${action} requires ${allowed.join(" or ")}`,
    );
    this.name = "MissionStateError";
    this.missionId = missionId;
    this.state = state;
    this.action = action;
    this.allowed = allowed;
  }
}

/** Work is still running, so a Git-level action would race it. */
export class MissionBusyError extends Error {
  readonly missionId: string;
  readonly detail: string;

  constructor(missionId: string, detail: string) {
    super(`Mission ${missionId} is busy: ${detail}`);
    this.name = "MissionBusyError";
    this.missionId = missionId;
    this.detail = detail;
  }
}

/** A review named a Worker Run that is not a read-only audit. */
export class ReviewerPermissionError extends Error {
  readonly workerRunId: string;
  readonly permissionMode: string;

  constructor(workerRunId: string, permissionMode: string) {
    super(
      `Worker Run ${workerRunId} cannot be cited as Reviewer evidence: it ran with ${permissionMode}, not read-only`,
    );
    this.name = "ReviewerPermissionError";
    this.workerRunId = workerRunId;
    this.permissionMode = permissionMode;
  }
}

/** There is no integrated delivery to inspect, merge, or accept. */
export class IntegrationUnavailableError extends Error {
  readonly missionId: string;
  readonly detail: string;

  constructor(missionId: string, detail: string) {
    super(`Mission ${missionId} has no acceptable integration: ${detail}`);
    this.name = "IntegrationUnavailableError";
    this.missionId = missionId;
    this.detail = detail;
  }
}

/**
 * The primary checkout has uncommitted work. Kuro never stashes, resets, or
 * merges over it: the user is offered keep-as-branch or PR handoff instead.
 */
export class PrimaryCheckoutDirtyError extends Error {
  readonly repoPath: string;
  readonly modifiedFiles: readonly string[];

  constructor(repoPath: string, modifiedFiles: readonly string[]) {
    super(
      `Primary checkout ${repoPath} has uncommitted changes (${modifiedFiles.join(", ")}); keep the branch or hand off a PR instead of merging`,
    );
    this.name = "PrimaryCheckoutDirtyError";
    this.repoPath = repoPath;
    this.modifiedFiles = modifiedFiles;
  }
}

/** The primary branch could not accept the integration branch cleanly. */
export class PrimaryMergeConflictError extends Error {
  readonly repoPath: string;
  readonly detail: string;

  constructor(repoPath: string, detail: string) {
    super(`Primary checkout ${repoPath} cannot accept the integration: ${detail}`);
    this.name = "PrimaryMergeConflictError";
    this.repoPath = repoPath;
    this.detail = detail;
  }
}

/** A proposed dispatch plan is not executable as written. */
export class PlanValidationError extends Error {
  readonly missionId: string;
  readonly detail: string;

  constructor(missionId: string, detail: string) {
    super(`Mission ${missionId} cannot accept this dispatch plan: ${detail}`);
    this.name = "PlanValidationError";
    this.missionId = missionId;
    this.detail = detail;
  }
}

/** A plan was acted on after it was already replaced by a newer revision. */
export class MissionPlanNotFoundError extends Error {
  readonly missionId: string;

  constructor(missionId: string) {
    super(`Mission ${missionId} has no pending dispatch plan`);
    this.name = "MissionPlanNotFoundError";
    this.missionId = missionId;
  }
}
