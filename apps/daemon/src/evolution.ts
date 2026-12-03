import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  EvolutionGuardrailError,
  harnessScopedAgentOptions,
  parseEvolutionReflection,
  type EvolutionDelta,
  type EvolutionRecord,
  type EvolutionReflection,
  type EvolutionSignal,
  type HarnessRunRequest,
} from "@kuro/core";
import type { BriefStoreV2 } from "./brainV2/briefStore.ts";
import { EvolutionEventBus, type MissionEventBus } from "./eventBus.ts";
import { EvolutionStoreV2, EvolutionNotRevertibleError } from "./evolution/store.ts";
import {
  buildReflectionPrompt,
  deltaRuleText,
  gatherEvolutionEvidence,
  reflectionSignal,
  type EvolutionEvidenceV2,
} from "./evolutionInsight.ts";
import type { HarnessAdapterRegistry } from "./harness/registry.ts";
import type { HomeStoreV2 } from "./home/store.ts";
import type { MissionControllerV2 } from "./orchestration/missionController.ts";

export { EvolutionNotFoundError, EvolutionNotRevertibleError } from "./evolution/store.ts";
export type { CreateEvolutionV2Input } from "./evolution/store.ts";

export interface EvolutionServiceOptions {
  db: DatabaseSync; homeStore: HomeStoreV2; briefStore: BriefStoreV2; missions: MissionControllerV2;
  adapters: HarnessAdapterRegistry; missionBus: MissionEventBus; bus: EvolutionEventBus;
  idFactory?: () => string; now?: () => Date;
  reflectionTimeoutMs?: number; enabled?: boolean; dailyLimit?: number;
}

export interface EvolutionReflectionOutcome {
  missionId: string; status: "applied" | "skipped";
  evolution: EvolutionRecord | null; reason: string | null;
}

export interface RevertEvolutionOptions { auto?: boolean; reason: string }

export class EvolutionService {
  readonly store: EvolutionStoreV2;
  private readonly inflight = new Set<Promise<void>>();
  private readonly controllers = new Set<AbortController>();
  private unsubscribe: (() => void) | null = null;
  private started = false;
  private shuttingDown = false;
    private queue: Promise<unknown> = Promise.resolve();
  private readonly options: EvolutionServiceOptions;

  constructor(options: EvolutionServiceOptions) {
    this.options = options;
    this.store = new EvolutionStoreV2(options.db);
  }

