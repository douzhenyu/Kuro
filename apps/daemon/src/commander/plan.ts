import { randomUUID } from "node:crypto";
import {
  type MissionPlanDispatch,
  type PlanSubmitResult,
  type MissionPlanRecord,
  type MissionRecord,
  type ProjectBinding,
  type SquadDefinition,
} from "@kuro/core";
import type { MissionEventBus } from "../eventBus.ts";
import type { HomeRepo } from "../homeRepo.ts";
import type { RuntimeStore } from "../store.ts";
import { commitMissionEvents } from "./events.ts";
import {
  MissionBusyError,
  MissionPlanNotFoundError,
  MissionStateError,
  PlanValidationError,
} from "./errors.ts";

/**
 * How long the Leader's `plan_submit` call waits for a human decision. The
 * bound stays well below a Harness's own MCP tool timeout on purpose: a plan
 * that is not decided in time resolves as `pending`, the Leader turn ends, and
 * a later approval resumes the Leader through the durable plan instead of
 * failing the Mission on a timed-out tool call.
 */
const DEFAULT_PLAN_APPROVAL_TIMEOUT_MS = 30 * 1000;

/** The decision a waiting `plan_submit` call was answered with. */
interface PlanDecisionOutcome {
  kind: "approved" | "rejected" | "edited" | "pending";
  note: string | null;
}

interface PlanWaiter {
  planId: string;
  resolve: (decision: PlanDecisionOutcome) => void;
}

export interface MissionPlanServiceOptions {
  store: RuntimeStore;
  homeRepo: HomeRepo;
  bus: MissionEventBus;
  /** Wall-clock bound on a `plan_submit` waiting for the human decision. */
  approvalTimeoutMs?: number;
  idFactory?: () => string;
}

/** The plan plus whether a live Leader tool call was waiting for the decision. */
export interface PlanTransitionResult {
  mission: MissionRecord;
  plan: MissionPlanRecord;
  /** False when no `plan_submit` was waiting, so nothing will resume by itself. */
  decided: boolean;
}

/**
 * Authoritative dispatch-plan approval (ADR-0007). The Leader proposes; the
 * Daemon validates every named Agent against the bound Squad, persists the plan,
 * moves the Mission to `awaiting_approval`, and only admits the transition to
 * `executing` when the user approves. A reject or edit returns to `planning`, so
 * no work the user refused can ever start.
 *
 * A submitted plan deliberately blocks inside `plan_submit` until the decision
 * arrives (bounded by `approvalTimeoutMs`). That keeps a Leader turn alive
 * across the human step without inventing a second, untrusted polling loop.
 */
export class MissionPlanService {
  private readonly store: RuntimeStore;
  private readonly homeRepo: HomeRepo;
  private readonly bus: MissionEventBus;
  private readonly approvalTimeoutMs: number;
  private readonly idFactory: () => string;
  private readonly waiters = new Map<string, PlanWaiter>();

  constructor(options: MissionPlanServiceOptions) {
    this.store = options.store;
    this.homeRepo = options.homeRepo;
    this.bus = options.bus;
    this.approvalTimeoutMs =
      options.approvalTimeoutMs ?? DEFAULT_PLAN_APPROVAL_TIMEOUT_MS;
    this.idFactory = options.idFactory ?? (() => randomUUID());
  }

  /** Resolves every waiting plan as `pending`; used when the Daemon drains. */
  abortAll(): void {
    for (const [missionId] of this.waiters) {
      this.resolveWaiter(missionId, { kind: "pending", note: null });
    }
  }

