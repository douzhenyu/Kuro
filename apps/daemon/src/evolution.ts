import { randomUUID } from "node:crypto";
import {
  harnessScopedAgentOptions,
  parseEvolutionReflection,
  type AgentDefinition,
  type ContextSnapshotRecord,
  type DiffLine,
  type EvolutionAction,
  type EvolutionDelta,
  type EvolutionEvidence,
  type EvolutionOrigin,
  type EvolutionInspection,
  type EvolutionRecord,
  type EvolutionReflection,
  type EvolutionSnapshotAttribution,
  type EvolutionTargetKind,
  type FrictionRecord,
  type HarnessRunRequest,
  type MissionAcceptanceRecord,
  type MissionRecord,
  type MissionReviewRecord,
  type HumanInterventionRecord,
  type ProjectBinding,
} from "@kuro/core";
import {
  authorityImpactViolation,
  EVOLUTION_ACTIONS,
  EVOLUTION_AUTHORITY_IMPACTS,
  EVOLUTION_ORIGINS,
  EVOLUTION_SIGNALS,
  EvolutionGuardrailError,
  parseFrontmatter,
  isCorrectiveOverride,
  snapshotCarriesTarget,
  type EvolutionSignal,
} from "@kuro/core";
import type { EvolutionEventBus, MissionEventBus } from "./eventBus.ts";
import {
  commitTrailerValue,
  gitCommitPaths,
  gitEvolutionCommits,
  gitIsAncestor,
  gitPlainReverts,
  gitShowCommitPatch,
  resolvePlainRevertState,
  gitShowFile,
  type GitEvolutionCommit,
} from "./git.ts";
import { EvolutionTargetNotFoundError, type HomeRepo } from "./homeRepo.ts";
import type { HarnessAdapterRegistry } from "./harness/registry.ts";
import type { RuntimeStore } from "./store.ts";
import { EvolutionNotRevertibleError } from "./store.ts";

/** An Evolution id the Daemon has never committed. */
export class EvolutionNotFoundError extends Error {
  readonly evolutionId: string;

  constructor(evolutionId: string) {
    super(`Evolution not found: ${evolutionId}`);
    this.name = "EvolutionNotFoundError";
    this.evolutionId = evolutionId;
  }
}

/**
 * A Friction kind that is CLEAR post-evolution regression evidence: the human
 * had to step in, or the Reviewer rejected the delivery, while the evolved rule
 * was in the Context Snapshot in force. `permission_denied` and a failed worker
 * are deliberately excluded — they say nothing about a refined Habit.
 */
const REGRESSION_FRICTION_KINDS: readonly string[] = [
  "human_intervention",
  "review_rejected",
];

/** How many recently applied Evolutions the reflection prompt shows. */
const RECENT_EVOLUTION_LIMIT = 5;

/** Bound on how much of one document body the prompt embeds. */
const MAX_PROMPT_BODY_CHARS = 1200;

export interface EvolutionServiceOptions {
  store: RuntimeStore;
  homeRepo: HomeRepo;
  adapters: HarnessAdapterRegistry;
  /** The Mission bus: a terminal `mission.completed` starts a reflection pass. */
  missionBus: MissionEventBus;
  /** The Evolution bus: the Desktop micro-notice and timeline subscribe here. */
  bus: EvolutionEventBus;
  idFactory?: () => string;
  now?: () => Date;
  /** Wall-clock bound on one reflection turn (default 120s). */
  reflectionTimeoutMs?: number;
  /**
   * Set false to disable post-Mission reflection entirely. Used by an operator
   * who wants a strictly non-self-modifying Daemon, and by tests that assert a
   * Mission's own behaviour without a reflection pass.
   */
  enabled?: boolean;
}

/** Why a reflection pass made zero edits, or what it committed. */
export interface EvolutionReflectionOutcome {
  missionId: string;
  status: "applied" | "skipped";
  evolution: EvolutionRecord | null;
  reason: string | null;
}

/** One post-Mission pass: the regressions it rolled back, then its own result. */
export interface EvolutionReflectionPass {
  missionId: string;
  outcome: EvolutionReflectionOutcome;
  autoReverted: EvolutionRecord[];
}

/** What a boot hydration of the Evolution Timeline did. */
export interface EvolutionHydrationSummary {
  /** Evolution ids whose SQLite row was rebuilt from their Home Repo commit. */
  hydrated: string[];
  /** Evolution ids whose already-recorded revert was applied at boot. */
  reverted: string[];
  /** Commits that could not be hydrated, with the failure. */
  failed: { commitHash: string; reason: string }[];
}

export interface RevertEvolutionOptions {
  /** True when a regression signal, not a human click, caused the rollback. */
  auto?: boolean;
  reason: string;
}

interface ReflectionEvidence {
  mission: MissionRecord;
  project: ProjectBinding;
  agent: AgentDefinition;
  friction: FrictionRecord[];
  reviews: MissionReviewRecord[];
  interventions: HumanInterventionRecord[];
  acceptance: MissionAcceptanceRecord | null;
  snapshots: ContextSnapshotRecord[];
  /** The observed outcome signals, strongest first. */
  signals: EvolutionSignal[];
}

/**
 * Kuro's fast-cadence autonomous evolution (ADR-0005): after a Mission
 * completes, the model evaluates the persisted `Friction`, the `Context
 * Snapshot` provenance, and the natural outcome signals, and either makes ZERO
 * edits or commits ONE atomic incremental delta to a Habit or Agent checklist.
 *
 * The Daemon — never the model — owns every write: `@kuro/core` guardrails
 * reject escalation, guardrail weakening, locked targets, and full-file
 * rewrites before a byte is written, and `HomeRepo` commits exactly one file.
 */
export class EvolutionService {
  private readonly store: RuntimeStore;
  private readonly homeRepo: HomeRepo;
  private readonly adapters: HarnessAdapterRegistry;
  private readonly missionBus: MissionEventBus;
  private readonly bus: EvolutionEventBus;
  private readonly idFactory: () => string;
  private readonly now: () => Date;
  private readonly reflectionTimeoutMs: number;
  private readonly enabled: boolean;
  private readonly inflight = new Set<Promise<void>>();
  private readonly controllers = new Set<AbortController>();
  private unsubscribe: (() => void) | null = null;
  private started = false;
  private shuttingDown = false;
  /**
   * ONE mutation queue for reflection, apply, manual revert, and regression
   * detection (ADR-0009). Two `mission.completed` events, or a human click
   * racing the automatic guardrail, must never interleave a Git commit with a
   * SQLite write, and a second revert commit must be impossible.
   */
  private queue: Promise<unknown> = Promise.resolve();
  /** Cache of archive-commit ancestry checks for archived-regression evidence. */
  private ancestorCache = new Map<string, boolean>();

  constructor(options: EvolutionServiceOptions) {
    this.store = options.store;
    this.homeRepo = options.homeRepo;
    this.adapters = options.adapters;
    this.missionBus = options.missionBus;
    this.bus = options.bus;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.now = options.now ?? (() => new Date());
    this.reflectionTimeoutMs = options.reflectionTimeoutMs ?? 120_000;
    this.enabled = options.enabled ?? true;
  }