  private get enabled() { return this.options.enabled ?? true; }
  private get dailyLimit() { return this.options.dailyLimit ?? 20; }
  private get now() { return this.options.now ?? (() => new Date()); }
  private get idFactory() { return this.options.idFactory ?? (() => randomUUID()); }
  private get timeoutMs() { return this.options.reflectionTimeoutMs ?? 120_000; }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (!this.enabled) return;
    this.unsubscribe = this.options.missionBus.subscribeAll((event) => {
      if (event.type === "mission.completed" || event.type === "mission.failed") this.schedule(event.missionId);
    });
  }

  shutdown(): void {
    this.shuttingDown = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  async settledAll(): Promise<void> {
    await Promise.allSettled([...this.inflight]);
    await this.queue.then(() => undefined, () => undefined);
  }

  schedule(missionId: string): void {
    if (!this.enabled || this.shuttingDown) return;
    const run = this.reflect(missionId).then(() => undefined).catch(() => undefined);
    this.inflight.add(run);
    void run.finally(() => this.inflight.delete(run));
  }

  listEvolutions(missionId?: string): EvolutionRecord[] {
    return this.store.list(missionId);
  }

  async reflect(missionId: string): Promise<EvolutionReflectionOutcome> {
    return this.enqueue(async () => {
      if (this.shuttingDown) return this.skip(missionId, "the Daemon is shutting down");
      await this.detectRegressionsUnlocked();
      return this.reflectMission(missionId);
    });
  }

  async revert(evolutionId: string, options: RevertEvolutionOptions): Promise<EvolutionRecord> {
    return this.enqueue(() => this.revertUnlocked(evolutionId, options));
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

    private async detectRegressionsUnlocked(): Promise<void> {
    for (const evolution of this.store.listApplied()) {
      if (this.shuttingDown) return;
      if (evolution.origin === "onboarding") continue;
      if (this.findRegressionEvidence(evolution) === null) continue;
      try {
        await this.revertUnlocked(evolution.id, {
          auto: true,
          reason: `post-evolution regression: a later Mission failed or was corrected while ${evolution.targetPath} was in force`,
        });
        return;
      } catch {
      }
    }
  }

  private findRegressionEvidence(evolution: EvolutionRecord): string | null {
    const ruleId = evolution.targetPath.split("/").pop()?.replace(/\.md$/u, "") ?? "";
    for (const mission of this.options.missions.listMissions(evolution.projectId)) {
      if (mission.id === evolution.missionId || mission.createdAt <= evolution.appliedAt) continue;
      const brief = this.options.briefStore.getBrief(mission.id);
      const inForce = this.options.briefStore
        .listProvenance(mission.id)
        .some((provenance) => provenance.includedRuleIds.includes(ruleId));
      if (!inForce) continue;
      if (mission.state === "failed") return `Mission ${mission.id} failed while ${evolution.targetPath} was in force`;
      if (brief !== null && brief.rejected.length > 0) {
        return `Mission ${mission.id} recorded a new rejection while ${evolution.targetPath} was in force`;
      }
    }
    return null;
  }

  private async revertUnlocked(evolutionId: string, options: RevertEvolutionOptions): Promise<EvolutionRecord> {
    const evolution = this.store.require(evolutionId);
    if (evolution.status !== "applied") throw new EvolutionNotRevertibleError(evolutionId, evolution.status);
    const revertedAt = this.now().toISOString();
    const revertCommit = await this.options.homeStore.revertCommit(evolution.commitHash);
    const record = this.store.markReverted(evolutionId, {
      status: options.auto === true ? "auto-reverted" : "reverted",
      revertCommit, rollbackReason: options.reason, revertedAt,
    });
    this.options.bus.publish({
      type: record.status === "auto-reverted" ? "evolution.auto-reverted" : "evolution.reverted",
      missionId: record.missionId, evolution: record, reason: options.reason, createdAt: revertedAt,
    });
    return record;
  }

  private skip(missionId: string, reason: string): EvolutionReflectionOutcome {
    this.options.bus.publish({ type: "evolution.skipped", missionId, evolution: null, reason, createdAt: this.now().toISOString() });
    return { missionId, status: "skipped", evolution: null, reason };
  }

  private async reflectMission(missionId: string): Promise<EvolutionReflectionOutcome> {
    const mission = this.options.missions.getMission(missionId);
    if (mission === null) return this.skip(missionId, `Mission ${missionId} does not exist`);
    if (mission.state !== "done" && mission.state !== "failed") {
      return this.skip(missionId, `Mission ${missionId} is ${mission.state}; only a terminal Mission is reflected on`);
    }
    if (mission.failureReason?.startsWith("cancelled:") === true) {
      return this.skip(missionId, "the Mission was cancelled by the human");
    }
    const midnight = new Date(new Date(this.now()).setHours(0, 0, 0, 0)).toISOString();
    if (this.store.countAppliedSince(midnight) >= this.dailyLimit) {
      return this.skip(missionId, `the daily autonomous-evolution budget (${this.dailyLimit}) is spent`);
    }
    const evidence = await gatherEvolutionEvidence(this.options, missionId);
    if (typeof evidence === "string") return this.skip(missionId, evidence);
    const answer = await this.askModel(evidence);
    if (!answer.ok) return this.skip(missionId, answer.reason);
    const { reflection } = answer;
    if (reflection.lesson === null) return this.skip(missionId, "the reflection found no durable lesson worth keeping");
    if (reflection.relativePath === null || reflection.delta === null) {
      return this.skip(missionId, "the reflection named a lesson without an atomic delta");
    }
    if (reflection.authorityImpact === "weaken") return this.skip(missionId, "a weakening authority impact is refused");
    const withdrawn = this.previouslyWithdrawnLesson(reflection.relativePath, reflection.delta);
    if (withdrawn !== null) return this.skip(missionId, `previously_reverted: ${withdrawn.targetPath} already carried this rule`);
    return this.applyReflection(missionId, evidence, reflection);
  }

  private async applyReflection(
    missionId: string,
    evidence: EvolutionEvidenceV2,
    reflection: EvolutionReflection,
  ): Promise<EvolutionReflectionOutcome> {
    const id = this.idFactory();
    const appliedAt = this.now().toISOString();
    const targetPath = reflection.relativePath ?? "";
    const title = (reflection.title ?? reflection.lesson ?? targetPath).slice(0, 160);
    const signal = reflectionSignal(reflection.signal, evidence.signals);
    const delta = reflection.delta;
    if (delta === null) return this.skip(missionId, "the reflection carried no delta");
    let applied;
    try {
      applied = await this.options.homeStore.applyEvolutionWrite({
        relativePath: targetPath, delta, title, evolutionId: id,
        missionId, projectId: evidence.mission.projectId, appliedAt, signal,
      });
    } catch (error) {
      const detail = error instanceof EvolutionGuardrailError
        ? `code guardrails rejected the proposed evolution: ${error.violations.map((violation) => violation.code).join(", ")}`
        : error instanceof Error ? error.message : String(error);
      return this.skip(missionId, detail);
    }
    let record: EvolutionRecord;
    try {
      record = this.store.create({
        id, missionId, projectId: evidence.mission.projectId, targetPath,
        title, signal, delta, commitHash: applied.commitHash, appliedAt,
      });
    } catch (error) {
      await this.options.homeStore.revertCommit(applied.commitHash).catch(() => undefined);
      return this.skip(missionId, `the evolution commit ${applied.commitHash} could not be recorded: ${String(error)}`);
    }
    this.options.bus.publish({ type: "evolution.applied", missionId, evolution: record, reason: null, createdAt: appliedAt });
    return { missionId, status: "applied", evolution: record, reason: null };
  }

  private previouslyWithdrawnLesson(relativePath: string, delta: EvolutionDelta): EvolutionRecord | null {
    const rule = deltaRuleText(delta);
    if (rule.length === 0) return null;
    return this.store.list().find(
      (evolution) =>
        evolution.targetPath === relativePath &&
        evolution.status !== "applied" &&
        deltaRuleText(evolution.delta) === rule,
    ) ?? null;
  }

  private async askModel(
    evidence: EvolutionEvidenceV2,
  ): Promise<{ ok: true; reflection: EvolutionReflection } | { ok: false; reason: string }> {
    const leader = evidence.mission.team[0];
    const homeAgent = evidence.agents.find((agent) => agent.id === leader?.name);
    const harness = homeAgent?.harness ?? leader?.harness ?? "claude";
    const adapter = this.options.adapters.find(harness);
    if (adapter === null) return { ok: false, reason: `Harness ${harness} has no adapter` };
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    const request: HarnessRunRequest = {
      missionId: evidence.mission.id, taskId: null, workerRunId: null, turnId: null,
      projectId: evidence.mission.projectId, projectPath: evidence.mission.projectPath,
      agentId: homeAgent?.id ?? leader?.name ?? "leader",
      agentRole: homeAgent?.role ?? leader?.role ?? "Leader",
      agentInstructions: homeAgent?.instructions ?? "",
      harnessId: harness,
      objective: "Reflect on this Mission and report at most one durable lesson as a single JSON object.",
      contextPrompt: buildReflectionPrompt(evidence),
      permissionMode: "read-only",
      ...(homeAgent !== undefined
        ? harnessScopedAgentOptions(
            { harness: homeAgent.harness, args: homeAgent.args, ...(homeAgent.model !== undefined ? { model: homeAgent.model } : {}) },
            harness,
          )
        : {}),
      continuity: { mode: "fresh", nativeSessionId: null, handoffPacketId: null, turnIndex: 1, reason: null },
    };
    let output = "";
    let failure: string | null = null;
    try {
      for await (const event of adapter.run(request, controller.signal)) {
        if (event.type === "output") output += event.text;
        else if (event.type === "failed") { failure = event.reason; break; }
        else if (event.type === "completed") break;
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
    if (this.shuttingDown) return { ok: false, reason: "the Daemon is shutting down" };
    if (controller.signal.aborted) return { ok: false, reason: "the reflection turn timed out" };
    if (failure !== null) return { ok: false, reason: `the reflection turn failed: ${failure}` };
    const parsed = parseEvolutionReflection(output);
    return parsed.ok ? { ok: true, reflection: parsed.reflection } : { ok: false, reason: parsed.reason };
  }
}

export type { EvolutionSignal };
