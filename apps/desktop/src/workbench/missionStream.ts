import type {
  AgentDefinition,
  FrictionRecord,
  HarnessDescriptor,
  MissionDetail,
  MissionEvent,
  MissionPlanRecord,
  MissionReviewRecord,
  PermissionRequestRecord,
  WorkerRunRecord,
} from "@kuro/core";
import type { SquadRunView } from "./types";

/** One inline stream entry; the calm main stream never holds raw worker logs. */
export type StreamEntry =
  | {
      kind: "leader";
      key: string;
      turnId: string | null;
      harnessId: string | null;
      text: string;
      tools: { tool: string; label: string; status: string }[];
    }
  | {
      kind: "squad";
      key: string;
      workerRunIds: string[];
    }
  | { kind: "plan"; key: string; plan: MissionPlanRecord }
  | { kind: "permission"; key: string; request: PermissionRequestRecord }
  | { kind: "review"; key: string; review: MissionReviewRecord }
  | { kind: "friction"; key: string; friction: FrictionRecord }
  | {
      kind: "note";
      key: string;
      text: string;
      tone: "info" | "success" | "warning";
    };

const STATE_LABELS: Record<string, string> = {
  created: "已创建",
  planning: "规划中",
  awaiting_approval: "等待审批",
  executing: "执行中",
  verifying: "Reviewer 审核中",
  awaiting_acceptance: "等待验收",
  completed: "已完成",
  failed: "已失败",
  interrupted: "已中断",
};

export function missionStateLabel(state: string): string {
  return STATE_LABELS[state] ?? state;
}

/** Merges the persisted detail events with live SSE events, sequence ordered. */
export function mergeMissionEvents(
  detail: MissionDetail | null,
  live: readonly MissionEvent[],
): MissionEvent[] {
  const byId = new Map<number, MissionEvent>();
  for (const event of detail?.events ?? []) byId.set(event.id, event);
  for (const event of live) byId.set(event.id, event);
  return [...byId.values()].sort((left, right) => left.sequence - right.sequence);
}

