import { snapshotCarriesTarget } from "@kuro/core";
import type {
  AgentDefinition,
  EvolutionAction,
  EvolutionOrigin,
  EvolutionRecord,
  EvolutionSignal,
  EvolutionSnapshotAttribution,
  HabitDocument,
} from "@kuro/core";
import { KuroApiError } from "../lib/api";

/**
 * Pure helpers behind the live Evolution Timeline. They keep the view free of
 * derivation logic so the same rules can be unit-tested without rendering.
 */

export const EVOLUTION_FILTERS = ["all", "applied", "reverted"] as const;

export type EvolutionFilter = (typeof EVOLUTION_FILTERS)[number];

export function filterEvolutions(
  evolutions: readonly EvolutionRecord[],
  filter: EvolutionFilter,
): EvolutionRecord[] {
  if (filter === "applied") {
    return evolutions.filter((evolution) => evolution.status === "applied");
  }
  if (filter === "reverted") {
    return evolutions.filter((evolution) => evolution.status !== "applied");
  }
  return [...evolutions];
}

const EVOLUTION_SIGNAL_LABELS: Record<EvolutionSignal, string> = {
  "clean-acceptance": "顺利验收",
  "human-intervention": "人工介入",
  "review-rejection": "Review 驳回",
  "manual-revert": "手动回滚",
  friction: "执行摩擦",
  "idle-dream": "空闲整合",
  "onboarding-import": "本地历史导入",
};

export function evolutionSignalLabel(signal: EvolutionSignal): string {
  return EVOLUTION_SIGNAL_LABELS[signal];
}

const EVOLUTION_ORIGIN_LABELS: Record<EvolutionOrigin, string> = {
  reflection: "任务后反思",
  dream: "空闲 Dream",
  onboarding: "本地历史导入",
};

/** The cadence badge a Timeline row shows (Issue #10). */
export function evolutionOriginLabel(origin: EvolutionOrigin): string {
  return EVOLUTION_ORIGIN_LABELS[origin];
}

const EVOLUTION_ACTION_LABELS: Record<EvolutionAction, string> = {
  update: "增量更新",
  merge: "合并重复",
  "resolve-conflict": "消解冲突",
  archive: "归档过时",
  seed: "初始化 Habit",
};

/** What an Evolution commit actually did to the Home Repo. */
export function evolutionActionLabel(action: EvolutionAction): string {
  return EVOLUTION_ACTION_LABELS[action];
}

/** True for a slow-cadence consolidation record, which reads differently. */
export function isDreamEvolution(
  evolution: Pick<EvolutionRecord, "origin">,
): boolean {
  return evolution.origin === "dream";
}

export function evolutionStatusLabel(status: EvolutionRecord["status"]): string {
  switch (status) {
    case "applied":
      return "已自动生效";
    case "auto-reverted":
      return "已自动回滚";
    case "reverted":
      return "已手动撤销";
  }
}

export function shortCommit(commitHash: string): string {
  return commitHash.slice(0, 7);
}

function formatDateTime(value: Date): string {
  return value.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** A compact, always-parseable timestamp for the timeline rows. */
export function formatEvolutionTime(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return formatDateTime(parsed);
}

/** The live lock state of the document an Evolution refined. */
export function evolutionTargetLock(
  evolution: Pick<EvolutionRecord, "targetKind" | "targetId">,
  habits: readonly HabitDocument[],
  agents: readonly AgentDefinition[],
): { found: boolean; locked: boolean } {
  if (evolution.targetKind === "habit") {
    const habit = habits.find((candidate) => candidate.id === evolution.targetId);
    return habit === undefined
      ? { found: false, locked: false }
      : { found: true, locked: habit.locked };
  }
  const agent = agents.find((candidate) => candidate.id === evolution.targetId);
  return agent === undefined
    ? { found: false, locked: false }
    : { found: true, locked: agent.locked };
}

/**
 * The shared core rule for "did this compiled snapshot actually deliver the
 * evolved target?", re-exported so the Timeline, its tests, and the Daemon all
 * judge attribution with exactly one implementation.
 */
export { snapshotCarriesTarget };

/**
 * The honest attribution line for the detail pane. It never claims a Habit is
 * "in" the snapshot when it was filtered out, and it attributes Agent targets
 * through the snapshot's agent rather than a rule id that cannot contain them.
 */
export function describeEvolutionAttribution(
  evolution: Pick<EvolutionRecord, "targetKind" | "targetId" | "evidence">,
  snapshots: readonly EvolutionSnapshotAttribution[],
): { ok: boolean; label: string } {
  const matching = snapshots.filter((snapshot) =>
    snapshotCarriesTarget(snapshot, evolution),
  );
  if (evolution.targetKind === "habit") {
    if (matching.length > 0) {
      return {
        ok: true,
        label: `已确认 ${evolution.targetId} 被编译进 ${matching.length} 份 Context Snapshot`,
      };
    }
    return {
      ok: false,
      label: `未在任何 Context Snapshot 中找到 ${evolution.targetId}（可能被运行时预算过滤）`,
    };
  }
  if (matching.length > 0) {
    return {
      ok: true,
      label: `${matching.length} 份 Context Snapshot 由 Agent ${evolution.targetId} 编译`,
    };
  }
  return {
    ok: false,
    label: `未找到 Agent ${evolution.targetId} 编译的 Context Snapshot`,
  };
}

/** `+24 tok` / `-95 tok` / `±0 tok`, the Timeline's budget telemetry. */
export function evolutionTokenSummary(evolution: EvolutionRecord): string {
  if (evolution.tokenDelta === 0) return "±0 tok";
  return evolution.tokenDelta > 0
    ? `+${evolution.tokenDelta} tok`
    : `${evolution.tokenDelta} tok`;
}

/** Clear copy for the two ways a rollback can be refused. */
export function describeEvolutionError(cause: unknown): string {
  if (cause instanceof KuroApiError) {
    if (cause.code === "evolution_revert_conflict") {
      return "该提交之后文件已被修改，git revert 无法干净应用；Kuro 已中止回滚，Home Repo 保持原样。";
    }
    if (cause.code === "evolution_not_revertible") {
      return "该进化已经被回滚过了，不会重复创建 revert 提交。";
    }
    if (cause.code === "unauthorized") {
      return "回滚属于人类控制操作：需要先在会话里解锁 Daemon 的控制令牌（control.token），Kuro 没有写入任何内容。";
    }
    if (cause.code === "document_dirty") {
      return "目标文档有未提交的手工修改；Kuro 不会把回滚卷进你的编辑，请先提交或撤销。";
    }
    return `${cause.code} (${cause.status}): ${cause.message}`;
  }
  return cause instanceof Error ? cause.message : String(cause);
}
