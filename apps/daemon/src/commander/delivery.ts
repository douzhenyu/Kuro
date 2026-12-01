import { randomUUID } from "node:crypto";
import { devNull } from "node:os";
import {
  isInflightWorkerRunState,
  isTerminalMissionState,
  type AcceptanceAction,
  type AcceptanceStrategy,
  type ChangeSetRecord,
  type CrossMissionFileOverlap,
  type MissionAcceptanceResult,
  type MissionAcceptanceView,
  type MissionCompleteInput,
  type MissionIntegrateInput,
  type MissionIntegrateResult,
  type MissionIntegrationConflict,
  type MissionEventType,
  type MissionIntegrationRecord,
  type MissionState,
  type HarnessId,
  type MissionVerifyInput,
  type MissionVerifyResult,
  type ProjectBinding,
  type PullRequestHandoff,
} from "@kuro/core";
import { git, gitHead, parseGitPorcelainZ } from "../git.ts";
import type { MissionEventBus } from "../eventBus.ts";
import type { HomeRepo } from "../homeRepo.ts";
import type { RuntimeStore } from "../store.ts";
import type { ContinuityRunner } from "../continuityRunner.ts";
import {
  ChangeSetNotFoundError,
  CommanderScopeError,
  WorkerRunNotFoundError,
  type WorkerDispatchService,
} from "./dispatch.ts";
import { commitMissionEvents } from "./events.ts";
import {
  IntegrationUnavailableError,
  MissionBusyError,
  MissionStateError,
  PrimaryCheckoutDirtyError,
  PrimaryMergeConflictError,
  ReviewerPermissionError,
} from "./errors.ts";
import type { WorktreeManager } from "./worktree.ts";

/** A rejection beyond this many attempts is left to the human, not looped. */
const DEFAULT_MAX_REWORK_ATTEMPTS = 3;

/** Git hooks are disabled for every Daemon-authored merge commit. */
const DISABLED_HOOKS = `core.hooksPath=${devNull}`;

export interface MissionDeliveryServiceOptions {
  store: RuntimeStore;
  homeRepo: HomeRepo;
  bus: MissionEventBus;
  worktrees: WorktreeManager;
  dispatch: WorkerDispatchService;
  continuity: ContinuityRunner;
  /** Daemon-enforced cap on automatic rework attempts per Mission. */
  maxReworkAttempts?: number;
  idFactory?: () => string;
  now?: () => Date;
}

export interface DeliverableAction {
  missionId: string;
  missionState: MissionState;
  /** Present only for a polish request: the Leader turn was started. */
  polishStarted: boolean;
}

/**
 * The Squad delivery boundary (ADR-0007): multi-ChangeSet integration, the
 * read-only Reviewer audit and its bounded rework loop, and the safe final
 * acceptance handoff. Every Git operation runs under Daemon control, refuses to
 * touch a dirty primary checkout, and aborts a failed merge without leaving a
 * half-merged branch behind.
 */
export class MissionDeliveryService {
  private readonly store: RuntimeStore;
  private readonly homeRepo: HomeRepo;
  private readonly bus: MissionEventBus;
  private readonly worktrees: WorktreeManager;
  private readonly dispatch: WorkerDispatchService;
  private readonly continuity: ContinuityRunner;
  private readonly maxReworkAttempts: number;
  private readonly idFactory: () => string;
  private readonly now: () => Date;
  /** One Mission integration may run at a time; Git operations are not reentrant. */
  private readonly integrating = new Set<string>();
  /** One audit at a time, so a doubled call cannot consume two rework slots. */
  private readonly verifying = new Set<string>();
  /** One acceptance handoff at a time, so a doubled call cannot merge twice. */
  private readonly accepting = new Set<string>();