function stringField(
  payload: Record<string, unknown>,
  key: string,
): string | null {
  const value = payload[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function truncate(text: string, limit = 160): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > limit
    ? `${singleLine.slice(0, limit)}…`
    : singleLine;
}

/**
 * Derives the Workbench's inline stream. Leader output and tool calls stay in
 * the main stream; parallel Worker Run output is folded into one compact Squad
 * progress card per Mission and only surfaces raw text in the Worker drawer.
 */
export function buildMissionStream(
  detail: MissionDetail | null,
  live: readonly MissionEvent[],
): StreamEntry[] {
  if (detail === null) return [];
  const entries: StreamEntry[] = [];
  let squad: Extract<StreamEntry, { kind: "squad" }> | null = null;

  const findPlan = (planId: string | null): MissionPlanRecord | null => {
    if (planId !== null) {
      const found = detail.plans.find((plan) => plan.id === planId);
      if (found) return found;
    }
    return detail.plans[detail.plans.length - 1] ?? null;
  };
  const findPermission = (requestId: string | null) =>
    requestId === null
      ? null
      : (detail.permissionRequests.find(
          (request) => request.id === requestId,
        ) ?? null);
  const findReview = (reviewId: string | null) =>
    reviewId === null
      ? null
      : (detail.reviews.find((review) => review.id === reviewId) ?? null);
  const findFriction = (frictionId: string | null) =>
    frictionId === null
      ? null
      : (detail.friction.find((entry) => entry.id === frictionId) ?? null);

  const ensureSquad = (workerRunId: string | null): void => {
    if (workerRunId === null) return;
    if (squad === null) {
      squad = {
        kind: "squad",
        key: "squad-progress",
        workerRunIds: [workerRunId],
      };
      entries.push(squad);
      return;
    }
    if (!squad.workerRunIds.includes(workerRunId)) {
      squad.workerRunIds.push(workerRunId);
    }
  };

  const lastLeader = (): Extract<StreamEntry, { kind: "leader" }> | null => {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]!;
      if (entry.kind === "leader") return entry;
      // A plan, permission, review, friction, or note card ends the leader turn;
      // a Squad card does not, because the Leader keeps talking around it.
      if (entry.kind !== "squad") return null;
    }
    return null;
  };

  for (const event of mergeMissionEvents(detail, live)) {
    const payload = event.payload;
    switch (event.type) {
      case "harness.output": {
        const text = stringField(payload, "text");
        if (text === null) break;
        const workerRunId = stringField(payload, "workerRunId");
        if (workerRunId !== null) {
          ensureSquad(workerRunId);
          break;
        }
        const turnId = stringField(payload, "turnId");
        const leader = lastLeader();
        if (leader !== null && leader.turnId === turnId) {
          leader.text += text;
        } else {
          entries.push({
            kind: "leader",
            key: `leader-${event.sequence}`,
            turnId,
            harnessId: stringField(payload, "harnessId"),
            text,
            tools: [],
          });
        }
        break;
      }
      case "harness.tool": {
        const workerRunId = stringField(payload, "workerRunId");
        if (workerRunId !== null) {
          ensureSquad(workerRunId);
          break;
        }
        const leader = lastLeader();
        const tool = stringField(payload, "tool");
        if (leader !== null && tool !== null) {
          leader.tools.push({
            tool,
            label: stringField(payload, "label") ?? tool,
            status: stringField(payload, "status") ?? "running",
          });
        }
        break;
      }
      case "worker_run.started":
      case "worker_run.completed":
      case "worker_run.failed":
      case "worker_run.cancelled":
      case "worker_run.timed_out": {
        ensureSquad(stringField(payload, "workerRunId"));
        break;
      }
      case "task.created":
      case "task.state_changed":
      case "changeset.created": {
        ensureSquad(
          stringField(payload, "workerRunId") ??
            (detail.workerRuns.find(
              (run) => run.taskId === stringField(payload, "taskId"),
            )?.id ??
              null),
        );
        break;
      }
      case "mission.plan_submitted": {
        const plan = findPlan(stringField(payload, "planId"));
        if (plan !== null && !entries.some((entry) => entry.kind === "plan" && entry.plan.id === plan.id)) {
          entries.push({ kind: "plan", key: `plan-${plan.id}`, plan });
        }
        break;
      }
      case "mission.plan_edited": {
        const plan = findPlan(stringField(payload, "planId"));
        if (plan !== null) {
          const existing = entries.find(
            (entry): entry is Extract<StreamEntry, { kind: "plan" }> =>
              entry.kind === "plan",
          );
          if (existing) existing.plan = plan;
        }
        break;
      }
      case "mission.plan_approved": {
        entries.push({
          kind: "note",
          key: `note-${event.sequence}`,
          text: `Dispatch Plan 已批准${
            stringField(payload, "note") ? `：${stringField(payload, "note")}` : "，Worker Run 开始执行"
          }`,
          tone: "success",
        });
        break;
      }
      case "mission.plan_rejected": {
        entries.push({
          kind: "note",
          key: `note-${event.sequence}`,
          text: `Dispatch Plan 已拒绝${
            stringField(payload, "reason") ? `：${stringField(payload, "reason")}` : ""
          }`,
          tone: "warning",
        });
        break;
      }
      case "permission.requested": {
        const request = findPermission(stringField(payload, "requestId"));
        if (request !== null) {
          entries.push({
            kind: "permission",
            key: `permission-${request.id}`,
            request,
          });
        }
        break;
      }
      case "mission.review_recorded": {
        const review = findReview(stringField(payload, "reviewId"));
        if (review !== null) {
          entries.push({
            kind: "review",
            key: `review-${review.id}`,
            review,
          });
        }
        break;
      }
      case "friction.recorded": {
        const friction = findFriction(stringField(payload, "frictionId"));
        if (friction !== null) {
          entries.push({
            kind: "friction",
            key: `friction-${friction.id}`,
            friction,
          });
        }
        break;
      }
      case "mission.integrated": {
        entries.push({
          kind: "note",
          key: `note-${event.sequence}`,
          text: `ChangeSet 已合并到 Integration Branch ${stringField(payload, "branch") ?? ""}`,
          tone: "success",
        });
        break;
      }
      case "mission.accepted": {
        entries.push({
          kind: "note",
          key: `note-${event.sequence}`,
          text: `验收完成：${stringField(payload, "strategy") ?? "accepted"}`,
          tone: "success",
        });
        break;
      }
      case "human.intervention": {
        const message = stringField(payload, "message");
        if (message !== null) {
          entries.push({
            kind: "note",
            key: `note-${event.sequence}`,
            text: `已向 Worker Run 插入指令：${truncate(message)}`,
            tone: "info",
          });
        }
        break;
      }
      case "mission.failed":
      case "mission.interrupted":
      case "mission.completed": {
        entries.push({
          kind: "note",
          key: `note-${event.sequence}`,
          text:
            event.type === "mission.completed"
              ? "Mission 已完成"
              : `Mission ${missionStateLabel(
                  event.type === "mission.failed" ? "failed" : "interrupted",
                )}${stringField(payload, "reason") ? `：${stringField(payload, "reason")}` : ""}`,
          tone: event.type === "mission.completed" ? "success" : "warning",
        });
        break;
      }
      default:
        break;
    }
  }

  // Every Worker Run the authoritative detail knows about stays visible even if
  // its `worker_run.started` event predates the current replay window.
  if (detail.workerRuns.length > 0) {
    for (const run of detail.workerRuns) ensureSquad(run.id);
  }
  return entries;
}

