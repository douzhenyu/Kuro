import { randomUUID } from "node:crypto";
import { devNull } from "node:os";
import {
  isInflightWorkerRunState,
  isTerminalMissionState,
  type AcceptanceAction,
  type AcceptanceStrategy,
  type ChangeSetRecord,
  type CrossMissionFileOverlap,
  type MissionAcceptanceRecord,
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
  latestChangeSetPerTask,
} from "@kuro/core";
import {
  git,
  gitHead,
  parseGitPorcelainZ,
  safeReadConfigArgs,
  writeIdentityArgs,
} from "../git.ts";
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
  /**
   * One merge into a Project's primary checkout at a time, across Missions. Two
   * `git merge` runs in the same repository would race `.git/index.lock` and each
   * other's `merge --abort`, so merges are serialized per repository path.
   */
  private readonly mergeQueues = new Map<string, Promise<void>>();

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
   * True when the recorded integration covers exactly the Mission's current
   * delivery: the latest ChangeSet of every Task. A rework attempt or a polish
   * turn produced after integration makes it stale, and a stale integration is
   * never merged, accepted, or offered for handoff.
   */
  isIntegrationCurrent(
    missionId: string,
    integration: MissionIntegrationRecord | null,
  ): boolean {
    if (integration === null || integration.state !== "merged") return false;
    const current = latestChangeSetPerTask(
      this.store.listChangeSets(missionId),
    ).map((changeSet) => changeSet.id);
    const merged = integration.mergedChangeSetIds;
    if (current.length !== merged.length) return false;
    const mergedIds = new Set(merged);
    return current.every((changeSetId) => mergedIds.has(changeSetId));
  }

  /**
   * Opens the acceptance boundary honestly: a Mission that produced ChangeSets
   * only waits for the human with a `merged` integration that covers them. The
   * Daemon therefore integrates on the Leader's behalf when it did not, and
   * reports a failed attempt as Friction instead of hiding it.
   */
  async ensureIntegratedForAcceptance(missionId: string): Promise<void> {
    const mission = this.store.getMission(missionId);
    if (!mission) return;
    if (mission.state !== "executing" && mission.state !== "verifying") return;
    if (this.store.listChangeSets(missionId).length === 0) return;
    if (
      this.isIntegrationCurrent(
        missionId,
        this.store.getMissionIntegration(missionId),
      )
    ) {
      return;
    }
    try {
      await this.integrate(missionId);
    } catch (error) {
      this.recordFrictionEvent(
        missionId,
        "acceptance_blocked",
        `Automatic integration before acceptance failed: ${describeError(error)}`,
      );
    }
  }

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

    // A merge creates a commit, so it needs an identity. The integration
    // checkout is a fresh worktree that may have none (Linux CI runners have an
    // empty GECOS name, so Git cannot fall back to one).
    const integrationIdentity = await writeIdentityArgs(provision.worktreePath);
    for (const changeSet of changeSets) {
      try {
        await git(provision.worktreePath, [
          ...integrationIdentity,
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

    // The human acceptance boundary is only honest with a merged integration that
    // covers the current ChangeSets. Budget exhaustion hands the decision to the
    // user, so the Daemon integrates BEFORE the transition instead of parking the
    // Mission at `awaiting_acceptance` with no integration at all (or a stale
    // one) and no way to merge, keep the branch, or hand off a PR. A failed
    // attempt is recorded as Friction by the shared helper.
    if (budgetExhausted) {
      await this.ensureIntegratedForAcceptance(missionId);
    }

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
            `Rework budget exhausted after ${priorRejections + 1} rejection(s); leaving the decision to the user`,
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
      // complete as soon as the Leader declares it. Completing such a Mission out
      // of `verifying` would skip the acceptance boundary entirely, so only
      // `executing` may close without a delivery.
      commitMissionEvents(this.store, this.bus, missionId, (append) => {
        const current = this.requireMission(missionId);
        if (current.state !== "executing") {
          throw new MissionStateError(
            missionId,
            current.state,
            "mission_complete without a ChangeSet",
            ["executing"],
          );
        }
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
    // A stale integration (a ChangeSet produced after the last integration) must
    // never reach the human boundary: preferring it would silently drop work.
    this.assertIntegrationCurrent(
      missionId,
      "run mission_integrate and resolve any conflict first",
    );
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
    const primary = await readPrimaryState(project.path);
    return this.buildAcceptanceView(
      missionId,
      mission.state,
      this.store.getMissionIntegration(missionId),
      primary,
      this.store.getMissionAcceptance(missionId),
    );
  }

  /**
   * Refuses an integration that does not cover the Mission's current delivery.
   * Returns the authoritative record so the caller cannot read a stale one twice.
   */
  private assertIntegrationCurrent(
    missionId: string,
    missingDetail: string,
  ): MissionIntegrationRecord {
    const integration = this.store.getMissionIntegration(missionId);
    if (integration === null || integration.state !== "merged") {
      throw new IntegrationUnavailableError(missionId, missingDetail);
    }
    if (!this.isIntegrationCurrent(missionId, integration)) {
      throw new IntegrationUnavailableError(
        missionId,
        "integration is stale; run mission_integrate to include the latest ChangeSets",
      );
    }
    return integration;
  }

  private buildAcceptanceView(
    missionId: string,
    missionState: MissionState,
    integration: MissionIntegrationRecord | null,
    primary: PrimaryState | null,
    acceptance: MissionAcceptanceRecord | null,
  ): MissionAcceptanceView {
    const hasMergedIntegration = integration?.state === "merged";
    // An integration that predates the latest ChangeSet is not a delivery: the
    // human must not be offered a merge, branch, or PR that silently omits work.
    const integrationCurrent =
      hasMergedIntegration && this.isIntegrationCurrent(missionId, integration);
    const awaiting = missionState === "awaiting_acceptance";
    const availableActions: AcceptanceAction[] = [];
    const blockedReasons: string[] = [];
    if (awaiting) {
      if (!hasMergedIntegration) {
        blockedReasons.push(
          "No merged integration exists; run mission_integrate first",
        );
      } else if (!integrationCurrent) {
        blockedReasons.push(
          "The integration is stale relative to the latest ChangeSets; run mission_integrate again to include them",
        );
      } else if (primary === null) {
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
      if (integrationCurrent) {
        availableActions.push("keep_branch", "pr_handoff");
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
      acceptance,
      pullRequest:
        acceptance !== null && acceptance.pullRequestTitle !== null
          ? {
              headBranch: acceptance.branch,
              baseBranch: acceptance.primaryBranch ?? "main",
              title: acceptance.pullRequestTitle,
              body: acceptance.pullRequestBody ?? "",
              manual: true,
            }
          : null,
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
    input: {
      message?: string;
      note?: string;
      title?: string;
      body?: string;
      expectedHeadCommit?: string;
    } = {},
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
    input: {
      message?: string;
      note?: string;
      title?: string;
      body?: string;
      expectedHeadCommit?: string;
    },
  ): Promise<MissionAcceptanceResult> {
    const mission = this.requireMission(missionId);
    const integration = this.assertIntegrationCurrent(
      missionId,
      "no merged integration is available to accept",
    );
    const project = await this.homeRepo.requireProject(mission.projectId);
    // EVERY acceptance strategy is pinned to the reviewed Integration HEAD: the
    // branch must still exist at that commit, and a supplied expected SHA must
    // match it. This runs before any strategy (and before `mergeIntoPrimary`'s
    // already-merged fast path), so a human can never accept work they have not
    // seen.
    await this.assertAcceptancePinned(
      project,
      integration,
      input.expectedHeadCommit,
      // A merge retry whose merge already landed is idempotent success even if
      // the integration branch was cleaned up afterwards.
      strategy === "merge",
    );
    const primary = await readPrimaryState(project.path);
    // Re-verify immediately before the strategy runs: the review target and the
    // branch ref must still be the reviewed ones.
    await this.assertAcceptancePinned(
      project,
      integration,
      input.expectedHeadCommit,
      strategy === "merge",
    );
    let commit: string | null = null;
    let pullRequest: PullRequestHandoff | null = null;

    if (strategy === "merge") {
      commit = await this.withProjectMergeLock(project.path, async () => {
        // The decision is re-validated INSIDE the lock: another Mission may have
        // merged into this checkout (or dirtied it) while this one waited.
        const locked = await readPrimaryState(project.path);
        if (locked.branch === null) {
          throw new PrimaryMergeConflictError(
            project.path,
            "the primary checkout is detached",
          );
        }
        if (locked.dirty) {
          throw new PrimaryCheckoutDirtyError(project.path, locked.modifiedFiles);
        }
        await this.assertAcceptancePinned(
          project,
          integration,
          input.expectedHeadCommit,
          true,
        );
        await this.mergeIntoPrimary(project, integration, input.message);
        return gitHead(project.path);
      });
    } else if (strategy === "pr_handoff") {
      pullRequest = buildPullRequestHandoff(
        integration,
        primary.branch ?? "main",
        input.title,
        input.body,
        mission.objective,
      );
    }

    // The acceptance becomes durable BEFORE any branch is deleted. A crash between
    // `git merge` and this transaction therefore leaves the integration branch in
    // place, and a retry recognizes the already-landed merge (see
    // `mergeIntoPrimary`) instead of failing on a missing branch.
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
        pullRequestTitle: pullRequest?.title ?? null,
        pullRequestBody: pullRequest?.body ?? null,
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

    const cleanup = await this.releaseDeliveredBranches(
      project,
      missionId,
      strategy === "merge",
      integration,
    );

    return {
      mission: this.requireMission(missionId),
      acceptance,
      pullRequest,
      cleanup,
    };
  }

  /**
   * Serializes a primary-checkout merge per repository, so two Missions of the
   * same Project can never race `.git/index.lock` or run `merge --abort` against
   * each other's in-progress merge.
   */
  private withProjectMergeLock<T>(
    repoPath: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const previous = this.mergeQueues.get(repoPath) ?? Promise.resolve();
    const result = previous.then(() => undefined, () => undefined).then(run);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.mergeQueues.set(repoPath, tail);
    void tail.then(() => {
      if (this.mergeQueues.get(repoPath) === tail) {
        this.mergeQueues.delete(repoPath);
      }
    });
    return result;
  }

  /**
   * Removes the disposable integration checkout, the merged branch (a `merge`
   * handoff), and every per-Worker-Run delivery branch. It runs only after the
   * acceptance is durable, and a cleanup failure is reported instead of failing
   * an acceptance that already happened — the user's accept is never undone by
   * a stale Git ref.
   */
  private async releaseDeliveredBranches(
    project: ProjectBinding,
    missionId: string,
    deleteIntegrationBranch: boolean,
    integration: MissionIntegrationRecord,
  ): Promise<{ worktreeRemoved: boolean; branchDeleted: boolean }> {
    let worktreeRemoved = false;
    let branchDeleted = false;
    try {
      const result = await this.worktrees.releaseIntegration({
        repoPath: project.path,
        missionId,
        deleteBranch: deleteIntegrationBranch,
        ...(deleteIntegrationBranch
          ? { expectedHeadCommit: integration.headCommit }
          : {}),
      });
      worktreeRemoved = result.worktreeRemoved;
      branchDeleted = result.branchDeleted;
    } catch (error) {
      console.error(
        `Mission ${missionId} acceptance cleanup failed: ${describeError(error)}`,
      );
    }
    // A completed Mission must not leave permanent delivery branches in the
    // user's business repository. The ChangeSet rows keep every commit and diff
    // auditable; only the retained integration branch survives a non-merge
    // handoff.
    for (const branch of this.deliveredWorkerBranches(missionId)) {
      await git(project.path, [
        "-c",
        `core.hooksPath=${devNull}`,
        "branch",
        "-D",
        branch,
      ]).catch(() => {
        // Already gone, or still checked out; the acceptance is unaffected.
      });
    }
    return { worktreeRemoved, branchDeleted };
  }

  /** The branches of the Worker Runs whose ChangeSets the Mission delivered. */
  private deliveredWorkerBranches(missionId: string): string[] {
    const branches = new Set<string>();
    for (const workerRun of this.store.listWorkerRuns(missionId)) {
      if (workerRun.branch !== null) branches.add(workerRun.branch);
    }
    for (const changeSet of this.store.listChangeSets(missionId)) {
      branches.add(changeSet.branch);
    }
    return [...branches].sort();
  }

  /** Fails closed when the reviewed Integration HEAD is stale or the branch moved. */
  private async assertAcceptancePinned(
    project: ProjectBinding,
    integration: MissionIntegrationRecord,
    expectedHeadCommit: string | undefined,
    allowAlreadyMerged: boolean,
  ): Promise<void> {
    if (
      expectedHeadCommit !== undefined &&
      expectedHeadCommit !== integration.headCommit
    ) {
      throw new IntegrationUnavailableError(
        integration.missionId,
        `the reviewed integration commit ${expectedHeadCommit} is stale; the current integrated HEAD is ${integration.headCommit}. Re-run mission_integrate and review it again.`,
      );
    }
    const branchRef = `refs/heads/${integration.branch}`;
    const branchHead = await git(project.path, [
      "rev-parse",
      "--verify",
      `${branchRef}^{commit}`,
    ]).catch(() => null);
    if (
      allowAlreadyMerged &&
      (await git(project.path, [
        "merge-base",
        "--is-ancestor",
        integration.headCommit,
        "HEAD",
      ])
        .then(() => true)
        .catch(() => false))
    ) {
      // The reviewed commit is already in the primary branch. A missing ref is
      // post-merge cleanup; an exact ref is the normal retry. A ref that MOVED
      // ahead carries unmerged commits and must never be deleted silently.
      if (branchHead === null || branchHead === integration.headCommit) return;
      throw new IntegrationUnavailableError(
        integration.missionId,
        `integration branch ${integration.branch} gained new commits (${branchHead}) after the reviewed HEAD ${integration.headCommit}; refusing to delete unmerged work.`,
      );
    }
    if (branchHead === null) {
      throw new IntegrationUnavailableError(
        integration.missionId,
        `integration branch ${integration.branch} no longer exists; nothing auditable can be accepted.`,
      );
    }
    if (branchHead !== integration.headCommit) {
      throw new IntegrationUnavailableError(
        integration.missionId,
        `integration branch ${integration.branch} is at ${branchHead}, but the reviewed integration HEAD is ${integration.headCommit}; refuse to accept commits the human has not reviewed.`,
      );
    }
  }

  private async mergeIntoPrimary(
    project: ProjectBinding,
    integration: MissionIntegrationRecord,
    message?: string,
  ): Promise<void> {
    const repoPath = project.path;
    // A primary-checkout Git operation must not execute the target repo's
    // fsmonitor/untracked-cache/filter helpers either.
    const safety = await safeReadConfigArgs(repoPath);
    // The reviewed HEAD was already pinned by assertAcceptancePinned (which also
    // runs before the already-merged fast path), so no duplicate check here.
    // A retried acceptance must not merge twice. When the recorded integration
    // head is already an ancestor of the primary HEAD the merge has landed —
    // even when a crashed cleanup already deleted the branch ref.
    const alreadyMerged = await git(repoPath, [
      ...safety,
      "merge-base",
      "--is-ancestor",
      integration.headCommit,
      "HEAD",
    ])
      .then(() => true)
      .catch(() => false);
    if (alreadyMerged) return;

    const branchRef = `refs/heads/${integration.branch}`;
    const branchHead = await git(repoPath, [
      "rev-parse",
      "--verify",
      `${branchRef}^{commit}`,
    ]).catch(() => null);
    if (branchHead === null) {
      throw new IntegrationUnavailableError(
        integration.missionId,
        `integration branch ${integration.branch} no longer exists`,
      );
    }
    if (branchHead !== integration.headCommit) {
      throw new IntegrationUnavailableError(
        integration.missionId,
        `integration branch ${integration.branch} is at ${branchHead}, but the reviewed integration HEAD is ${integration.headCommit}; refuse to merge commits the human has not reviewed.`,
      );
    }
    const mergeMessage =
      message ?? `chore(mission): accept ${integration.missionId}`;
    // Accepting into the primary checkout also creates a merge commit: it needs
    // the same identity fallback as the integration merge.
    const acceptIdentity = await writeIdentityArgs(repoPath);
    const fastForwardable = await git(repoPath, [
      ...safety,
      "merge-base",
      "--is-ancestor",
      "HEAD",
      integration.headCommit,
    ])
      .then(() => true)
      .catch(() => false);
    try {
      if (fastForwardable) {
        await git(repoPath, [
          ...safety,
          "-c",
          DISABLED_HOOKS,
          "merge",
          "--ff-only",
          integration.headCommit,
        ]);
        return;
      }
      await git(repoPath, [
        ...safety,
        ...acceptIdentity,
        "-c",
        DISABLED_HOOKS,
        "merge",
        "--no-ff",
        "--no-edit",
        "-m",
        mergeMessage,
        integration.headCommit,
      ]);
    } catch (error) {
      await git(repoPath, [...safety, "merge", "--abort"]).catch(() => {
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

  /**
   * Returns a polished Mission to the human acceptance boundary. A polish turn
   * that produced a new ChangeSet without integrating it is integrated here, so
   * the boundary always offers the polished work and never the stale delivery it
   * replaced.
   */
  private async finishPolish(missionId: string, error?: unknown): Promise<void> {
    const mission = this.store.getMission(missionId);
    if (!mission || mission.state !== "executing") return;
    let failure: unknown = error;
    if (error === undefined) {
      const changeSets = latestChangeSetPerTask(
        this.store.listChangeSets(missionId),
      );
      const integration = this.store.getMissionIntegration(missionId);
      if (
        changeSets.length > 0 &&
        !this.isIntegrationCurrent(missionId, integration)
      ) {
        try {
          await this.integrate(missionId);
        } catch (caught) {
          failure = caught;
        }
      }
    }
    try {
      commitMissionEvents(this.store, this.bus, missionId, (append) => {
        this.store.updateMissionState(missionId, "awaiting_acceptance");
        append("mission.state_changed", {
          from: "executing",
          to: "awaiting_acceptance",
        });
        if (failure !== undefined) {
          this.recordFriction(
            missionId,
            "acceptance_blocked",
            `Polish request failed: ${describeError(failure)}`,
            append,
          );
        }
      });
    } catch (caught) {
      console.error(
        `Mission ${missionId} could not return to acceptance after polish: ${describeError(caught)}`,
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

  /** Records Friction on its own, for a step that is not already transactional. */
  private recordFrictionEvent(
    missionId: string,
    kind: Parameters<RuntimeStore["addFriction"]>[0]["kind"],
    message: string,
  ): void {
    try {
      commitMissionEvents(this.store, this.bus, missionId, (append) => {
        this.recordFriction(missionId, kind, message, append);
      });
    } catch (caught) {
      console.error(
        `Mission ${missionId} could not record Friction: ${describeError(caught)}`,
      );
    }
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
async function readPrimaryState(repoPath: string): Promise<PrimaryState> {
  // Reading the primary checkout must never execute a target repository's
  // fsmonitor hook, filters, or untracked cache: the acceptance view is a
  // read-only HTTP surface. The shared helper neutralizes [include] too.
  const safety = await safeReadConfigArgs(repoPath);
  let branch: string | null = null;
  try {
    branch = await git(repoPath, [...safety, "symbolic-ref", "--short", "HEAD"]);
  } catch {
    branch = null;
  }
  const status = await git(
    repoPath,
    [
      ...safety,
      "status",
      "--porcelain=v1",
      "-z",
      "-uall",
      "--ignore-submodules=none",
    ],
    { trim: false },
  );
  const modifiedFiles = [
    ...new Set(parseGitPorcelainZ(status).map((entry) => entry.path)),
  ].sort();
  return { branch, dirty: modifiedFiles.length > 0, modifiedFiles };
}

/** A human-readable message for an unknown thrown value. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