  constructor(options: MissionDeliveryServiceOptions) {
    this.store = options.store;
    this.homeRepo = options.homeRepo;
    this.bus = options.bus;
    this.worktrees = options.worktrees;
    this.dispatch = options.dispatch;
    this.continuity = options.continuity;
    this.maxReworkAttempts =
      options.maxReworkAttempts ?? DEFAULT_MAX_REWORK_ATTEMPTS;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date());
  }

  // ---------------------------------------------------------------------------
  // Integration
  // ---------------------------------------------------------------------------

  /**
   * Merges every ChangeSet of the Mission into `kuro/<mission-id>/integration`.
   * File-scope overlaps are refused before Git runs, a real Git conflict is
   * aborted and reported, and neither case leaves an integration branch (or a
   * half-merged checkout) behind.
   */
  async integrate(
    missionId: string,
    input: MissionIntegrateInput = {},
  ): Promise<MissionIntegrateResult> {
    const mission = this.requireMission(missionId);
    if (mission.state !== "executing" && mission.state !== "verifying") {
      throw new MissionStateError(missionId, mission.state, "mission_integrate", [
        "executing",
        "verifying",
      ]);
    }
    if (this.integrating.has(missionId)) {
      throw new MissionBusyError(missionId, "an integration is already running");
    }
    this.assertNoInflightWorkerRuns(missionId);
    const changeSets = latestChangeSetPerTask(
      this.store.listChangeSets(missionId),
    );
    if (changeSets.length === 0) {
      throw new IntegrationUnavailableError(
        missionId,
        "it has not produced any ChangeSet",
      );
    }
    // Claim the Mission BEFORE awaiting the Home Repo, so two concurrent
    // `mission_integrate` calls can never race the same Git branch and worktree.
    this.integrating.add(missionId);
    try {
      const project = await this.homeRepo.requireProject(mission.projectId);
      return await this.mergeChangeSets(
        missionId,
        mission.state,
        project,
        changeSets,
        input,
      );
    } finally {
      this.integrating.delete(missionId);
    }
  }

  private async mergeChangeSets(
    missionId: string,
    missionState: MissionState,
    project: ProjectBinding,
    changeSets: ChangeSetRecord[],
    input: MissionIntegrateInput,
  ): Promise<MissionIntegrateResult> {
    const branch = this.worktrees.integrationBranchFor(missionId);
    const baseCommit = changeSets[0]?.baseCommit ?? "";
    const allFiles = [...new Set(changeSets.flatMap((cs) => cs.changedFiles))].sort();
    const crossMissionOverlaps = this.crossMissionOverlaps(
      missionId,
      project.id,
      allFiles,
    );

    // File-scope overlap is decided before Git runs: two deliveries owning the
    // same file must be reconciled by a human/Leader, never silently merged.
    const overlaps = fileScopeOverlaps(changeSets);
    if (overlaps.length > 0) {
      return this.recordConflict(missionId, missionState, project, {
        branch,
        baseCommit,
        conflicts: overlaps,
        crossMissionOverlaps,
        note: input.note ?? null,
      });
    }

    let provision: { repoPath: string; worktreePath: string; branch: string };
    try {
      provision = await this.worktrees.provisionIntegration({
        repoPath: project.path,
        missionId,
        baseCommit,
      });
    } catch (error) {
      // A repository that cannot even host the branch is an infrastructure
      // failure, not a conflict: no integration record pretends otherwise.
      throw new IntegrationUnavailableError(
        missionId,
        error instanceof Error ? error.message : String(error),
      );
    }

    for (const changeSet of changeSets) {
      try {
        await git(provision.worktreePath, [
          "-c",
          DISABLED_HOOKS,
          "merge",
          "--no-ff",
          "--no-edit",
          "-m",
          `kuro: integrate ${changeSet.id} into ${branch}`,
          changeSet.headCommit,
        ]);
      } catch (error) {
        const conflicted = await git(
          provision.worktreePath,
          ["diff", "--name-only", "--diff-filter=U", "-z"],
          { trim: false },
        )
          .then((output) => output.split("\0").filter((path) => path !== ""))
          .catch(() => [] as string[]);
        await git(provision.worktreePath, ["merge", "--abort"]).catch(() => {
          // A merge that never started has nothing to abort.
        });
        await this.worktrees
          .releaseIntegration({
            repoPath: provision.repoPath,
            missionId,
            deleteBranch: true,
          })
          .catch(() => {
            // Best effort: the conflict record is the authoritative outcome.
          });
        return this.recordConflict(missionId, missionState, project, {
          branch,
          baseCommit,
          conflicts: [
            {
              kind: "git_conflict",
              path: conflicted.length === 1 ? conflicted[0] ?? null : null,
              changeSetIds: [changeSet.id],
              detail:
                error instanceof Error ? error.message : String(error),
            },
            ...conflicted.map((path) => ({
              kind: "git_conflict" as const,
              path,
              changeSetIds: [changeSet.id],
              detail: `Git could not merge ${changeSet.id} cleanly at ${path}`,
            })),
          ],
          crossMissionOverlaps,
          note: input.note ?? null,
        });
      }
    }

    const headCommit = (await gitHead(provision.worktreePath)) ?? baseCommit;
    const changedFiles = await this.changedFilesBetween(
      provision.worktreePath,
      baseCommit,
      headCommit,
    );
    const finalOverlaps = this.crossMissionOverlaps(
      missionId,
      project.id,
      changedFiles,
    );

    const integration = commitMissionEvents(
      this.store,
      this.bus,
      missionId,
      (append) => {
        const integration = this.store.recordMissionIntegration({
          id: this.idFactory(),
          missionId,
          branch,
          baseCommit,
          headCommit,
          state: "merged",
          mergedChangeSetIds: changeSets.map((changeSet) => changeSet.id),
          changedFiles,
          conflicts: [],
          crossMissionOverlaps: finalOverlaps,
          worktreePath: provision.worktreePath,
        });
        append("mission.integrated", {
          integrationId: integration.id,
          branch: integration.branch,
          headCommit: integration.headCommit,
          mergedChangeSetIds: integration.mergedChangeSetIds,
          changedFiles: integration.changedFiles,
          crossMissionOverlaps: integration.crossMissionOverlaps,
          note: input.note ?? null,
        });
        return integration;
      },
    );

    return {
      missionId,
      missionState,
      merged: true,
      integration,
      warnings: crossMissionWarnings(finalOverlaps),
    };
  }

  /**
   * Records a refused/aborted integration and removes any branch a previous
   * attempt left behind, so a stale merge can never be accepted by accident.
   */
  private async recordConflict(
    missionId: string,
    missionState: MissionState,
    project: ProjectBinding,
    input: {
      branch: string;
      baseCommit: string;
      conflicts: MissionIntegrationConflict[];
      crossMissionOverlaps: CrossMissionFileOverlap[];
      note: string | null;
    },
  ): Promise<MissionIntegrateResult> {
    await this.worktrees
      .releaseIntegration({
        repoPath: project.path,
        missionId,
        deleteBranch: true,
      })
      .catch(() => {
        // A previous integration may never have existed.
      });
    const detail = input.conflicts
      .map((conflict) =>
        conflict.path === null
          ? `${conflict.kind}: ${conflict.detail}`
          : `${conflict.kind} on ${conflict.path}`,
      )
      .join("; ");
    const integration = commitMissionEvents(
      this.store,
      this.bus,
      missionId,
      (append) => {
        const integration = this.store.recordMissionIntegration({
          id: this.idFactory(),
          missionId,
          branch: input.branch,
          baseCommit: input.baseCommit,
          headCommit: input.baseCommit,
          state: "conflict",
          mergedChangeSetIds: [],
          changedFiles: [],
          conflicts: input.conflicts,
          crossMissionOverlaps: input.crossMissionOverlaps,
          worktreePath: null,
        });
        append("mission.integrated", {
          integrationId: integration.id,
          branch: integration.branch,
          state: integration.state,
          conflicts: integration.conflicts,
          crossMissionOverlaps: integration.crossMissionOverlaps,
          note: input.note,
        });
        this.recordFriction(
          missionId,
          "integration_conflict",
          `Integration aborted: ${detail}`,
          append,
        );
        return integration;
      },
    );
    return {
      missionId,
      missionState,
      merged: false,
      integration,
      warnings: [
        ...crossMissionWarnings(input.crossMissionOverlaps),
        ...input.conflicts.map((conflict) => conflict.detail),
      ],
    };
  }

  // ---------------------------------------------------------------------------
  // Reviewer audit and bounded rework
  // ---------------------------------------------------------------------------

  /**
   * Records one read-only Reviewer verdict. A rejection starts a rework Worker
   * Run attempt for the audited Task while the Daemon's own budget allows it;
   * once the budget is spent the Mission goes to human acceptance instead of
   * looping forever.
   */
  async verify(
    missionId: string,
    input: MissionVerifyInput,
    sessionId: string | null = null,
  ): Promise<MissionVerifyResult> {
    const mission = this.requireMission(missionId);
    if (mission.state !== "executing" && mission.state !== "verifying") {
      throw new MissionStateError(missionId, mission.state, "mission_verify", [
        "executing",
        "verifying",
      ]);
    }
    if (this.verifying.has(missionId)) {
      throw new MissionBusyError(missionId, "a Reviewer verdict is already being recorded");
    }
    this.verifying.add(missionId);
    try {
      return await this.recordVerdict(missionId, input, sessionId);
    } finally {
      this.verifying.delete(missionId);
    }
  }

  private async recordVerdict(
    missionId: string,
    input: MissionVerifyInput,
    sessionId: string | null,
  ): Promise<MissionVerifyResult> {
    this.assertNoInflightWorkerRuns(missionId);

    const changeSet = input.changeSetId
      ? this.requireChangeSet(missionId, input.changeSetId)
      : null;
    const integrated = changeSet === null;
    const integration = this.store.getMissionIntegration(missionId);
    if (integrated && (!integration || integration.state !== "merged")) {
      throw new IntegrationUnavailableError(
        missionId,
        "run mission_integrate before reviewing the integrated delivery",
      );
    }
    if (input.reviewerWorkerRunId) {
      const reviewerRun = this.store.getWorkerRun(input.reviewerWorkerRunId);
      if (!reviewerRun) {
        throw new WorkerRunNotFoundError(input.reviewerWorkerRunId);
      }
      if (reviewerRun.missionId !== missionId) {
        throw new CommanderScopeError(
          missionId,
          `Worker Run ${reviewerRun.id} belongs to another Mission`,
        );
      }
      if (reviewerRun.permissionMode !== "read-only") {
        throw new ReviewerPermissionError(
          input.reviewerWorkerRunId,
          reviewerRun.permissionMode,
        );
      }
    }

    const reworkTaskId =
      input.reworkTaskId ??
      changeSet?.taskId ??
      latestChangeSetTaskId(this.store.listChangeSets(missionId)) ??
      null;
    const priorRejections = this.store.countMissionRejections(missionId);
    const budgetExhausted =
      input.verdict === "rejected" &&
      priorRejections >= this.maxReworkAttempts;

    const review = commitMissionEvents(this.store, this.bus, missionId, (append) => {
      const current = this.requireMission(missionId);
      if (current.state !== "executing" && current.state !== "verifying") {
        throw new MissionStateError(missionId, current.state, "mission_verify", [
          "executing",
          "verifying",
        ]);
      }
      // The audit boundary itself is a state: executing -> verifying.
      if (current.state === "executing") {
        this.store.updateMissionState(missionId, "verifying");
        append("mission.state_changed", { from: "executing", to: "verifying" });
      }
      const review = this.store.createMissionReview({
        id: this.idFactory(),
        missionId,
        changeSetId: changeSet?.id ?? null,
        integrated,
        verdict: input.verdict,
        summary: input.summary,
        findings: input.findings,
        reviewerWorkerRunId: input.reviewerWorkerRunId ?? null,
        reworkTaskId,
      });
      append("mission.review_recorded", {
        reviewId: review.id,
        changeSetId: review.changeSetId,
        integrated: review.integrated,
        verdict: review.verdict,
        summary: review.summary,
        findings: review.findings,
        reviewerWorkerRunId: review.reviewerWorkerRunId,
      });

      if (input.verdict === "rejected") {
        this.recordFriction(
          missionId,
          "review_rejected",
          `Reviewer rejected ${changeSet ? `ChangeSet ${changeSet.id}` : "the integrated delivery"}: ${input.summary}`,
          append,
          changeSet?.workerRunId ?? null,
        );
        if (budgetExhausted) {
          this.store.updateMissionState(missionId, "awaiting_acceptance");
          append("mission.state_changed", {
            from: "verifying",
            to: "awaiting_acceptance",
          });
          this.recordFriction(
            missionId,
            "rework_budget_exhausted",
            `Rework budget exhausted after ${priorRejections} rejection(s); leaving the decision to the user`,
            append,
          );
        } else {
          this.store.updateMissionState(missionId, "executing");
          append("mission.state_changed", { from: "verifying", to: "executing" });
        }
      }
      return review;
    });

    if (input.verdict !== "rejected") {
      return {
        missionId,
        missionState: this.requireMission(missionId).state,
        review,
        reworkAllowed: false,
        reworkWorkerRunId: null,
        reworkAttempts: this.store.countMissionRejections(missionId),
        maxReworkAttempts: this.maxReworkAttempts,
        budgetExhausted: false,
      };
    }

    const reworkAttempts = this.store.countMissionRejections(missionId);
    if (budgetExhausted || reworkTaskId === null) {
      return {
        missionId,
        missionState: this.requireMission(missionId).state,
        review,
        reworkAllowed: false,
        reworkWorkerRunId: null,
        reworkAttempts,
        maxReworkAttempts: this.maxReworkAttempts,
        budgetExhausted,
      };
    }

    const reworkWorkerRunId = await this.startRework(
      missionId,
      reworkTaskId,
      changeSet,
      input,
      sessionId,
    );
    return {
      missionId,
      missionState: this.requireMission(missionId).state,
      review,
      reworkAllowed: reworkWorkerRunId !== null,
      reworkWorkerRunId,
      reworkAttempts,
      maxReworkAttempts: this.maxReworkAttempts,
      budgetExhausted: false,
    };
  }

  /**
   * Starts the next Worker Run attempt for a rejected delivery. The review
   * findings are appended to the Task's acceptance criteria so the rework Agent
   * receives them in its compiled Context Prompt instead of a bare retry.
   */
  private async startRework(
    missionId: string,
    taskId: string,
    changeSet: ChangeSetRecord | null,
    input: MissionVerifyInput,
    sessionId: string | null,
  ): Promise<string | null> {
    const task = this.store.getTask(taskId);
    if (!task || task.missionId !== missionId) return null;
    const workerRunId = changeSet?.workerRunId;
    const previous = workerRunId ? this.store.getWorkerRun(workerRunId) : null;
    const agentId =
      previous?.agentId ??
      this.store.listWorkerRunsForTask(task.id).at(-1)?.agentId ??
      null;
    if (agentId === null) return null;
    const findings = input.findings.length > 0 ? input.findings : [input.summary];
    this.store.setTaskAcceptanceCriteria(task.id, [
      ...task.acceptanceCriteria,
      ...findings.map((finding) => `Reviewer rework: ${finding}`),
    ]);
    try {
      const view = await this.dispatch.dispatch(
        missionId,
        {
          taskId: task.id,
          objective: task.objective,
          acceptanceCriteria: task.acceptanceCriteria,
          writeScope: task.writeScope,
          dependsOn: task.dependsOn,
          agentId,
          ...(previous ? { harnessId: previous.harnessId } : {}),
        },
        sessionId,
      );
      return view.workerRunId;
    } catch (error) {
      // A rework attempt that cannot be admitted is reported, not hidden: the
      // Leader can still dispatch one explicitly.
      console.error(
        `Rework dispatch for Mission ${missionId}, Task ${task.id} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Leader completion and the human acceptance boundary
  // ---------------------------------------------------------------------------

  /** Moves a verified delivery to the human acceptance boundary. */
  async complete(
    missionId: string,
    input: MissionCompleteInput = {},
  ): Promise<{ missionState: MissionState; acceptance: MissionAcceptanceView }> {
    const mission = this.requireMission(missionId);
    if (mission.state !== "executing" && mission.state !== "verifying") {
      throw new MissionStateError(missionId, mission.state, "mission_complete", [
        "executing",
        "verifying",
      ]);
    }
    this.assertNoInflightWorkerRuns(missionId);
    const tasks = this.store.listTasks(missionId);
    const unfinished = tasks.filter(
      (task) => task.state === "pending" || task.state === "running",
    );
    if (unfinished.length > 0) {
      throw new MissionBusyError(
        missionId,
        `Task ${unfinished[0]?.id ?? "unknown"} is still ${unfinished[0]?.state ?? "pending"}`,
      );
    }
    const changeSets = this.store.listChangeSets(missionId);
    if (changeSets.length === 0) {
      // A Mission that produced no ChangeSet has no delivery to accept; it is
      // complete as soon as the Leader declares it.
      commitMissionEvents(this.store, this.bus, missionId, (append) => {
        const current = this.requireMission(missionId);
        const completed = this.store.updateMissionState(missionId, "completed", {
          completedAt: this.now().toISOString(),
        });
        append("mission.state_changed", {
          from: current.state,
          to: completed.state,
          summary: input.summary ?? null,
        });
        append("mission.completed", { summary: input.summary ?? null });
      });
      return {
        missionState: this.requireMission(missionId).state,
        acceptance: await this.acceptance(missionId),
      };
    }
    const integration = this.store.getMissionIntegration(missionId);
    if (!integration || integration.state !== "merged") {
      throw new IntegrationUnavailableError(
        missionId,
        "run mission_integrate and resolve any conflict first",
      );
    }
    commitMissionEvents(this.store, this.bus, missionId, (append) => {
      const current = this.requireMission(missionId);
      this.store.updateMissionState(missionId, "awaiting_acceptance");
      append("mission.state_changed", {
        from: current.state,
        to: "awaiting_acceptance",
        summary: input.summary ?? null,
      });
    });
    return {
      missionState: this.requireMission(missionId).state,
      acceptance: await this.acceptance(missionId),
    };
  }

  /** The current acceptance boundary: what can be merged or handed off. */
  async acceptance(missionId: string): Promise<MissionAcceptanceView> {
    const mission = this.requireMission(missionId);
    const project = await this.homeRepo.requireProject(mission.projectId);
    const primary = await readPrimaryStateAsync(project.path);
    return this.buildAcceptanceView(
      missionId,
      mission.state,
      this.store.getMissionIntegration(missionId),
      primary,
    );
  }

  private buildAcceptanceView(
    missionId: string,
    missionState: MissionState,
    integration: MissionIntegrationRecord | null,
    primary: PrimaryState | null,
  ): MissionAcceptanceView {
    const hasMergedIntegration = integration?.state === "merged";
    const awaiting = missionState === "awaiting_acceptance";
    const availableActions: AcceptanceAction[] = [];
    const blockedReasons: string[] = [];
    if (awaiting) {
      if (hasMergedIntegration) {
        if (primary === null) {
          blockedReasons.push("The Project checkout could not be inspected");
        } else if (primary.dirty) {
          blockedReasons.push(
            "The primary checkout has uncommitted changes; keep the branch or hand off a PR",
          );
        } else if (primary.branch === null) {
          blockedReasons.push("The primary checkout is detached");
        } else {
          availableActions.push("merge");
        }
        availableActions.push("keep_branch", "pr_handoff");
      } else {
        blockedReasons.push(
          "No merged integration exists; run mission_integrate first",
        );
      }
      availableActions.push("polish");
    } else {
      blockedReasons.push(`Mission is ${missionState}, not awaiting_acceptance`);
    }
    return {
      missionId,
      missionState,
      integrationBranch: integration?.branch ?? null,
      integrationWorktreePath:
        integration?.state === "merged" ? (integration.worktreePath ?? null) : null,
      integrationState: integration?.state ?? null,
      conflicts: integration?.conflicts ?? [],
      crossMissionOverlaps: integration?.crossMissionOverlaps ?? [],
      changedFiles: integration?.changedFiles ?? [],
      primaryBranch: primary?.branch ?? null,
      primaryDirty: primary?.dirty ?? false,
      primaryModifiedFiles: primary?.modifiedFiles ?? [],
      availableActions,
      blockedReasons,
    };
  }

  /**
   * Final delivery. `merge` requires a clean primary checkout and refuses to
   * clobber one that is dirty; `keep_branch` and `pr_handoff` are the honest
   * alternatives. Every strategy removes the managed integration checkout, and
   * a merge also deletes the branch it just landed.
   */
  async accept(
    missionId: string,
    strategy: AcceptanceStrategy,
    input: { message?: string; note?: string; title?: string; body?: string } = {},
  ): Promise<MissionAcceptanceResult> {
    const mission = this.requireMission(missionId);
    if (mission.state !== "awaiting_acceptance") {
      throw new MissionStateError(missionId, mission.state, "acceptance", [
        "awaiting_acceptance",
      ]);
    }
    if (this.accepting.has(missionId)) {
      throw new MissionBusyError(missionId, "an acceptance handoff is already running");
    }
    this.accepting.add(missionId);
    try {
      return await this.finishAcceptance(missionId, strategy, input);
    } finally {
      this.accepting.delete(missionId);
    }
  }

  private async finishAcceptance(
    missionId: string,
    strategy: AcceptanceStrategy,
    input: { message?: string; note?: string; title?: string; body?: string },
  ): Promise<MissionAcceptanceResult> {
    const mission = this.requireMission(missionId);
    const integration = this.store.getMissionIntegration(missionId);
    if (!integration || integration.state !== "merged") {
      throw new IntegrationUnavailableError(
        missionId,
        "no merged integration is available to accept",
      );
    }
    const project = await this.homeRepo.requireProject(mission.projectId);
    const primary = await readPrimaryStateAsync(project.path);
    let commit: string | null = null;
    let pullRequest: PullRequestHandoff | null = null;
    let branchDeleted = false;

    if (strategy === "merge") {
      if (primary.branch === null) {
        throw new PrimaryMergeConflictError(
          project.path,
          "the primary checkout is detached",
        );
      }
      if (primary.dirty) {
        throw new PrimaryCheckoutDirtyError(project.path, primary.modifiedFiles);
      }
      await this.mergeIntoPrimary(project, integration, input.message);
      commit = await gitHead(project.path);
      await this.worktrees.releaseIntegration({
        repoPath: project.path,
        missionId,
        deleteBranch: true,
      });
      branchDeleted = true;
    } else {
      await this.worktrees.releaseIntegration({
        repoPath: project.path,
        missionId,
        deleteBranch: false,
      });
      if (strategy === "pr_handoff") {
        pullRequest = buildPullRequestHandoff(
          integration,
          primary.branch ?? "main",
          input.title,
          input.body,
          mission.objective,
        );
      }
    }

    const acceptance = commitMissionEvents(this.store, this.bus, missionId, (append) => {
      const current = this.requireMission(missionId);
      const acceptance = this.store.recordMissionAcceptance({
        id: this.idFactory(),
        missionId,
        strategy,
        branch: integration.branch,
        primaryBranch: primary.branch,
        commit,
        note: input.note ?? null,
      });
      // The disposable integration checkout is gone; the branch (if kept) is
      // still named by the acceptance record.
      this.store.clearMissionIntegrationWorktree(missionId);
      const completed = this.store.updateMissionState(missionId, "completed", {
        completedAt: this.now().toISOString(),
      });
      append("mission.accepted", {
        acceptanceId: acceptance.id,
        strategy,
        branch: acceptance.branch,
        primaryBranch: acceptance.primaryBranch,
        commit: acceptance.commit,
      });
      append("mission.state_changed", {
        from: current.state,
        to: completed.state,
      });
      append("mission.completed", { acceptanceId: acceptance.id });
      return acceptance;
    });

    return {
      mission: this.requireMission(missionId),
      acceptance,
      pullRequest,
      cleanup: { worktreeRemoved: true, branchDeleted },
    };
  }

  private async mergeIntoPrimary(
    project: ProjectBinding,
    integration: MissionIntegrationRecord,
    message?: string,
  ): Promise<void> {
    const repoPath = project.path;
    const branchRef = `refs/heads/${integration.branch}`;
    try {
      await git(repoPath, ["rev-parse", "--verify", branchRef]);
    } catch {
      throw new IntegrationUnavailableError(
        integration.missionId,
        `integration branch ${integration.branch} no longer exists`,
      );
    }
    const mergeMessage =
      message ?? `chore(mission): accept ${integration.missionId}`;
    const fastForwardable = await git(repoPath, [
      "merge-base",
      "--is-ancestor",
      "HEAD",
      integration.branch,
    ])
      .then(() => true)
      .catch(() => false);
    try {
      if (fastForwardable) {
        await git(repoPath, [
          "-c",
          DISABLED_HOOKS,
          "merge",
          "--ff-only",
          integration.branch,
        ]);
        return;
      }
      await git(repoPath, [
        "-c",
        DISABLED_HOOKS,
        "merge",
        "--no-ff",
        "--no-edit",
        "-m",
        mergeMessage,
        integration.branch,
      ]);
    } catch (error) {
      await git(repoPath, ["merge", "--abort"]).catch(() => {
        // A fast-forward failure has no in-progress merge to abort.
      });
      throw new PrimaryMergeConflictError(
        repoPath,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /**
   * A follow-up polish request stays inside the same Mission and re-enters
   * execution so the Leader can dispatch the extra work; the Mission returns to
   * the acceptance boundary when that Leader turn settles.
   */
  async polish(
    missionId: string,
    input: { message: string; harnessId?: HarnessId },
  ): Promise<DeliverableAction> {
    const mission = this.requireMission(missionId);
    if (mission.state !== "awaiting_acceptance") {
      throw new MissionStateError(missionId, mission.state, "a polish request", [
        "awaiting_acceptance",
      ]);
    }
    commitMissionEvents(this.store, this.bus, missionId, (append) => {
      this.store.updateMissionState(missionId, "executing");
      append("mission.state_changed", {
        from: "awaiting_acceptance",
        to: "executing",
      });
      append("mission.follow_up_requested", {
        message: input.message,
        polish: true,
      });
    });
    const run = this.continuity.followUp(
      missionId,
      {
        message: input.message,
        ...(input.harnessId ? { harnessId: input.harnessId } : {}),
      },
      { allowExecuting: true },
    );
    void run
      .then(() => this.finishPolish(missionId))
      .catch((error: unknown) => this.finishPolish(missionId, error));
    return {
      missionId,
      missionState: this.requireMission(missionId).state,
      polishStarted: true,
    };
  }

  /** Returns a polished Mission to the human acceptance boundary. */
  private finishPolish(missionId: string, error?: unknown): void {
    const mission = this.store.getMission(missionId);
    if (!mission || mission.state !== "executing") return;
    try {
      commitMissionEvents(this.store, this.bus, missionId, (append) => {
        this.store.updateMissionState(missionId, "awaiting_acceptance");
        append("mission.state_changed", {
          from: "executing",
          to: "awaiting_acceptance",
        });
        if (error !== undefined) {
          this.recordFriction(
            missionId,
            "acceptance_blocked",
            `Polish request failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
            append,
          );
        }
      });
    } catch (caught) {
      console.error(
        `Mission ${missionId} could not return to acceptance after polish: ${
          caught instanceof Error ? caught.message : String(caught)
        }`,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private assertNoInflightWorkerRuns(missionId: string): void {
    const inflight = this.store
      .listWorkerRuns(missionId)
      .find((workerRun) => isInflightWorkerRunState(workerRun.state));
    if (inflight) {
      throw new MissionBusyError(
        missionId,
        `Worker Run ${inflight.id} is still ${inflight.state}`,
      );
    }
  }

  private requireMission(missionId: string) {
    const mission = this.store.getMission(missionId);
    if (!mission) throw new Error(`Mission not found: ${missionId}`);
    return mission;
  }

  private requireChangeSet(
    missionId: string,
    changeSetId: string,
  ): ChangeSetRecord {
    const changeSet = this.store.getChangeSet(missionId, changeSetId);
    if (!changeSet) {
      throw new ChangeSetNotFoundError(
        `ChangeSet ${changeSetId} does not belong to Mission ${missionId}`,
      );
    }
    return changeSet;
  }

  private recordFriction(
    missionId: string,
    kind: Parameters<RuntimeStore["addFriction"]>[0]["kind"],
    message: string,
    append: (type: MissionEventType, payload: Record<string, unknown>) => void,
    workerRunId: string | null = null,
  ): void {
    const friction = this.store.addFriction({
      id: this.idFactory(),
      missionId,
      workerRunId,
      kind,
      message,
    });
    append("friction.recorded", {
      frictionId: friction.id,
      kind: friction.kind,
      message: friction.message,
    });
  }

  /**
   * Concurrent Missions in the same Project that already changed one of these
   * files. It is an advisory only: the Daemon never merges across Missions.
   */
  private crossMissionOverlaps(
    missionId: string,
    projectId: string,
    files: readonly string[],
  ): CrossMissionFileOverlap[] {
    if (files.length === 0) return [];
    const wanted = new Set(files);
    const overlaps = new Map<string, CrossMissionFileOverlap>();
    for (const other of this.store.listMissions(projectId)) {
      if (other.id === missionId || isTerminalMissionState(other.state)) continue;
      for (const changeSet of latestChangeSetPerTask(
        this.store.listChangeSets(other.id),
      )) {
        for (const file of changeSet.changedFiles) {
          if (!wanted.has(file)) continue;
          overlaps.set(`${other.id}\0${file}`, { missionId: other.id, path: file });
        }
      }
    }
    return [...overlaps.values()].sort(
      (left, right) =>
        left.missionId.localeCompare(right.missionId) ||
        left.path.localeCompare(right.path),
    );
  }

  private async changedFilesBetween(
    repoPath: string,
    baseCommit: string,
    headCommit: string,
  ): Promise<string[]> {
    const listed = await git(
      repoPath,
      [
        "diff",
        "--no-renames",
        "--no-ext-diff",
        "--ignore-submodules=none",
        "--name-only",
        "-z",
        baseCommit,
        headCommit,
      ],
      { trim: false },
    );
    return listed.split("\0").filter((path) => path !== "").sort();
  }
}

/** Two or more ChangeSets that changed the same file, in integration order. */
function fileScopeOverlaps(
  changeSets: readonly ChangeSetRecord[],
): MissionIntegrationConflict[] {
  const owners = new Map<string, string[]>();
  for (const changeSet of changeSets) {
    for (const file of changeSet.changedFiles) {
      const list = owners.get(file) ?? [];
      list.push(changeSet.id);
      owners.set(file, list);
    }
  }
  return [...owners.entries()]
    .filter(([, ids]) => ids.length > 1)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([path, ids]) => ({
      kind: "file_overlap" as const,
      path,
      changeSetIds: ids,
      detail: `ChangeSets ${ids.join(", ")} all changed ${path}`,
    }));
}

