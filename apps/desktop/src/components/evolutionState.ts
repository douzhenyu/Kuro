import type {
  AgentDefinition,
  EvolutionRecord,
  EvolutionSignal,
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

export function evolutionSignalLabel(signal: EvolutionSignal): string {
  switch (signal) {
    case "clean-acceptance":
      return "顺利验收";
    case "human-intervention":
      return "人工介入";
    case "review-rejection":
      return "Review 驳回";
    case "friction":
      return "执行摩擦";
  }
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
    if (cause.code === "document_dirty") {
      return "目标文档有未提交的手工修改；Kuro 不会把回滚卷进你的编辑，请先提交或撤销。";
    }
    return `${cause.code} (${cause.status}): ${cause.message}`;
  }
  return cause instanceof Error ? cause.message : String(cause);
}
