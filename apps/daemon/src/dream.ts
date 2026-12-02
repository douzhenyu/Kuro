import { randomUUID } from "node:crypto";
import {
  analyzeDreamPlan,
  EvolutionGuardrailError,
  isInflightMissionState,
  type DreamAction,
  type DreamActionKind,
  type DreamRuleEvidence,
  type DreamRunResult,
  type DreamSkip,
  type DreamStatus,
  type DreamTrigger,
  type EvolutionRecord,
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
  /**
   * Set false to disable idle consolidation entirely. A manually triggered pass
   * is still refused, because the operator asked for a strictly non-self-
   * modifying Daemon.
   */
  enabled?: boolean;
  /** Slow cadence between automatic idle passes (default 30 minutes). */
  intervalMs?: number;
  /** Bound on how many atomic commits one pass may create (default 8). */
  maxActions?: number;
}

/**
 * Idle `Dream` consolidation (CONTEXT.md, ADR-0005): a slow-cadence, purely
 * asynchronous pass that merges duplicate rules, resolves contradictions, and
 * archives explicitly obsolete entries.
 *
 * Six invariants are enforced here, in code:
 *
 * 1. A pass NEVER blocks an active Mission: the timer checks for in-flight
 *    Missions and simply skips while any exist. A manual trigger still only
 *    writes the Home Repo (a separate Git root), and HomeRepo serializes writes.
 * 2. Each action is ONE atomic Home Repo commit with `Kuro-Evolution-*` trailers,
 *    so the Evolution Timeline lists it and its one-click `git revert` works.
 * 3. `locked` Habit documents are skipped before a rule is even read.
 * 4. User-protective rules (approval, permissions, safety, destructive-action
 *    prohibitions) are skipped by `@kuro/core`'s shared policy.
 * 5. Low-frequency rules are NEVER archived. Archiving requires an explicit
 *    deprecation marker; runtime-budget exclusion is merely reported.
 * 6. A failure to record a commit rolls the commit back, so the Timeline can
 *    never hold an orphaned revision.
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
  /** When the current idle timer was armed, for an honest `nextRunAt`. */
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
      void this.run({ force: false, triggeredBy: "idle" });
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

  /** Waits for every pass already started (tests observe the result this way). */
  async settledAll(): Promise<void> {
    await this.queue.then(
      () => undefined,
      () => undefined,
    );
  }

  /** The live status the Desktop Timeline polls. */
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
    };
  }

  /**
   * Runs one pass. `force` is the explicitly-invoked path: it still never
   * blocks a Mission because it only writes the separate Home Repo, but it
   * bypasses the "workspace must be idle" admission check.
   */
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
    return this.enqueue(() => this.runUnlocked(options));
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
      const snapshots = this.store.listAllContextSnapshots();
      const friction = this.store.listAllFriction();
      const usage = buildUsageByHabit(habits.map((habit) => habit.id), snapshots, friction);
      const relativePaths: Record<string, string> = {};
      for (const habit of habits) {
        // Habits live one scope folder deep (`habits/global/<id>.md`), which is
        // the only shape the Evolution delta guardrails accept.
        relativePaths[habit.id] = `habits/${habit.scope}/${habit.id}.md`;
      }
      const plan = analyzeDreamPlan({
        habits,
        relativePaths,
        usage,
        maxActions: this.maxActions,
      });

      const applied: EvolutionRecord[] = [];
      const failures: { key: string; reason: string }[] = [];
      for (const action of plan.actions) {
        if (this.shuttingDown) break;
        try {
          const record = await this.applyDreamAction(action, snapshots);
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

      const result: DreamRunResult = {
        id: this.idFactory(),
        triggeredBy: options.triggeredBy,
        status: "completed",
        reason:
          plan.actions.length === 0
            ? "no duplicate, contradictory, or explicitly obsolete knowledge was found"
            : null,
        startedAt,
        finishedAt: this.now().toISOString(),
        activeMissionCount,
        scannedRuleCount: plan.scannedRuleCount,
        budgetOnlyRuleCount: plan.budgetOnlyRuleCount,
        applied,
        skipped: [...plan.skipped, ...failures.map((failure) => ({
          kind: "analysis" as const,
          habitId: null,
          text: null,
          reason: `${failure.key}: ${failure.reason}`,
        }))],
        failures,
      };
      this.lastRun = result;
      // A manual pass that found nothing is still an audible "nothing to do";
      // an idle pass stays silent so it never becomes a notification channel.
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
  private async applyDreamAction(
    action: DreamAction,
    snapshots: readonly { id: string; includedRuleIds: readonly string[] }[],
  ): Promise<EvolutionRecord> {
    const id = this.idFactory();
    const appliedAt = this.now().toISOString();
    const title = dreamCommitTitle(action);
    const contextSnapshotIds = snapshots
      .filter((snapshot) => snapshot.includedRuleIds.includes(action.habitId))
      .slice(-20)
      .map((snapshot) => snapshot.id);
    const applied = await this.homeRepo.applyEvolution({
      evolutionId: id,
      // Dream is global knowledge maintenance, not a Mission: these sentinels
      // keep the portable record schema honest and clearly non-Mission.
      missionId: "dream",
      projectId: "global",
      targetKind: "habit",
      targetId: action.habitId,
      delta: { kind: "remove", target: action.targetText, content: null },
      title,
      appliedAt,
      signal: "idle-dream",
      origin: "dream",
      action: action.kind,
      ruleText: action.targetText,
      frictionIds: [],
      contextSnapshotIds,
    });

    let record: EvolutionRecord;
    try {
      record = this.store.createEvolution({
        id,
        missionId: "dream",
        projectId: "global",
        targetKind: "habit",
        targetId: action.habitId,
        targetTitle: applied.targetTitle,
        targetPath: applied.relativePath,
        origin: "dream",
        action: action.kind,
        title,
        signal: "idle-dream",
        rationale: action.rationale,
        delta: { kind: "remove", target: action.targetText, content: null },
        baseCommit: applied.baseCommit,
        commitHash: applied.commitHash,
        evidence: {
          missionObjective: "Idle Dream consolidation pass",
          outcome: describeDreamAction(action),
          signal: "idle-dream",
          harnessId: null,
          frictionIds: [],
          contextSnapshotIds,
          homeCommit: applied.baseCommit,
          includedRuleIds: [action.habitId],
          lesson: action.rationale,
          quote: action.targetText,
        },
        diffLines: applied.diffLines,
        tokenDelta: applied.tokenDelta,
        appliedAt,
      });
    } catch (error) {
      // The commit exists but no Timeline row names it: a row-less commit could
      // never be inspected or reverted, so it is withdrawn instead of orphaned.
      const detail = error instanceof Error ? error.message : String(error);
      const rolledBack = await this.homeRepo
        .revertEvolution({
          commitHash: applied.commitHash,
          relativePath: applied.relativePath,
          message: [
            `revert(evolution): withdraw unrecorded dream ${id}`,
            "",
            `Kuro-Evolution-Id: ${id}`,
            `Kuro-Evolution-Revert-Of: ${applied.commitHash}`,
            `Kuro-Evolution-Reason: ${detail}`,
          ].join("\n"),
        })
        .then(
          () => true,
          () => false,
        );
      throw new Error(
        rolledBack
          ? `the Dream commit ${applied.commitHash} could not be recorded (${detail}) and was rolled back`
          : `the Dream commit ${applied.commitHash} could NOT be recorded (${detail}) and could NOT be rolled back — inspect the Home Repo`,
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

  /** In-flight Missions are the ONLY admission gate for an idle pass. */
  private activeMissionCount(): number {
    return this.store
      .listMissions()
      .filter((mission) => isInflightMissionState(mission.state)).length;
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

/** The Timeline subject for one Dream action. */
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

/**
 * Builds per-Habit usage evidence from Context Snapshot provenance and Friction.
 *
 * `includedRuleIds` proves a rule was actually compiled for a run;
 * `excludedRuleIds` is ONLY runtime budget pressure — never obsolescence.
 * Friction is attributed to a Habit only through a snapshot that admitted it,
 * so an unrelated failure cannot make a rule look harmful.
 */
export function buildUsageByHabit(
  habitIds: readonly string[],
  snapshots: readonly {
    id: string;
    missionId: string;
    includedRuleIds: readonly string[];
    excludedRuleIds: readonly string[];
    createdAt: string;
  }[],
  friction: readonly { missionId: string }[],
): { habitId: string; evidence: DreamRuleEvidence }[] {
  const frictionByMission = new Map<string, number>();
  for (const record of friction) {
    frictionByMission.set(
      record.missionId,
      (frictionByMission.get(record.missionId) ?? 0) + 1,
    );
  }
  return habitIds.map((habitId) => {
    let includedCount = 0;
    let excludedByBudgetCount = 0;
    let frictionCount = 0;
    let lastIncludedAt: string | null = null;
    // A Mission compiles several snapshots (Leader turns, Worker Runs). Friction
    // is counted ONCE per Mission that actually carried the Habit, never once
    // per snapshot, so the evidence is not artificially inflated.
    const missionsCarryingHabit = new Set<string>();
    for (const snapshot of snapshots) {
      const included = snapshot.includedRuleIds.includes(habitId);
      if (included) {
        includedCount += 1;
        missionsCarryingHabit.add(snapshot.missionId);
        if (lastIncludedAt === null || snapshot.createdAt > lastIncludedAt) {
          lastIncludedAt = snapshot.createdAt;
        }
      } else if (snapshot.excludedRuleIds.includes(habitId)) {
        excludedByBudgetCount += 1;
      }
    }
    for (const missionId of missionsCarryingHabit) {
      frictionCount += frictionByMission.get(missionId) ?? 0;
    }
    return {
      habitId,
      evidence: {
        includedCount,
        excludedByBudgetCount,
        frictionCount,
        lastIncludedAt,
      },
    };
  });
}