function latestChangeSetTaskId(
  changeSets: readonly ChangeSetRecord[],
): string | null {
  return changeSets.at(-1)?.taskId ?? null;
}

/**
 * The Mission's deliverable is one ChangeSet per Task: a later attempt (retry,
 * reroute, or Reviewer rework) supersedes the earlier one. Integrating every
 * historical attempt would report a file overlap against work that is already
 * obsolete.
 */
function latestChangeSetPerTask(
  changeSets: readonly ChangeSetRecord[],
): ChangeSetRecord[] {
  const latest = new Map<string, { changeSet: ChangeSetRecord; index: number }>();
  for (const [index, changeSet] of changeSets.entries()) {
    latest.set(changeSet.taskId, { changeSet, index });
  }
  return [...latest.values()]
    .sort((left, right) => left.index - right.index)
    .map((entry) => entry.changeSet);
}

function crossMissionWarnings(
  overlaps: readonly CrossMissionFileOverlap[],
): string[] {
  return overlaps.map(
    (overlap) =>
      `Mission ${overlap.missionId} also changed ${overlap.path}; reconcile before merging both`,
  );
}

function buildPullRequestHandoff(
  integration: MissionIntegrationRecord,
  baseBranch: string,
  title: string | undefined,
  body: string | undefined,
  objective: string,
): PullRequestHandoff {
  const changed = integration.changedFiles.length;
  return {
    headBranch: integration.branch,
    baseBranch,
    title:
      title ??
      `Kuro Mission ${integration.missionId}: ${objective.slice(0, 80)}`,
    body:
      body ??
      [
        `Integrated ChangeSets: ${integration.mergedChangeSetIds.join(", ")}`,
        `Changed files (${changed}):`,
        ...integration.changedFiles.map((file) => `- ${file}`),
        "",
        "The primary checkout was left untouched; open this pull request from the integration branch.",
      ].join("\n"),
    manual: true,
  };
}

interface PrimaryState {
  branch: string | null;
  dirty: boolean;
  modifiedFiles: string[];
}

/**
 * The primary checkout's branch and whether it holds uncommitted work. Used to
 * refuse a merge that would clobber the developer's own unsaved changes.
 */
async function readPrimaryStateAsync(repoPath: string): Promise<PrimaryState> {
  let branch: string | null = null;
  try {
    branch = await git(repoPath, ["symbolic-ref", "--short", "HEAD"]);
  } catch {
    branch = null;
  }
  const status = await git(
    repoPath,
    ["status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=none"],
    { trim: false },
  );
  const modifiedFiles = [
    ...new Set(parseGitPorcelainZ(status).map((entry) => entry.path)),
  ].sort();
  return { branch, dirty: modifiedFiles.length > 0, modifiedFiles };
}
