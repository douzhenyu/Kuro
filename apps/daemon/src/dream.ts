import { randomUUID } from "node:crypto";
import {
  analyzeDreamPlan,
  EvolutionGuardrailError,
  isActiveMissionState,
  type ContextSnapshotMetadata,
  type DreamAction,
  type DreamActionKind,
  type DreamRuleEvidence,
  type DreamRunResult,
  type DreamSkip,
  type DreamStatus,
  type DreamTrigger,
  type EvolutionRecord,
  type FrictionRecord,
  type MissionAcceptanceRecord,
  type MissionRecord,
} from "@kuro/core";
import type { EvolutionEventBus } from "./eventBus.ts";
import { EvolutionTargetNotFoundError, type HomeRepo } from "./homeRepo.ts";
import type { RuntimeStore } from "./store.ts";

/** Re-exported so the Daemon, the Desktop, and the tests share one contract. */
export type {
  DreamRunResult,
  DreamStatus,
  DreamTrigger,
} from "@kuro/core";

/** The default slow cadence: one idle pass every 30 minutes. */
export const DEFAULT_DREAM_INTERVAL_MS = 30 * 60 * 1000;

export interface DreamServiceOptions {
  store: RuntimeStore;
  homeRepo: HomeRepo;
  /** The Evolution bus, so a Dream commit appears in the live Timeline. */
  bus: EvolutionEventBus;
  idFactory?: () => string;
  now?: () => Date;
  /** Set false to disable idle consolidation entirely. */
  enabled?: boolean;
  /** Slow cadence between automatic idle passes (default 30 minutes). */
  intervalMs?: number;
  /** Bound on how many atomic commits one pass may create (default 8). */
  maxActions?: number;
}

/**
 * Idle `Dream` consolidation (CONTEXT.md, ADR-0005, ADR-0013): a slow-cadence,
 * purely asynchronous pass that merges duplicate rules, resolves contradictions,
 * and archives explicitly obsolete entries.
 *
 * Invariants enforced here, in code:
 * 1. A pass NEVER blocks an active Mission: `ACTIVE_MISSION_STATES` (including
 *    `verifying`) defer the timer, and an idle pass re-checks immediately before
 *    each commit so a Mission starting mid-pass stops the remainders.
 * 2. Each action is ONE atomic Home Repo commit with `Kuro-Evolution-*` trailers.
 * 3. `locked` and archived Habit documents are skipped.
 * 4. User-protective rules are skipped by the shared policy and re-checked at
 *    the Home Repo write boundary.
 * 5. Low-frequency rules are NEVER archived; budget exclusion is reporting only
 *    and never ranks a survivor.
 * 6. Outcome quality (clean acceptance vs friction/failure/revert) decides which
 *    duplicate or contradiction survives.
 * 7. A reverted Dream action is not re-applied by the next pass.
 * 8. Timer rejections are caught and recorded instead of escaping.
 */