/** The compact Squad roster a progress card and the Worker drawer share. */
export function squadRoster(
  detail: MissionDetail | null,
  agents: readonly AgentDefinition[],
  harnesses: readonly HarnessDescriptor[],
  live: readonly MissionEvent[],
): SquadRunView[] {
  if (detail === null) return [];
  const lastActivity = new Map<string, string>();
  for (const event of mergeMissionEvents(detail, live)) {
    if (event.type !== "harness.output") continue;
    const workerRunId = stringField(event.payload, "workerRunId");
    const text = stringField(event.payload, "text");
    if (workerRunId === null || text === null) continue;
    lastActivity.set(workerRunId, truncate(text));
  }
  return [...detail.workerRuns]
    .sort(
      (left, right) =>
        left.startedAt.localeCompare(right.startedAt) ||
        left.id.localeCompare(right.id),
    )
    .map((workerRun) => ({
      workerRun,
      task:
        detail.tasks.find((task) => task.id === workerRun.taskId) ?? null,
      agentName:
        agents.find((agent) => agent.id === workerRun.agentId)?.name ??
        workerRun.agentId,
      harnessName:
        harnesses.find((harness) => harness.id === workerRun.harnessId)?.name ??
        workerRun.harnessId,
      lastActivity: lastActivity.get(workerRun.id) ?? null,
      changeSet:
        detail.changeSets.find(
          (changeSet) => changeSet.workerRunId === workerRun.id,
        ) ?? null,
    }));
}

/** True for the events that make a re-read of authoritative Mission state worth it. */
export function isSignificantEvent(event: MissionEvent): boolean {
  return ![
    "harness.output",
    "harness.tool",
    "harness.token_usage",
  ].includes(event.type);
}

/** True when a Worker Run is still live enough for pause/cancel controls. */
export function isLiveWorkerRun(workerRun: WorkerRunRecord): boolean {
  return workerRun.state === "running" || workerRun.state === "pending";
}

/** Unresolved Permission Gates, oldest first. */
export function pendingPermissionRequests(
  detail: MissionDetail | null,
): PermissionRequestRecord[] {
  return (detail?.permissionRequests ?? []).filter(
    (request) => request.state === "pending",
  );
}

/** Bounded exponential backoff for a dropped Mission event stream. */
export const STREAM_MAX_RECONNECT_ATTEMPTS = 8;

export function reconnectDelay(attempt: number): number {
  return Math.min(5_000, 250 * 2 ** Math.max(0, Math.min(attempt, 5)));
}