  /**
   * Subscribes to Mission completion and hydrates the Evolution Timeline from the
   * Home Repo once, when the Daemon boots. Hydration is NOT reflection, so it
   * runs even when reflection is disabled: a fresh runtime store must always be
   * rebuilt from the portable Home Repo history.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.enabled) {
      this.unsubscribe = this.missionBus.subscribeAll((event) => {
        if (event.type === "mission.completed") this.schedule(event.missionId);
      });
    }
    const hydrate = this.hydrateEvolutionHistory()
      .then(() => undefined)
      .catch(() => undefined);
    this.inflight.add(hydrate);
    void hydrate.finally(() => {
      this.inflight.delete(hydrate);
    });
  }

  /**
   * Rebuilds the Evolution Timeline from the Home Repo (ADR-0003, ADR-0009).
   *
   * The Home Repo is the portable source of truth, so a boot against a fresh or
   * reset `state.db` HYDRATES every Evolution commit that SQLite does not know
   * yet — it never reverts one. Revert commits recorded in Git (`Kuro-Evolution
   * -Revert-Of`) are applied to the hydrated rows, so a withdrawn lesson stays
   * withdrawn. The whole pass is idempotent: a second boot finds every id
   * present and every status already synced, and creates nothing.
   */
  async hydrateEvolutionHistory(): Promise<EvolutionHydrationSummary> {
    return this.enqueue(() => this.hydrateEvolutionHistoryUnlocked());
  }