export class DreamService {
  private readonly store: RuntimeStore;
  private readonly homeRepo: HomeRepo;
  private readonly bus: EvolutionEventBus;
  private readonly idFactory: () => string;
  private readonly now: () => Date;
  private readonly enabled: boolean;
  private readonly intervalMs: number;
  private readonly maxActions: number;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private shuttingDown = false;
  private running = false;
  private lastRun: DreamRunResult | null = null;
  private lastError: string | null = null;
  private armedAt: string | null = null;
  /** ONE mutation queue: two triggers can never interleave two passes. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: DreamServiceOptions) {
    this.store = options.store;
    this.homeRepo = options.homeRepo;
    this.bus = options.bus;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date());
    this.enabled = options.enabled ?? true;
    this.intervalMs = options.intervalMs ?? DEFAULT_DREAM_INTERVAL_MS;
    this.maxActions = options.maxActions ?? 8;
  }

  /** Starts the slow idle timer. It NEVER runs a pass synchronously at boot. */
  start(): void {
    if (this.started || !this.enabled) return;
    this.started = true;
    if (this.intervalMs <= 0) return;
    this.armedAt = this.now().toISOString();
    this.timer = setInterval(() => {
      this.armedAt = this.now().toISOString();
      // Never let a timer-triggered Home Repo/store failure escape as an
      // unhandled rejection: it is recorded in `status().lastError` instead.
      void this.run({ force: false, triggeredBy: "idle" }).catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref?.();
  }

  shutdown(): void {
    this.shuttingDown = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async settledAll(): Promise<void> {
    await this.queue.then(
      () => undefined,
      () => undefined,
    );
  }

  status(): DreamStatus {
    const activeMissionCount = this.activeMissionCount();
    return {
      enabled: this.enabled,
      running: this.running,
      cadence: "idle",
      intervalMs: this.intervalMs,
      activeMissionCount,
      idle: activeMissionCount === 0,
      nextRunAt:
        this.enabled && this.timer !== null && this.intervalMs > 0
          ? new Date(
              new Date(this.armedAt ?? this.now().toISOString()).getTime() +
                this.intervalMs,
            ).toISOString()
          : null,
      lastRun: this.lastRun,
      lastError: this.lastError,
    };
  }

  async run(options: {
    force: boolean;
    triggeredBy: DreamTrigger;
  }): Promise<DreamRunResult> {
    if (!this.enabled) {
      return this.skippedResult(
        options.triggeredBy,
        "idle Dream consolidation is disabled for this Daemon",
      );
    }
    return this.enqueue(async () => {
      try {
        const result = await this.runUnlocked(options);
        this.lastError = null;
        return result;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.lastError = reason;
        const at = this.now().toISOString();
        const result: DreamRunResult = {
          id: this.idFactory(),
          triggeredBy: options.triggeredBy,
          status: "failed",
          reason: `Dream could not read or write the Home Repo: ${reason}`,
          startedAt: at,
          finishedAt: at,
          activeMissionCount: this.activeMissionCount(),
          scannedRuleCount: 0,
          budgetOnlyRuleCount: 0,
          applied: [],
          skipped: [],
          failures: [{ key: "dream", reason }],
        };
        this.lastRun = result;
        return result;
      }
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async runUnlocked(options: {
    force: boolean;
    triggeredBy: DreamTrigger;
  }): Promise<DreamRunResult> {
    if (this.shuttingDown) {
      return this.skippedResult(
        options.triggeredBy,
        "the Daemon is shutting down",
      );
    }
    const activeMissionCount = this.activeMissionCount();
    if (!options.force && activeMissionCount > 0) {
      return this.skippedResult(
        options.triggeredBy,
        `deferred: ${activeMissionCount} active Mission(s) are using the workspace`,
        activeMissionCount,
      );
    }
    this.running = true;
    const startedAt = this.now().toISOString();
    try {
      const habits = await this.homeRepo.listHabits();
      const snapshots = this.store.listAllContextSnapshotMetadata();
      const missions = this.store.listMissions();
      const friction = this.store.listAllFriction();
      const evolutions = this.store.listEvolutions();
      const acceptances = new Map<string, MissionAcceptanceRecord | null>(
        missions.map((mission) => [
          mission.id,
          this.store.getMissionAcceptance(mission.id),
        ]),
      );
      const usage = buildUsageByHabit({
        habits,
        snapshots,
        missions,
        friction,
        evolutions,
        acceptances,
      });
      const usageById = new Map(
        usage.map((entry) => [entry.habitId, entry.evidence] as const),
      );
      const relativePaths: Record<string, string> = {};
      for (const habit of habits) {
        relativePaths[habit.id] = `habits/${habit.scope}/${habit.id}.md`;
      }
      const revertedActions = evolutions
        .filter(
          (evolution) =>
            evolution.origin === "dream" &&
            evolution.status !== "applied" &&
            evolution.delta.kind === "remove" &&
            (evolution.delta.target ?? "").length > 0,
        )
        .map((evolution) => ({
          habitId: evolution.targetId,
          targetText: evolution.delta.target ?? "",
        }));
      const plan = analyzeDreamPlan({
        habits,
        relativePaths,
        usage: [...usageById.entries()].map(([habitId, evidence]) => ({
          habitId,
          evidence,
        })),
        revertedActions,
        maxActions: this.maxActions,
      });

      const applied: EvolutionRecord[] = [];
      const failures: { key: string; reason: string }[] = [];
      let deferredMidPass = false;
      for (const action of plan.actions) {
        if (this.shuttingDown) break;
        // Re-check immediately before the commit. A Mission that started while
        // Dream was analysing stops the rest of an IDLE pass safely.
        if (!options.force && this.activeMissionCount() > 0) {
          deferredMidPass = true;
          break;
        }
        try {
          const record = await this.applyDreamAction(action);
          applied.push(record);
        } catch (error) {
          failures.push({
            key: action.key,
            reason:
              error instanceof EvolutionGuardrailError
                ? error.violations.map((violation) => violation.code).join(", ")
                : error instanceof EvolutionTargetNotFoundError
                  ? error.message
                  : error instanceof Error
                    ? error.message
                    : String(error),
          });
        }
      }

      const skipped: DreamSkip[] = [
        ...plan.skipped,
        ...failures.map((failure) => ({
          kind: "analysis" as const,
          habitId: null,
          text: null,
          reason: `${failure.key}: ${failure.reason}`,
        })),
      ];
      if (deferredMidPass) {
        skipped.push({
          kind: "analysis",
          habitId: null,
          text: null,
          reason:
            "a Mission became active while Dream was analysing; the remaining actions were deferred",
        });
      }
      const result: DreamRunResult = {
        id: this.idFactory(),
        triggeredBy: options.triggeredBy,
        status: "completed",
        reason: deferredMidPass
          ? "deferred after a Mission became active mid-pass"
          : plan.actions.length === 0
            ? "no duplicate, contradictory, or explicitly obsolete knowledge was found"
            : null,
        startedAt,
        finishedAt: this.now().toISOString(),
        activeMissionCount: this.activeMissionCount(),
        scannedRuleCount: plan.scannedRuleCount,
        budgetOnlyRuleCount: plan.budgetOnlyRuleCount,
        applied,
        skipped,
        failures,
      };
      this.lastRun = result;
      if (result.applied.length === 0 && options.triggeredBy === "manual") {
        this.bus.publish({
          type: "evolution.skipped",
          missionId: "dream",
          evolution: null,
          reason: result.reason ?? "idle Dream found nothing to consolidate",
          createdAt: this.now().toISOString(),
        });
      }
      return result;
    } finally {
      this.running = false;
    }
  }

  /** Applies ONE Dream action as an atomic, reversible Evolution commit. */
  private async applyDreamAction(action: DreamAction): Promise<EvolutionRecord> {
    const id = this.idFactory();
    const appliedAt = this.now().toISOString();
    const title = dreamCommitTitle(action);
    const evidence = action.evidence;
    const keptRule =
      action.survivor === null
        ? null
        : {
            targetKind: "habit" as const,
            targetId: action.survivor.habitId,
            text: action.survivor.text,
          };
    const applied = action.wholeDocument
      ? await this.homeRepo.archiveHabit({
          evolutionId: id,
          habitId: action.habitId,
          action: action.kind,
          title,
          appliedAt,
          ruleText: action.targetText,
          keptRule,
          frictionIds: evidence.frictionIds,
          contextSnapshotIds: evidence.contextSnapshotIds,
        })
      : await this.homeRepo.applyEvolution({
          evolutionId: id,
          missionId: "dream",
          projectId: "global",
          targetKind: "habit",
          targetId: action.habitId,
          delta: {
            kind: "remove",
            target: action.targetText,
            content: null,
            occurrence: action.occurrence,
          },
          title,
          appliedAt,
          signal: "idle-dream",
          origin: "dream",
          action: action.kind,
          ruleText: action.targetText,
          frictionIds: evidence.frictionIds,
          contextSnapshotIds: evidence.contextSnapshotIds,
          keptRule,
        });

    const targetTitle =
      "habit" in applied ? applied.habit.title : applied.targetTitle;
    const relativePath =
      "habit" in applied ? applied.relativePath : applied.relativePath;
    const baseCommit = applied.baseCommit;
    const commitHash = applied.commitHash;

    let record: EvolutionRecord;
    try {
      record = this.store.createEvolution({
        id,
        missionId: "dream",
        projectId: "global",
        targetKind: "habit",
        targetId: action.habitId,
        targetTitle,
        targetPath: relativePath,
        origin: "dream",
        action: action.kind,
        title,
        signal: "idle-dream",
        rationale: action.rationale,
        delta: {
          kind: "remove",
          target: action.targetText,
          content: null,
          occurrence: action.occurrence,
        },
        baseCommit,
        commitHash,
        evidence: {
          missionObjective: "Idle Dream consolidation pass",
          outcome: describeDreamAction(action),
          signal: "idle-dream",
          harnessId: null,
          frictionIds: evidence.frictionIds,
          contextSnapshotIds: evidence.contextSnapshotIds,
          homeCommit: baseCommit,
          includedRuleIds: [action.habitId],
          lesson: action.rationale,
          quote: action.targetText,
          redactions: [],
          historySource: null,
          historyProject: null,
          historyTranscript: null,
        },
        diffLines: "diffLines" in applied
          ? applied.diffLines
          : [{ type: "del", text: action.targetText }],
        tokenDelta: "tokenDelta" in applied ? applied.tokenDelta : 0,
        appliedAt,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const rolledBack = await this.homeRepo
        .revertEvolution({
          commitHash,
          relativePath,
          message: [
            `revert(evolution): withdraw unrecorded dream ${id}`,
            "",
            `Kuro-Evolution-Id: ${id}`,
            `Kuro-Evolution-Revert-Of: ${commitHash}`,
            `Kuro-Evolution-Reason: ${detail}`,
          ].join("\n"),
        })
        .then(
          () => true,
          () => false,
        );
      throw new Error(
        rolledBack
          ? `the Dream commit ${commitHash} could not be recorded (${detail}) and was rolled back`
          : `the Dream commit ${commitHash} could NOT be recorded (${detail}) and could NOT be rolled back — inspect the Home Repo`,
      );
    }

    this.bus.publish({
      type: "evolution.applied",
      missionId: "dream",
      evolution: record,
      reason: null,
      createdAt: this.now().toISOString(),
    });
    return record;
  }

  /** Any Mission holding live work, including `verifying`. */
  private activeMissionCount(): number {
    return this.store
      .listMissions()
      .filter((mission) => isActiveMissionState(mission.state)).length;
  }

  private skippedResult(
    triggeredBy: DreamTrigger,
    reason: string,
    activeMissionCount = this.activeMissionCount(),
  ): DreamRunResult {
    const at = this.now().toISOString();
    const result: DreamRunResult = {
      id: this.idFactory(),
      triggeredBy,
      status: "skipped",
      reason,
      startedAt: at,
      finishedAt: at,
      activeMissionCount,
      scannedRuleCount: 0,
      budgetOnlyRuleCount: 0,
      applied: [],
      skipped: [],
      failures: [],
    };
    this.lastRun = result;
    return result;
  }
}

function dreamCommitTitle(action: DreamAction): string {
  const prefix: Record<DreamActionKind, string> = {
    merge: "Merge duplicate rule",
    "resolve-conflict": "Resolve contradictory rule",
    archive: "Archive obsolete rule",
  };
  const survivor =
    action.survivor === null ? "" : ` into ${action.survivor.habitId}`;
  const text = action.targetText.replace(/^[-*+]\s+/, "").slice(0, 90);
  return `${prefix[action.kind]}${survivor}: ${text}`;
}

function describeDreamAction(action: DreamAction): string {
  switch (action.kind) {
    case "merge":
      return `merged a duplicate rule into ${action.survivor?.habitId ?? "the retained copy"}`;
    case "resolve-conflict":
      return `resolved a contradiction with ${action.survivor?.habitId ?? "the retained rule"}`;
    case "archive":
      return "archived an explicitly deprecated rule (full text preserved in the commit and record)";
  }
}

const FAILURE_FRICTION_KINDS: ReadonlySet<string> = new Set([
  "worker_failed",
  "worker_cancelled",
  "worker_timed_out",
  "worker_interrupted",
  "worktree_setup_failed",
  "write_scope_violation",
  "review_rejected",
  "rework_budget_exhausted",
  "integration_conflict",
  "acceptance_blocked",
]);

/**
 * Correlates persisted Context Snapshot provenance with real Mission outcomes.
 *
 * A snapshot counts only when it recorded a `homeCommit` (the Home Repo version
 * that was compiled) and was taken AFTER the target Habit's latest Evolution —
 * an outcome from an older rule text is not attributed to the current rule.
 * Budget exclusion is counted for visibility only and is NEVER part of ranking.
 */
export function buildUsageByHabit(input: {
  habits: readonly { id: string }[];
  snapshots: readonly ContextSnapshotMetadata[];
  missions: readonly MissionRecord[];
  friction: readonly FrictionRecord[];
  evolutions: readonly EvolutionRecord[];
  acceptances: ReadonlyMap<string, MissionAcceptanceRecord | null>;
}): { habitId: string; evidence: DreamRuleEvidence }[] {
  const missionById = new Map(
    input.missions.map((mission) => [mission.id, mission] as const),
  );
  const frictionByMission = new Map<string, FrictionRecord[]>();
  for (const record of input.friction) {
    const group = frictionByMission.get(record.missionId) ?? [];
    group.push(record);
    frictionByMission.set(record.missionId, group);
  }
  const lastRuleChangeAt = new Map<string, string>();
  const revertedByHabit = new Map<string, number>();
  for (const evolution of input.evolutions) {
    if (evolution.targetKind !== "habit") continue;
    const previous = lastRuleChangeAt.get(evolution.targetId) ?? "";
    if (evolution.appliedAt > previous) {
      lastRuleChangeAt.set(evolution.targetId, evolution.appliedAt);
    }
    if (evolution.status !== "applied") {
      revertedByHabit.set(
        evolution.targetId,
        (revertedByHabit.get(evolution.targetId) ?? 0) + 1,
      );
    }
  }

  return input.habits.map((habit) => {
    const habitId = habit.id;
    const changedAt = lastRuleChangeAt.get(habitId) ?? "";
    let includedCount = 0;
    let excludedByBudgetCount = 0;
    let lastIncludedAt: string | null = null;
    const contextSnapshotIds: string[] = [];
    const attributableMissions = new Set<string>();
    for (const snapshot of input.snapshots) {
      const included = snapshot.includedRuleIds.includes(habitId);
      if (!included) {
        if (snapshot.excludedRuleIds.includes(habitId)) {
          excludedByBudgetCount += 1;
        }
        continue;
      }
      includedCount += 1;
      if (lastIncludedAt === null || snapshot.createdAt > lastIncludedAt) {
        lastIncludedAt = snapshot.createdAt;
      }
      if (contextSnapshotIds.length < 20) contextSnapshotIds.push(snapshot.id);
      // Outcome correlation: only a versioned snapshot taken after the rule's
      // last change can say anything about the current rule text.
      if (snapshot.homeCommit === null) continue;
      if (changedAt !== "" && snapshot.createdAt <= changedAt) continue;
      attributableMissions.add(snapshot.missionId);
    }

    let cleanOutcomeCount = 0;
    let frictionCount = 0;
    let failureCount = 0;
    const frictionIds: string[] = [];
    for (const missionId of attributableMissions) {
      const mission = missionById.get(missionId);
      if (mission === undefined) continue;
      const records = frictionByMission.get(missionId) ?? [];
      frictionCount += records.length;
      for (const record of records) {
        if (frictionIds.length < 20) frictionIds.push(record.id);
      }
      const failed =
        mission.state === "failed" ||
        mission.state === "interrupted" ||
        records.some((record) => FAILURE_FRICTION_KINDS.has(record.kind));
      if (failed) failureCount += 1;
      const accepted =
        mission.state === "completed" &&
        input.acceptances.get(missionId) !== null;
      if (accepted && !failed && records.length === 0) cleanOutcomeCount += 1;
    }

    return {
      habitId,
      evidence: {
        includedCount,
        excludedByBudgetCount,
        cleanOutcomeCount,
        frictionCount,
        failureCount,
        revertedCount: revertedByHabit.get(habitId) ?? 0,
        lastIncludedAt,
        frictionIds,
        contextSnapshotIds,
      },
    };
  });
}