  async submit(
    missionId: string,
    input: { summary: string; dispatches: MissionPlanDispatch[] },
  ): Promise<PlanSubmitResult> {
    const mission = this.requireMission(missionId);
    if (mission.state !== "planning" && mission.state !== "executing") {
      throw new MissionStateError(missionId, mission.state, "plan_submit", [
        "planning",
        "executing",
      ]);
    }
    if (this.waiters.has(missionId)) {
      throw new MissionBusyError(missionId, "another plan is awaiting approval");
    }
    const dispatches = await this.validateDispatches(mission, input.dispatches);

    const plan = commitMissionEvents(this.store, this.bus, missionId, (append) => {
      // The validation above awaited the Home Repo, so the state is re-read and
      // re-checked inside the registration transaction.
      const current = this.requireMission(missionId);
      if (current.state !== "planning" && current.state !== "executing") {
        throw new MissionStateError(missionId, current.state, "plan_submit", [
          "planning",
          "executing",
        ]);
      }
      const revision = (this.store.latestMissionPlan(missionId)?.revision ?? 0) + 1;
      const plan = this.store.createMissionPlan({
        id: this.idFactory(),
        missionId,
        revision,
        summary: input.summary,
        dispatches,
      });
      this.store.updateMissionState(missionId, "awaiting_approval");
      append("mission.state_changed", {
        from: current.state,
        to: "awaiting_approval",
      });
      append("mission.plan_submitted", {
        planId: plan.id,
        revision: plan.revision,
        summary: plan.summary,
        dispatches: plan.dispatches.map((dispatch) => ({
          agentId: dispatch.agentId,
          objective: dispatch.objective,
          writeScope: dispatch.writeScope,
          estimatedCostTier: dispatch.estimatedCostTier,
        })),
      });
      return plan;
    });

    const decision = await this.wait(missionId, plan.id);
    return {
      missionId,
      missionState: this.requireMission(missionId).state,
      decision: decision.kind,
      plan: this.store.latestMissionPlan(missionId) ?? plan,
      note: decision.note,
    };
  }

  approve(missionId: string, note?: string): PlanTransitionResult {
    this.requireAwaitingPlan(missionId);
    const plan = this.requirePendingPlan(missionId);
    const updated = commitMissionEvents(this.store, this.bus, missionId, (append) => {
      this.store.decideMissionPlan(missionId, plan.id, {
        state: "approved",
        note: note ?? null,
      });
      const mission = this.store.updateMissionState(missionId, "executing");
      append("mission.state_changed", { from: "awaiting_approval", to: "executing" });
      append("mission.plan_approved", { planId: plan.id, note: note ?? null });
      return mission;
    });
    const decided = this.resolveWaiter(missionId, {
      kind: "approved",
      note: note ?? null,
    });
    return {
      mission: this.store.getMission(missionId) ?? updated,
      plan: this.store.latestMissionPlan(missionId) ?? plan,
      decided,
    };
  }

  reject(missionId: string, reason?: string): PlanTransitionResult {
    this.requireAwaitingPlan(missionId);
    const plan = this.requirePendingPlan(missionId);
    const updated = commitMissionEvents(this.store, this.bus, missionId, (append) => {
      this.store.decideMissionPlan(missionId, plan.id, {
        state: "rejected",
        note: reason ?? null,
      });
      const mission = this.store.updateMissionState(missionId, "planning");
      append("mission.state_changed", { from: "awaiting_approval", to: "planning" });
      append("mission.plan_rejected", {
        planId: plan.id,
        reason: reason ?? null,
      });
      return mission;
    });
    const decided = this.resolveWaiter(missionId, {
      kind: "rejected",
      note: reason ?? null,
    });
    return {
      mission: this.store.getMission(missionId) ?? updated,
      plan: this.store.latestMissionPlan(missionId) ?? plan,
      decided,
    };
  }

  /**
   * Replaces the pending plan with the user's revision and returns the Mission
   * to `planning`, where the Leader may submit the revision for approval again.
   */
  edit(
    missionId: string,
    input: { summary: string; dispatches: MissionPlanDispatch[] },
  ): PlanTransitionResult {
    this.requireAwaitingPlan(missionId);
    const plan = this.requirePendingPlan(missionId);
    const revised = commitMissionEvents(this.store, this.bus, missionId, (append) => {
      const revised = this.store.reviseMissionPlan(missionId, plan.id, {
        summary: input.summary,
        dispatches: input.dispatches,
        note: "edited by the user",
      });
      this.store.updateMissionState(missionId, "planning");
      append("mission.state_changed", { from: "awaiting_approval", to: "planning" });
      append("mission.plan_edited", {
        planId: revised.id,
        revision: revised.revision,
        summary: revised.summary,
      });
      return revised;
    });
    const decided = this.resolveWaiter(missionId, {
      kind: "edited",
      note: "edited by the user",
    });
    return {
      mission: this.requireMission(missionId),
      plan: this.store.latestMissionPlan(missionId) ?? revised,
      decided,
    };
  }