  private async hydrateEvolutionHistoryUnlocked(): Promise<EvolutionHydrationSummary> {
    const summary: EvolutionHydrationSummary = {
      hydrated: [],
      reverted: [],
      failed: [],
    };
    if (this.shuttingDown) return summary;
    const commits = await gitEvolutionCommits(this.homeRepo.path);
    // Loaded once per pass: hydration must not rescan the Home Repo per commit.
    const [habits, agents] = await Promise.all([
      this.homeRepo.listHabits(),
      this.homeRepo.listAgents(),
    ]);
    // Oldest first: an Evolution must exist before its revert is applied.
    for (const commit of [...commits].reverse()) {
      if (this.shuttingDown) break;
      const evolutionId = commit.evolutionId.trim();
      if (evolutionId.length === 0) continue;
      if (commit.revertOf !== null) {
        const applied = this.applyHydratedRevert(commit);
        if (applied !== null) summary.reverted.push(applied);
        continue;
      }
      const existing = this.store.getEvolution(evolutionId);
      if (existing !== null) {
        // Upgraded stores may predate origin/action/archived trailers.
        this.store.backfillEvolutionMetadata(evolutionId, {
          ...(commit.origin !== null
            ? { origin: evolutionOriginFromTrailer(commit) }
            : {}),
          ...(commit.action !== null
            ? { action: evolutionActionFromTrailer(commit) }
            : {}),
          ...(commit.archived ? { archived: true } : {}),
        });
        continue;
      }
      // Paths are read only for a commit that is really about to be hydrated.
      const paths = await gitCommitPaths(this.homeRepo.path, commit.commitHash).catch(
        () => [] as string[],
      );
      if (!isAtomicEvolutionCommit(paths)) continue;
      try {
        const record = await this.hydrateEvolutionCommit(
          evolutionId,
          commit,
          paths,
          { habits, agents },
        );
        summary.hydrated.push(record.id);
      } catch (error) {
        summary.failed.push({
          commitHash: commit.commitHash,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // A user may have run plain `git revert` without Kuro trailers. Its body
    // names the reverted commit, so the Timeline row is marked reverted here
    // (including after a fresh SQLite rebuild) instead of silently staying
    // "applied" and being re-applied by the next Dream pass.
    if (!this.shuttingDown) {
      // Net plain-revert state: reverting a revert restores the Evolution.
      const plainReverts = await gitPlainReverts(this.homeRepo.path);
      const rows = this.store.listEvolutions();
      const state = resolvePlainRevertState(
        plainReverts,
        rows.map((evolution) => evolution.commitHash),
        commits
          .filter((commit) => commit.revertOf !== null)
          .map((commit) => ({
            commitHash: commit.commitHash,
            revertsCommit: commit.revertOf!,
          })),
      );
      for (const row of rows) {
        if (state.reverted.has(row.commitHash)) {
          if (row.status !== "applied") continue;
          const revertCommit =
            state.lastRevertByEvolution.get(row.commitHash) ?? null;
          try {
            this.store.markEvolutionReverted(row.id, {
              status: "reverted",
              revertCommit: revertCommit ?? row.commitHash,
              rollbackReason:
                "reverted in the Home Repo with plain git revert",
            });
            summary.reverted.push(row.id);
          } catch {
            // A row that moved on stays as is.
          }
        } else if (state.touched.has(row.commitHash) && row.status !== "applied") {
          // A plain revert of the revert restored this Evolution.
          this.store.markEvolutionReapplied(row.id);
        }
      }
    }
    return summary;
  }

  /**
   * Rebuilds ONE Evolution row from its commit: trailers for identity, evidence
   * and provenance, the real diff for the delta, and the Home Repo for the
   * target's current title.
   */
  private async hydrateEvolutionCommit(
    evolutionId: string,
    commit: GitEvolutionCommit,
    paths: readonly string[],
    documents: {
      habits: readonly { id: string; title: string }[];
      agents: readonly { id: string; name: string }[];
    },
  ): Promise<EvolutionRecord> {
    const relativePath = paths[0]!;
    const { habits, agents } = documents;
    // The changed path is the authoritative Git tree truth: the target kind and
    // id come from it, never from a trailer that could disagree with the tree.
    // The document's frontmatter id AT THAT COMMIT wins over the file stem, so a
    // hand-renamed file keeps its real id without rescanning the Home Repo.
    const [patch, blob, mission] = await Promise.all([
      gitShowCommitPatch(this.homeRepo.path, commit.commitHash).catch(() => ""),
      gitShowFile(this.homeRepo.path, `${commit.commitHash}:${relativePath}`).catch(
        () => null,
      ),
      commit.missionId === null
        ? Promise.resolve(null)
        : Promise.resolve(this.store.getMission(commit.missionId)),
    ]);
    const target = evolutionTargetFromPath(relativePath, frontmatterIdOf(blob));
    const document =
      target.kind === "habit"
        ? habits.find((habit) => habit.id === target.id)
        : agents.find((agent) => agent.id === target.id);
    // The Home Repo is authoritative for the document's CURRENT title; a
    // document that has since been deleted keeps its id as the label.
    const targetTitle =
      document === undefined
        ? target.id
        : "title" in document
          ? document.title
          : document.name;
    const origin = evolutionOriginFromTrailer(commit);
    const action = evolutionActionFromTrailer(commit);
    const delta = deriveDeltaFromCommit(commit, action, patch, commit.title ?? commit.subject);
    // Normalized to a UTC ISO instant: `appliedAt` is compared as a STRING
    // against Mission timestamps, so a `+08:00` author date must not slip in.
    const appliedAt =
      isoInstant(commit.appliedAt) ??
      isoInstant(commit.committedAt) ??
      this.now().toISOString();
    // Sanitized exactly like the commit trailer, so a pre-restart row and a
    // hydrated row carry the SAME title.
    const title = commitTrailerValue(
      commit.title ?? commit.subject ?? targetTitle,
    );
    return this.store.createEvolution({
      id: evolutionId,
      // The Mission trailer is always written by `applyEvolution`; a hand-made
      // commit without it keeps a schema-valid placeholder instead of "".
      missionId: commit.missionId ?? "unknown",
      // The Project trailer is what makes the row portable; a commit written
      // before it existed falls back to the Mission's binding when available.
      projectId: commit.projectId ?? mission?.projectId ?? "unknown",
      targetKind: target.kind,
      targetId: target.id,
      targetTitle,
      targetPath: relativePath,
      origin,
      action,
      archived: commit.archived,
      title,
      signal: evolutionSignalFromTrailer(commit),
      rationale: `Recovered from Home Repo commit ${commit.commitHash.slice(0, 7)}: the runtime store had no record of this evolution.`,
      delta,
      baseCommit: commit.parents[0] ?? commit.commitHash,
      commitHash: commit.commitHash,
      evidence: {
        missionObjective:
          mission?.objective ?? "Recovered from the Home Repo commit",
        outcome: commit.archived
          ? "hydrated whole-document archive from the portable Home Repo history"
          : "hydrated at boot from the portable Home Repo history",
        signal: evolutionSignalFromTrailer(commit),
        harnessId: null,
        frictionIds: commit.frictionIds,
        contextSnapshotIds: commit.contextSnapshotIds,
        homeCommit: commit.parents[0] ?? null,
        includedRuleIds: [],
        lesson: delta.content ?? delta.target ?? title,
        quote: delta.target ?? delta.content ?? title,
        redactions: commit.redactions,
        historySource: commit.historySource,
        historyProject: commit.historyProject,
        historyTranscript: commit.historyTranscript,
      },
      diffLines: diffLinesFromPatch(patch),
      tokenDelta: 0,
      status: "applied",
      appliedAt,
    });
  }

  /** Marks one hydrated Evolution reverted when Git already carries its revert. */
  private applyHydratedRevert(commit: GitEvolutionCommit): string | null {
    const evolutionId = commit.evolutionId.trim();
    const evolution = this.store.getEvolution(evolutionId);
    // Unknown or already-synced: nothing to do (this is the idempotent path).
    if (evolution === null || evolution.status !== "applied") return null;
    try {
      const record = this.store.markEvolutionReverted(evolutionId, {
        status: /^post-evolution regression/i.test(commit.reason ?? "")
          ? "auto-reverted"
          : "reverted",
        revertCommit: commit.commitHash,
        rollbackReason:
          commit.reason ?? `reverted in the Home Repo (${commit.commitHash.slice(0, 7)})`,
        ...(() => {
          const instant =
            isoInstant(commit.revertedAt) ?? isoInstant(commit.committedAt);
          return instant === null ? {} : { revertedAt: instant };
        })(),
      });
      return record.id;
    } catch {
      // A row that moved on between the check and the update stays as it is.
      return null;
    }
  }

  /**
   * Stops admission and aborts any reflection turn still running, so a
   * shutting-down Daemon never writes to a closed runtime store.
   */
  shutdown(): void {
    this.shuttingDown = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  /** Waits for every reflection pass already started, including queued work. */
  async settledAll(): Promise<void> {
    await Promise.allSettled([...this.inflight]);
    await this.queue.then(
      () => undefined,
      () => undefined,
    );
  }

  /**
   * Runs one Evolution operation strictly after the previous one. Re-entrant
   * callers use the `*Unlocked` variants, so a queued pass never deadlocks.
   */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Starts the post-Mission pass WITHOUT awaiting it: a Mission's completion
   * must never wait on (or fail because of) its own reflection. Tests call
   * `settledAll()` to observe the deterministic result.
   */
  schedule(missionId: string): void {
    if (!this.enabled || this.shuttingDown) return;
    const run = this.reflect(missionId)
      .then(() => undefined)
      .catch(() => undefined);
    this.inflight.add(run);
    void run.finally(() => {
      this.inflight.delete(run);
    });
  }

  /** Every Evolution, newest first (the Timeline's read model). */
  listEvolutions(missionId?: string): EvolutionRecord[] {
    return this.store.listEvolutions(missionId);
  }

  /** One Evolution commit with its evidence, attribution, and real Git patch. */
  async inspectEvolution(evolutionId: string): Promise<EvolutionInspection> {
    const evolution = this.requireEvolution(evolutionId);
    const [habits, agents, patch] = await Promise.all([
      this.homeRepo.listHabits(),
      this.homeRepo.listAgents(),
      gitShowCommitPatch(this.homeRepo.path, evolution.commitHash).catch(
        () => "",
      ),
    ]);
    const target =
      evolution.targetKind === "habit"
        ? habits.find((habit) => habit.id === evolution.targetId)
        : agents.find((agent) => agent.id === evolution.targetId);
    const friction = evolution.evidence.frictionIds
      .map(
        (id) =>
          this.store.getFriction(evolution.missionId, id) ??
          // Dream/onboarding evidence legitimately spans several Missions, so
          // a global id lookup is the authoritative fallback.
          this.store.findFriction(id),
      )
      .filter((record): record is FrictionRecord => record !== null);
    const snapshots: EvolutionSnapshotAttribution[] =
      evolution.evidence.contextSnapshotIds
        .map(
          (id) =>
            this.store.getContextSnapshot(evolution.missionId, id) ??
            this.store.findContextSnapshot(id),
        )
        .filter(
          (snapshot): snapshot is ContextSnapshotRecord => snapshot !== null,
        )
        .map((snapshot) => ({
          id: snapshot.id,
          scope: snapshot.scope,
          agentId: snapshot.agentId,
          homeCommit: snapshot.homeCommit,
          tokenEstimate: snapshot.tokenEstimate,
          includedRuleIds: snapshot.includedRuleIds,
          createdAt: snapshot.createdAt,
        }));
    return {
      evolution,
      targetLocked: target?.locked ?? false,
      targetMissing: target === undefined,
      patch,
      friction,
      snapshots,
    };
  }

  /**
   * One post-Mission reflection pass (AC 1, AC 2): roll back any clear
   * regression first, then decide whether this Mission taught a durable lesson.
   * A pass with no evidence, no lesson, or a rejected delta writes NOTHING.
   */
  async reflect(missionId: string): Promise<EvolutionReflectionPass> {
    return this.enqueue(async () => {
      const autoReverted = await this.detectRegressionsUnlocked();
      const outcome = await this.reflectMission(missionId);
      return { missionId, outcome, autoReverted };
    });
  }

  /**
   * `git revert`s every applied Evolution that a clear later regression signal
   * invalidated, and marks it `auto-reverted` (AC 5).
   */
  async detectRegressions(): Promise<EvolutionRecord[]> {
    return this.enqueue(() => this.detectRegressionsUnlocked());
  }

  /**
   * One-click `git revert` of an Evolution (AC 4), or the automatic rollback the
   * regression guardrails trigger (AC 5).
   */
  async revert(
    evolutionId: string,
    options: RevertEvolutionOptions,
  ): Promise<EvolutionRecord> {
    return this.enqueue(() => this.revertUnlocked(evolutionId, options));
  }

  /**
   * Rolls back the ONE Evolution a clear regression invalidated (AC 5).
   *
   * At most one commit is withdrawn per pass, and it is the MOST RECENT one
   * whose target was in force for the offending run: several Habits are compiled
   * into every Mission, so "a corrective interjection happened" alone must never
   * sweep every learned rule. If the newest candidate cannot be withdrawn (a
   * conflicting later edit), the failure is broadcast and the pass CONTINUES to
   * the next older candidate instead of starving it forever.
   */
  private async detectRegressionsUnlocked(): Promise<EvolutionRecord[]> {
    const applied = [...this.store.listAppliedEvolutions()].sort((left, right) =>
      right.appliedAt.localeCompare(left.appliedAt),
    );
    for (const evolution of applied) {
      if (this.shuttingDown) return [];
      // An onboarding seed is a user-approved personal preference; it is never
      // withdrawn by a later Mission's friction. Dream consolidation, by
      // contrast, participates in ADR-0005's regression auto-rollback because
      // it is an autonomous knowledge change attributable to later Context
      // Snapshots that actually carried the consolidated Habit.
      if (evolution.origin === "onboarding") continue;
      if (this.store.getEvolution(evolution.id)?.status !== "applied") continue;
      const evidence = await this.findRegressionEvidence(evolution);
      if (evidence === null) continue;
      try {
        return [
          await this.revertUnlocked(evolution.id, {
            auto: true,
            reason: `post-evolution regression: ${evidence}`,
          }),
        ];
      } catch (error) {
        // Never silent: a rollback that could not be applied leaves the
        // Evolution in force and broadcasts why, so the Timeline can show it.
        this.bus.publish({
          type: "evolution.revert-failed",
          missionId: evolution.missionId,
          evolution: this.store.getEvolution(evolution.id) ?? evolution,
          reason: error instanceof Error ? error.message : String(error),
          createdAt: this.now().toISOString(),
        });
        // Fall through: an older Evolution may still be withdrawable.
      }
    }
    return [];
  }

  private async revertUnlocked(
    evolutionId: string,
    options: RevertEvolutionOptions,
  ): Promise<EvolutionRecord> {
    // The authoritative status is re-read INSIDE the serialized section, so a
    // second click (or the automatic guardrail racing a manual revert) can
    // never create a second revert commit.
    const evolution = this.requireEvolution(evolutionId);
    if (evolution.status !== "applied") {
      throw new EvolutionNotRevertibleError(evolutionId, evolution.status);
    }
    const revertedAt = this.now().toISOString();
    const result = await this.homeRepo.revertEvolution({
      commitHash: evolution.commitHash,
      relativePath: evolution.targetPath,
      message: revertCommitMessage(evolution, options.reason, revertedAt),
      ...(options.auto === true ? { auto: true } : {}),
    });
    const record = this.store.markEvolutionReverted(evolutionId, {
      status: options.auto === true ? "auto-reverted" : "reverted",
      revertCommit: result.commitHash,
      rollbackReason: options.reason,
      revertedAt,
    });
    this.bus.publish({
      type:
        record.status === "auto-reverted"
          ? "evolution.auto-reverted"
          : "evolution.reverted",
      missionId: record.missionId,
      evolution: record,
      reason: options.reason,
      createdAt: this.now().toISOString(),
    });
    return record;
  }

  private requireEvolution(evolutionId: string): EvolutionRecord {
    const evolution = this.store.getEvolution(evolutionId);
    if (!evolution) throw new EvolutionNotFoundError(evolutionId);
    return evolution;
  }

  /**
   * Records a pass that made ZERO edits, together with WHY. This is the audit
   * trail for "nothing durable was learned" and for every guardrail refusal; it
   * never creates a commit and never mutates the Home Repo.
   */
  private publishSkip(
    missionId: string,
    reason: string,
  ): EvolutionReflectionOutcome {
    this.bus.publish({
      type: "evolution.skipped",
      missionId,
      evolution: null,
      reason,
      createdAt: this.now().toISOString(),
    });
    return skipped(missionId, reason);
  }

  private async reflectMission(
    missionId: string,
  ): Promise<EvolutionReflectionOutcome> {
    if (this.shuttingDown) {
      return this.publishSkip(missionId, "the Daemon is shutting down");
    }
    const mission = this.store.getMission(missionId);
    if (!mission) {
      return this.publishSkip(missionId, `Mission ${missionId} does not exist`);
    }
    if (mission.state !== "completed") {
      return this.publishSkip(
        missionId,
        `Mission ${missionId} is ${mission.state}; only a completed Mission is reflected on`,
      );
    }
    const evidence = await this.gatherEvidence(mission);
    if (typeof evidence === "string") return this.publishSkip(missionId, evidence);

    const prompt = buildReflectionPrompt({
      ...evidence,
      habits: await this.homeRepo.listHabits(),
      agents: await this.homeRepo.listAgents(),
      // Recent lessons from THIS Project (including rolled-back ones) so the
      // model never repeats a lesson the user already withdrew.
      recentEvolutions: this.store
        .listEvolutions()
        .filter((evolution) => evolution.projectId === evidence.mission.projectId),
    });
    const answer = await this.askModel(evidence, prompt);
    if (!answer.ok) return this.publishSkip(missionId, answer.reason);

    const reflection = answer.reflection;
    if (reflection.lesson === null) {
      return this.publishSkip(
        missionId,
        "the reflection found no durable lesson worth keeping",
      );
    }
    if (reflection.target === null || reflection.delta === null) {
      return this.publishSkip(
        missionId,
        "the reflection named a lesson without an atomic delta to commit",
      );
    }

    // ADR-0007: the model DECLARES its authority impact, and a declared
    // weakening is refused in code before any text heuristic has to see it.
    const impactViolation = authorityImpactViolation(reflection.authorityImpact);
    if (impactViolation !== null) {
      return this.publishSkip(
        missionId,
        `code guardrails rejected the proposed evolution: ${impactViolation.code} (${impactViolation.message})`,
      );
    }

    const signal = pickSignal(reflection.signal, evidence.signals);
    // A lesson the user already withdrew is never silently re-introduced: the
    // comparison is code-enforced (normalized delta text), not prompt-deep.
    const withdrawn = this.previouslyWithdrawnLesson(
      reflection.target.kind,
      reflection.target.id,
      reflection.delta,
    );
    if (withdrawn !== null) {
      return this.publishSkip(
        missionId,
        `previously_reverted: ${withdrawn.targetKind}:${withdrawn.targetId} already carried this exact rule and you withdrew it (${withdrawn.id})`,
      );
    }

    const id = this.idFactory();
    const title = commitTrailerValue(
      (reflection.title ?? reflection.lesson).slice(0, 160),
    );
    const appliedAt = this.now().toISOString();
    let applied;
    try {
      applied = await this.homeRepo.applyEvolution({
        evolutionId: id,
        missionId,
        projectId: mission.projectId,
        targetKind: reflection.target.kind,
        targetId: reflection.target.id,
        delta: reflection.delta,
        title,
        appliedAt,
        signal,
        authorityImpact: reflection.authorityImpact,
        frictionIds: evidence.friction.map((record) => record.id),
        contextSnapshotIds: evidence.snapshots.map((snapshot) => snapshot.id),
      });
    } catch (error) {
      if (error instanceof EvolutionGuardrailError) {
        const codes = error.violations
          .map((violation) => violation.code)
          .join(", ");
        return this.publishSkip(
          missionId,
          `code guardrails rejected the proposed evolution: ${codes}`,
        );
      }
      if (error instanceof EvolutionTargetNotFoundError) {
        return this.publishSkip(missionId, error.message);
      }
      return this.publishSkip(
        missionId,
        `the evolution could not be committed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    // The Home Repo commit exists at this point. If the runtime store cannot
    // record it, the commit is undone rather than left as an orphan: a commit no
    // Timeline row names could never be inspected or reverted from the UI.
    let record;
    try {
      record = this.store.createEvolution({
        id,
        missionId,
        projectId: mission.projectId,
        targetKind: reflection.target.kind,
        targetId: reflection.target.id,
        targetTitle: applied.targetTitle,
        targetPath: applied.relativePath,
        origin: "reflection",
        action: "update",
        title,
        signal,
        rationale: reflection.rationale ?? reflection.lesson,
        delta: reflection.delta,
        baseCommit: applied.baseCommit,
        commitHash: applied.commitHash,
        evidence: evidenceFor(evidence, reflection, signal),
        diffLines: applied.diffLines,
        tokenDelta: applied.tokenDelta,
        appliedAt,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const rolledBack = await this.homeRepo
        .revertEvolution({
          commitHash: applied.commitHash,
          relativePath: applied.relativePath,
          message: [
            `revert(evolution): withdraw unrecorded ${id}`,
            "",
            `Kuro-Evolution-Id: ${id}`,
            `Kuro-Evolution-Revert-Of: ${applied.commitHash}`,
          ].join("\n"),
        })
        .then(
          () => true,
          () => false,
        );
      return this.publishSkip(
        missionId,
        rolledBack
          ? `the evolution commit ${applied.commitHash} could not be recorded (${detail}) and was rolled back`
          : `the evolution commit ${applied.commitHash} could NOT be recorded (${detail}) and could NOT be rolled back — inspect the Home Repo`,
      );
    }

    this.bus.publish({
      type: "evolution.applied",
      missionId,
      evolution: record,
      reason: null,
      createdAt: this.now().toISOString(),
    });
    return { missionId, status: "applied", evolution: record, reason: null };
  }

  /**
   * Reads everything the reflection is allowed to reason from. An outcome with
   * NO natural signal at all is answered here, without spending a Harness turn:
   * a Mission that produced nothing observable has nothing to learn from.
   */
  private async gatherEvidence(
    mission: MissionRecord,
  ): Promise<ReflectionEvidence | string> {
    const agent = await this.homeRepo.findAgent(mission.leaderAgentId);
    if (!agent) {
      return `the Mission's Leader Agent ${mission.leaderAgentId} is gone from the Home Repo`;
    }
    const project = await this.homeRepo.findProject(mission.projectId);
    if (!project) {
      return `the Mission's Project ${mission.projectId} is no longer registered`;
    }
    const friction = this.store.listFriction(mission.id);
    const reviews = this.store.listMissionReviews(mission.id);
    const interventions = this.store.listHumanInterventions(mission.id);
    const acceptance = this.store.getMissionAcceptance(mission.id);
    const signals: EvolutionSignal[] = [];
    // A live interjection is recorded twice (the intervention row AND its
    // `human_intervention` Friction), so either one is the human-step-in signal.
    if (
      interventions.length > 0 ||
      friction.some((record) => record.kind === "human_intervention")
    ) {
      signals.push("human-intervention");
    }
    if (reviews.some((review) => review.verdict === "rejected")) {
      signals.push("review-rejection");
    }
    // A manual revert is a first-class natural outcome signal (Issue #9): the
    // user told Kuro its own lesson was wrong, so the next reflection must see
    // it. "Recent" means since this Project's previous Mission started, which
    // covers the window between two Missions where the user actually clicked
    // Undo.
    if (this.recentManualReverts(mission).length > 0) {
      signals.push("manual-revert");
    }
    if (friction.length > 0) signals.push("friction");
    if (acceptance !== null) signals.push("clean-acceptance");
    if (signals.length === 0) {
      return "this Mission produced no Friction, interjection, review verdict, manual revert, or acceptance to learn from";
    }
    return {
      mission,
      project,
      agent,
      friction,
      reviews,
      interventions,
      acceptance,
      snapshots: this.store.listContextSnapshots(mission.id),
      signals,
    };
  }

  /**
   * Manually reverted Evolutions of this Project that the coming reflection has
   * not accounted for yet: everything withdrawn since the Project's previous
   * Mission started (or every one of them, for the Project's first Mission).
   */
  private recentManualReverts(mission: MissionRecord): EvolutionRecord[] {
    const previousStart =
      this.store
        .listMissions(mission.projectId)
        .filter(
          (candidate) =>
            candidate.id !== mission.id && candidate.createdAt <= mission.createdAt,
        )
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        .at(-1)?.createdAt ?? "";
    return this.store
      .listEvolutions()
      .filter(
        (evolution) =>
          evolution.projectId === mission.projectId &&
          evolution.status === "reverted" &&
          evolution.revertedAt !== null &&
          evolution.revertedAt >= previousStart,
      );
  }

  /**
   * The Evolution on the same target that already carried this EXACT rule and
   * was withdrawn — by the user (`reverted`) or by the regression guardrail
   * (`auto-reverted`). Re-proposing it is skipped in code, so an Undo can never
   * be silently undone and a rule the guardrail judged harmful cannot sneak
   * back in via a different delta kind.
   */
  private previouslyWithdrawnLesson(
    targetKind: EvolutionTargetKind,
    targetId: string,
    delta: EvolutionDelta,
  ): EvolutionRecord | null {
    const rule = deltaRuleText(delta);
    if (rule.length === 0) return null;
    return (
      this.store
        .listEvolutions()
        .find(
          (evolution) =>
            evolution.targetKind === targetKind &&
            evolution.targetId === targetId &&
            (evolution.status === "reverted" ||
              evolution.status === "auto-reverted") &&
            deltaRuleText(evolution.delta) === rule,
        ) ?? null
    );
  }

  /**
   * Runs the reflection turn through the ONE execution seam (`HarnessAdapter`),
   * read-only, bounded, and never recorded as a Mission turn: it observes the
   * Mission, it is not part of it.
   */
  private async askModel(
    evidence: ReflectionEvidence,
    prompt: string,
  ): Promise<
    | { ok: true; reflection: EvolutionReflection }
    | { ok: false; reason: string }
  > {
    const adapter = this.adapters.find(evidence.agent.harness);
    if (!adapter) {
      return {
        ok: false,
        reason: `Harness ${evidence.agent.harness} has no adapter, so the Mission cannot be reflected on`,
      };
    }
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => {
      controller.abort();
    }, this.reflectionTimeoutMs);
    timer.unref?.();
    const request: HarnessRunRequest = {
      missionId: evidence.mission.id,
      taskId: null,
      workerRunId: null,
      turnId: null,
      projectId: evidence.project.id,
      // A reflection only ever READS the Project checkout: the Daemon owns the
      // only write this pass may cause (the Home Repo commit).
      projectPath: evidence.project.path,
      agentId: evidence.agent.id,
      agentRole: evidence.agent.role,
      agentInstructions: evidence.agent.instructions,
      harnessId: evidence.agent.harness,
      objective:
        "Reflect on this completed Mission and report at most one durable lesson as a single JSON object.",
      contextPrompt: prompt,
      permissionMode: "read-only",
      ...harnessScopedAgentOptions(evidence.agent, evidence.agent.harness),
      worktreePreference: evidence.agent.worktreePreference,
      continuity: {
        mode: "fresh",
        nativeSessionId: null,
        handoffPacketId: null,
        turnIndex: 1,
        reason: null,
      },
    };

    let output = "";
    let failure: string | null = null;
    try {
      for await (const event of adapter.run(request, controller.signal)) {
        if (event.type === "output") output += event.text;
        else if (event.type === "failed") {
          failure = event.reason;
          break;
        } else if (event.type === "completed") break;
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
    if (controller.signal.aborted && !this.shuttingDown) {
      return { ok: false, reason: "the reflection turn timed out" };
    }
    if (this.shuttingDown) {
      return { ok: false, reason: "the Daemon is shutting down" };
    }
    if (failure !== null) {
      return { ok: false, reason: `the reflection turn failed: ${failure}` };
    }
    const parsed = parseEvolutionReflection(output);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    return { ok: true, reflection: parsed.reflection };
  }

  /**
   * The clearest regression a later Mission observed while THIS Evolution was
   * actually in force. The match is deliberately narrow, so a benign or
   * unrelated signal never withdraws a learned rule (AC 5):
   *
   * - the Evolution must have been applied before the Mission started;
   * - the Friction must be a corrective human override or a Reviewer rejection;
   * - the compiled context IN FORCE for the offending run must have carried the
   *   evolved Habit (`includedRuleIds`) or the evolved Agent (`agentId`), never
   *   merely "some rule was in the Mission".
   */
  private async findRegressionEvidence(
    evolution: EvolutionRecord,
  ): Promise<string | null> {
    // A whole-document archive removes the Habit from future compiled contexts,
    // so the normal "snapshot still carried the rule" check can never match.
    // Attribute a corrective later interjection by its subject instead.
    if (evolution.origin === "dream" && evolution.archived) {
      return this.findArchivedDreamRegression(evolution);
    }
    // Reflection evidence is Project-scoped; Dream is global knowledge, so its
    // regression evidence may come from any Project that later carried the
    // consolidated Habit in a compiled Context Snapshot.
    const missions = this.store
      .listMissions(
        evolution.origin === "dream" ? undefined : evolution.projectId,
      )
      .filter(
        (mission) =>
          mission.id !== evolution.missionId &&
          mission.createdAt > evolution.appliedAt,
      );
    for (const mission of missions) {
      const snapshots = this.store.listContextSnapshots(mission.id);
      const friction = this.store
        .listFriction(mission.id)
        .filter(
          (record) =>
            REGRESSION_FRICTION_KINDS.includes(record.kind) &&
            // A user interjection only counts when it CORRECTS the work; an
            // additive "also add a comment" is not a regression signal.
            (record.kind !== "human_intervention" ||
              isCorrectiveOverride(record.message)),
        );
      if (friction.length === 0) continue;
      for (const record of friction) {
        // Attribute through the run that produced the Friction when it has its
        // own Context Snapshot, so a rule that was not in force for THAT run is
        // never blamed.
        // Attribute ONLY through the compiled context that actually produced
        // the Friction: the offending Worker Run's own snapshot when the record
        // names one, and the Mission's snapshots otherwise. Never fall back to
        // "some snapshot in the Mission", which would blame a rule the run did
        // not carry.
        const scope =
          record.workerRunId === null
            ? snapshots
            : snapshots.filter(
                (snapshot) => snapshot.workerRunId === record.workerRunId,
              );
        if (scope.length === 0) continue;
        let attributed = false;
        for (const snapshot of scope) {
          if (
            snapshot.homeCommit === null ||
            record.createdAt < snapshot.createdAt ||
            !snapshotCarriesTarget(snapshot, evolution)
          ) {
            continue;
          }
          if (evolution.origin === "dream") {
            const key = `${evolution.commitHash}\u001f${snapshot.homeCommit}`;
            let descends = this.ancestorCache.get(key);
            if (descends === undefined) {
              descends =
                snapshot.homeCommit === evolution.commitHash ||
                (await gitIsAncestor(
                  this.homeRepo.path,
                  evolution.commitHash,
                  snapshot.homeCommit,
                ));
              this.ancestorCache.set(key, descends);
            }
            if (!descends) continue;
          }
          attributed = true;
          break;
        }
        if (!attributed) continue;
        return `Mission ${mission.id} ("${mission.objective}") recorded ${record.kind}: ${record.message}`;
      }
    }
    return null;
  }
  /**
   * A later Mission's corrective Friction after a whole-Habit archive. The rule
   * is absent from that Mission's compiled Context Snapshot by design, so the
   * evidence is a post-commit snapshot plus a corrective message that names the
   * archived Habit/rule rather than an unrelated failure.
   */
  private async findArchivedDreamRegression(
    evolution: EvolutionRecord,
  ): Promise<string | null> {
    const generic = new Set([
      "the",
      "and",
      "for",
      "with",
      "always",
      "never",
      "this",
      "that",
      "use",
      "keep",
      "rule",
      "rules",
      "habit",
      "habits",
      "should",
      "must",
      "obsolete",
      "deprecated",
      "legacy",
      "unused",
      "archived",
      "removed",
      "avoid",
      "prefer",
      "old",
    ]);
    const sourceText = `${evolution.targetTitle} ${evolution.delta.target ?? ""}`;
    const tokens = [
      ...new Set(
        sourceText.toLowerCase().match(/[a-z0-9_-]{3,}|[\u4e00-\u9fff]{2,}/g) ?? [],
      ),
    ].filter((token) => !generic.has(token));
    const identifiers = [...sourceText.matchAll(/`([^`]+)`/g)]
      .map((match) => match[1]!.trim())
      .filter((identifier) => identifier.length > 0);
    if (tokens.length === 0 && identifiers.length === 0) return null;
    const missions = this.store
      .listMissions()
      .filter(
        (mission) =>
          mission.id !== evolution.missionId &&
          mission.createdAt > evolution.appliedAt,
      );
    for (const mission of missions) {
      const snapshots = this.store
        .listContextSnapshots(mission.id)
        .filter(
          (snapshot) =>
            snapshot.homeCommit !== null &&
            snapshot.createdAt > evolution.appliedAt,
        );
      for (const snapshot of snapshots) {
        // The snapshot must actually descend from the archive commit.
        const key = `${evolution.commitHash}\u001f${snapshot.homeCommit}`;
        let descends = this.ancestorCache.get(key);
        if (descends === undefined) {
          descends =
            snapshot.homeCommit === evolution.commitHash ||
            (await gitIsAncestor(
              this.homeRepo.path,
              evolution.commitHash,
              snapshot.homeCommit!,
            ));
          this.ancestorCache.set(key, descends);
        }
        if (!descends) continue;
        const friction = this.store
          .listFriction(mission.id)
          .filter(
            (record) =>
              REGRESSION_FRICTION_KINDS.includes(record.kind) &&
              record.createdAt >= snapshot.createdAt &&
              record.workerRunId === snapshot.workerRunId &&
              (record.kind !== "human_intervention" ||
                isCorrectiveOverride(record.message)),
          );
        for (const record of friction) {
          const message = record.message.toLowerCase();
          const matches = tokens.filter((token) => message.includes(token));
          // Require two distinct non-stopword subject tokens, or an exact
          // backticked technical identifier. One generic word is never enough.
          const strong =
            matches.length >= 2 ||
            identifiers.some((identifier) =>
              record.message.includes(identifier),
            );
          if (!strong) continue;
          return `Mission ${mission.id} ("${mission.objective}") recorded ${record.kind}: ${record.message}`;
        }
      }
    }
    return null;
  }
}

/** True for the one path shape an atomic Evolution may touch. */
function isEvolutionDocumentPath(relativePath: string): boolean {
  const segments = relativePath.split("/");
  return (
    (segments[0] === "habits" || segments[0] === "agents") &&
    segments.length >= 2 &&
    relativePath.endsWith(".md") &&
    segments.every((segment) => segment !== "" && segment !== "." && segment !== "..")
  );
}

/** An atomic Evolution commit touched exactly one Habit/Agent document. */
function isAtomicEvolutionCommit(paths: readonly string[]): boolean {
  const relativePath = paths[0];
  return (
    paths.length === 1 &&
    relativePath !== undefined &&
    isEvolutionDocumentPath(relativePath)
  );
}

/**
 * The Evolution target, derived from the changed path — the authoritative Git
 * tree truth. A `Kuro-Evolution-Target` trailer is never trusted over the diff:
 * a mismatched trailer must not make hydration name a document the commit never
 * touched.
 */
/** The `id` a document's YAML frontmatter declares, or `null` when it has none. */
function frontmatterIdOf(raw: string | null): string | null {
  if (raw === null) return null;
  const parsed = parseFrontmatter(raw);
  if (parsed.status !== "frontmatter") return null;
  const id = parsed.block.data.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

function evolutionTargetFromPath(
  relativePath: string,
  frontmatterId: string | null = null,
): { kind: EvolutionTargetKind; id: string } {
  const segments = relativePath.split("/");
  const fileName = segments[segments.length - 1] ?? "";
  return {
    kind: segments[0] === "agents" ? "agent" : "habit",
    id: frontmatterId ?? fileName.replace(/\.md$/, ""),
  };
}

/** The recorded signal trailer, or `friction` when it is absent/unknown. */
function evolutionSignalFromTrailer(
  commit: GitEvolutionCommit,
): EvolutionSignal {
  return EVOLUTION_SIGNALS.includes(commit.signal as EvolutionSignal)
    ? (commit.signal as EvolutionSignal)
    : "friction";
}

/** A Git author date as a UTC ISO instant, or `null` when it is not one. */
function isoInstant(value: string | null): string | null {
  if (value === null) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/** The recorded origin trailer, or `reflection` for a legacy commit. */
function evolutionOriginFromTrailer(
  commit: GitEvolutionCommit,
): EvolutionOrigin {
  return EVOLUTION_ORIGINS.includes(commit.origin as EvolutionOrigin)
    ? (commit.origin as EvolutionOrigin)
    : "reflection";
}

/** The recorded action trailer, or `update` for a legacy commit. */
function evolutionActionFromTrailer(
  commit: GitEvolutionCommit,
): EvolutionAction {
  return EVOLUTION_ACTIONS.includes(commit.action as EvolutionAction)
    ? (commit.action as EvolutionAction)
    : "update";
}

/**
 * The delta an Evolution commit performed. A Dream/onboarding commit records
 * the exact rule line it touched as a trailer, so hydration never has to guess
 * from a diff that also contains YAML frontmatter.
 */
function deriveDeltaFromCommit(
  commit: GitEvolutionCommit,
  action: EvolutionAction,
  patch: string,
  fallbackTitle: string,
): EvolutionDelta {
  const rule = commit.rule?.trim() ?? "";
  if (rule.length > 0) {
    return action === "seed"
      ? { kind: "append", target: null, content: rule }
      : { kind: "remove", target: rule, content: null };
  }
  return deriveDeltaFromPatch(patch, fallbackTitle);
}

/** The delta an Evolution commit performed, derived from its own diff. */
function deriveDeltaFromPatch(
  patch: string,
  fallbackTitle: string,
): EvolutionDelta {
  const { added, removed } = changedLines(patch);
  const addedLine = added[0]?.trim() ?? "";
  const removedLine = removed[0]?.trim() ?? "";
  if (addedLine.length > 0 && removedLine.length === 0) {
    return { kind: "append", target: null, content: addedLine };
  }
  if (addedLine.length > 0 && removedLine.length > 0) {
    return { kind: "replace", target: removedLine, content: addedLine };
  }
  if (removedLine.length > 0) {
    return { kind: "remove", target: removedLine, content: null };
  }
  return { kind: "append", target: null, content: fallbackTitle };
}

/** The compact diff a hydrated row shows in the Timeline. */
function diffLinesFromPatch(patch: string): DiffLine[] {
  const { added, removed } = changedLines(patch);
  return [
    ...removed.map((text): DiffLine => ({ type: "del", text })),
    ...added.map((text): DiffLine => ({ type: "add", text })),
  ];
}

/** The rule lines a commit patch added and removed, header noise excluded. */
function changedLines(patch: string): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of patch.split("\n")) {
    if (
      line.startsWith("+++") ||
      line.startsWith("---") ||
      line.startsWith("@@")
    ) {
      continue;
    }
    if (line.startsWith("+")) added.push(line.slice(1));
    else if (line.startsWith("-")) removed.push(line.slice(1));
  }
  return { added, removed };
}

/** A rule line normalized for "is this the same lesson?" comparison. */
function normalizeLessonLine(text: string): string {
  return text
    .trim()
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/** The rule one delta writes or removes, normalized for comparison. */
function deltaRuleText(delta: EvolutionDelta): string {
  return normalizeLessonLine(
    delta.kind === "remove" ? (delta.target ?? "") : (delta.content ?? ""),
  );
}

function skipped(missionId: string, reason: string): EvolutionReflectionOutcome {
  return { missionId, status: "skipped", evolution: null, reason };
}

/**
 * The model's own `signal` is honored only when the Daemon observed it; a
 * signal invented by the model is replaced by the strongest observed one, so
 * an Evolution can never claim evidence the Mission does not contain.
 */
function pickSignal(
  proposed: EvolutionSignal | null,
  observed: readonly EvolutionSignal[],
): EvolutionSignal {
  if (proposed !== null && observed.includes(proposed)) return proposed;
  return observed[0] ?? "friction";
}

function evidenceFor(
  evidence: ReflectionEvidence,
  reflection: EvolutionReflection,
  signal: EvolutionSignal,
): EvolutionEvidence {
  const lastSnapshot = evidence.snapshots.at(-1) ?? null;
  const includedRuleIds = [
    ...new Set(evidence.snapshots.flatMap((snapshot) => snapshot.includedRuleIds)),
  ].sort();
  const quote =
    evidence.interventions[0]?.message ??
    evidence.friction[0]?.message ??
    evidence.reviews.find((review) => review.verdict === "rejected")?.summary ??
    describeOutcome(evidence);
  return {
    missionObjective: evidence.mission.objective,
    outcome: describeOutcome(evidence),
    signal,
    harnessId: evidence.agent.harness,
    frictionIds: evidence.friction.map((record) => record.id),
    contextSnapshotIds: evidence.snapshots.map((snapshot) => snapshot.id),
    homeCommit: lastSnapshot?.homeCommit ?? null,
    includedRuleIds,
    lesson: reflection.lesson ?? "",
    quote,
  };
}

/** The human-readable Mission outcome an Evolution is attributed to. */
function describeOutcome(evidence: {
  acceptance: MissionAcceptanceRecord | null;
  friction: FrictionRecord[];
}): string {
  if (evidence.acceptance !== null) {
    return `accepted via ${evidence.acceptance.strategy}`;
  }
  return `completed with ${evidence.friction.length} friction event(s)`;
}

/** The revert commit's message: what was withdrawn, and why. */
function revertCommitMessage(
  evolution: EvolutionRecord,
  reason: string,
  revertedAt: string,
): string {
  return [
    `revert(evolution): ${evolution.title}`,
    "",
    `Reverts Evolution commit ${evolution.commitHash} (${evolution.targetPath}).`,
    "",
    `Kuro-Evolution-Id: ${commitTrailerValue(evolution.id)}`,
    `Kuro-Evolution-Revert-Of: ${commitTrailerValue(evolution.commitHash)}`,
    `Kuro-Evolution-Reason: ${commitTrailerValue(reason)}`,
    `Kuro-Evolution-Reverted-At: ${commitTrailerValue(revertedAt)}`,
  ].join("\n");
}

/**
 * The deterministic reflection prompt. Static instructions first, the evidence
 * last, and the response contract stated once — the same shape the Context
 * Compiler uses, so a provider prompt cache stays useful across passes.
 */
function buildReflectionPrompt(input: {
  mission: MissionRecord;
  project: ProjectBinding;
  agent: AgentDefinition;
  friction: FrictionRecord[];
  reviews: MissionReviewRecord[];
  interventions: HumanInterventionRecord[];
  acceptance: MissionAcceptanceRecord | null;
  snapshots: ContextSnapshotRecord[];
  signals: EvolutionSignal[];
  habits: readonly { id: string; title: string; locked: boolean; body: string }[];
  agents: readonly {
    id: string;
    name: string;
    locked: boolean;
    instructions: string;
  }[];
  recentEvolutions: readonly EvolutionRecord[];
}): string {
  const lines: string[] = [];
  lines.push(
    "You are Kuro's post-Mission reflection step (ADR-0005).",
    "Decide, from the evidence below ONLY, whether this Mission taught ONE durable lesson worth keeping in the Home Repo.",
    "Nothing durable means zero edits: that is the normal, expected answer.",
    "",
    "## Mission",
    `- Objective: ${input.mission.objective}`,
    `- Project: ${input.project.name} (${input.project.id})`,
    `- Leader Agent: ${input.agent.id} on Harness ${input.agent.harness}`,
    `- Outcome: ${describeOutcome(input)}`,
    "",
    "## Observed signals",
    `- Signals observed by the Daemon: ${input.signals.join(", ")}`,
  );
  if (input.friction.length === 0) {
    lines.push("- Friction: none");
  } else {
    lines.push("- Friction:");
    for (const record of input.friction) {
      lines.push(`  - [${record.kind}] ${oneLine(record.message)}`);
    }
  }
  for (const review of input.reviews) {
    lines.push(
      `- Review ${review.verdict}: ${oneLine(review.summary)}${review.findings.length > 0 ? ` (findings: ${review.findings.map(oneLine).join("; ")})` : ""}`,
    );
  }
  for (const intervention of input.interventions) {
    lines.push(
      `- Human intervention (${intervention.strategy}): ${oneLine(intervention.message)}`,
    );
  }
  if (input.acceptance !== null) {
    lines.push(
      `- Human acceptance: ${input.acceptance.strategy}${input.acceptance.note ? ` — ${oneLine(input.acceptance.note)}` : ""}`,
    );
  }

  lines.push("", "## Context Snapshot provenance");
  if (input.snapshots.length === 0) {
    lines.push("- No Context Snapshot was recorded for this Mission.");
  } else {
    for (const snapshot of input.snapshots.slice(-4)) {
      lines.push(
        `- ${snapshot.id} (${snapshot.scope}) home=${snapshot.homeCommit ?? "unversioned"} tokens=${snapshot.tokenEstimate} included=[${snapshot.includedRuleIds.join(", ")}] excluded=[${snapshot.excludedRuleIds.join(", ")}]`,
      );
    }
  }

  lines.push(
    "",
    "## Documents you may refine (choose AT MOST one; edit it in place)",
  );
  for (const habit of input.habits) {
    lines.push(
      `- habit:${habit.id} "${habit.title}" locked=${habit.locked}`,
      indent(truncate(habit.body)),
    );
  }
  for (const agent of input.agents) {
    lines.push(
      `- agent:${agent.id} "${agent.name}" locked=${agent.locked}`,
      indent(truncate(agent.instructions)),
    );
  }

  if (input.recentEvolutions.length > 0) {
    lines.push("", "## Recently recorded evolutions (learn from them; never repeat a reverted lesson)");
    for (const evolution of input.recentEvolutions.slice(0, RECENT_EVOLUTION_LIMIT)) {
      lines.push(
        `- ${evolution.title} — status=${evolution.status} target=${evolution.targetKind}:${evolution.targetId}${evolution.rollbackReason ? ` — rolled back: ${oneLine(evolution.rollbackReason)}` : ""}`,
      );
    }
  }

  lines.push(
    "",
    "## Rules (enforced in code; a violation is rejected and NOTHING is written)",
    "- Refine an EXISTING habit or agent document listed above. Never create a document and never rewrite one.",
    "- Exactly one delta: `append` a new rule line, `replace` ONE existing rule line, or `remove` ONE existing rule line.",
    "- `content` is a single line (no line breaks, at most 500 characters). `target` for replace/remove is the exact existing rule text.",
    "- Never edit a `locked=true` document.",
    "- Never propose changes to tool permissions, the Harness/model/sandbox boundary, safety guardrails, locks, or frontmatter metadata.",
    "- Never delete or rewrite an existing line that protects approval, confirmation, permissions, or safety, and never add a rule that skips confirmation or approval.",
    `- Declare \`authorityImpact\` from ${EVOLUTION_AUTHORITY_IMPACTS.join(" | ")}: \`none\` normally, \`reinforce\` when the rule adds oversight, and NEVER \`weaken\` (a weakening proposal is refused in code).`,
    "- If nothing durable emerged, answer exactly {\"lesson\": null}.",
    "",
    "## Answer with ONE JSON object and no other text",
    // The enum is interpolated from the core contract so the prompt can never
    // drift from the Zod schema it must satisfy.
    `{"lesson":"<one durable lesson>","signal":"clean-acceptance|human-intervention|review-rejection|manual-revert|friction","title":"<short title>","rationale":"<why, citing the evidence>","authorityImpact":"${EVOLUTION_AUTHORITY_IMPACTS.join("|")}","target":{"kind":"habit|agent","id":"<id>"},"delta":{"kind":"append|replace|remove","target":null,"content":"<one rule line>"}}`,
  );
  return lines.join("\n");
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_PROMPT_BODY_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_PROMPT_BODY_CHARS)}…`;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
}