  /** The pending plan for the approval boundary, if the Mission is waiting. */
  pending(missionId: string): MissionPlanRecord | null {
    return this.store.latestMissionPlan(missionId);
  }

  private wait(
    missionId: string,
    planId: string,
  ): Promise<PlanDecisionOutcome> {
    return new Promise<PlanDecisionOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.resolveWaiter(missionId, { kind: "pending", note: null });
      }, this.approvalTimeoutMs);
      timer.unref?.();
      this.waiters.set(missionId, {
        planId,
        resolve: (decision) => {
          clearTimeout(timer);
          resolve(decision);
        },
      });
    });
  }

  private resolveWaiter(
    missionId: string,
    decision: PlanDecisionOutcome,
  ): boolean {
    const waiter = this.waiters.get(missionId);
    if (!waiter) return false;
    this.waiters.delete(missionId);
    waiter.resolve(decision);
    return true;
  }

  private requireMission(missionId: string): MissionRecord {
    const mission = this.store.getMission(missionId);
    if (!mission) throw new Error(`Mission not found: ${missionId}`);
    return mission;
  }

  private requireAwaitingPlan(missionId: string): MissionRecord {
    const mission = this.requireMission(missionId);
    if (mission.state !== "awaiting_approval") {
      throw new MissionStateError(
        missionId,
        mission.state,
        "a plan decision",
        ["awaiting_approval"],
      );
    }
    return mission;
  }

  private requirePendingPlan(missionId: string): MissionPlanRecord {
    const plan = this.store.latestMissionPlan(missionId);
    if (!plan || plan.state !== "pending") {
      throw new MissionPlanNotFoundError(missionId);
    }
    return plan;
  }

  /**
   * Validates every planned Agent against the Mission's bound Squad and the
   * Project binding BEFORE anything is persisted, so an impossible plan never
   * reaches the approval boundary. A terminal Project/Squad change is refused
   * exactly like `worker_dispatch` would refuse it.
   */
  private async validateDispatches(
    mission: MissionRecord,
    dispatches: readonly MissionPlanDispatch[],
  ): Promise<MissionPlanDispatch[]> {
    if (mission.mode !== "squad") {
      throw new PlanValidationError(
        mission.id,
        "only a Squad Mission can propose a multi-Agent dispatch plan",
      );
    }
    const project = await this.homeRepo.requireProject(mission.projectId);
    const squad = await this.resolveMissionSquad(mission, project);
    if (!squad) {
      throw new PlanValidationError(
        mission.id,
        `its bound Squad ${mission.squadId} no longer exists`,
      );
    }
    return dispatches.map((dispatch, index) => {
      if (dispatch.agentId === squad.leader) {
        throw new PlanValidationError(
          mission.id,
          `planned dispatch ${index + 1} names the Leader ${dispatch.agentId}, which cannot execute a Worker Run`,
        );
      }
      if (!squad.members.includes(dispatch.agentId)) {
        throw new PlanValidationError(
          mission.id,
          `planned dispatch ${index + 1} names ${dispatch.agentId}, which is not a subordinate member of Squad ${squad.id}`,
        );
      }
      return {
        agentId: dispatch.agentId,
        objective: dispatch.objective,
        writeScope: [...dispatch.writeScope],
        estimatedCostTier: dispatch.estimatedCostTier,
      };
    });
  }

  private async resolveMissionSquad(
    mission: MissionRecord,
    project: ProjectBinding,
  ): Promise<SquadDefinition | null> {
    const original = await this.homeRepo.findSquad(mission.squadId);
    if (original) return original;
    return project.mode === "squad"
      ? await this.homeRepo.findSquad(project.squad)
      : null;
  }
}
