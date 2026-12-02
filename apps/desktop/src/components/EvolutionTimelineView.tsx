import { useEffect, useMemo, useState } from "react";
import { motion } from "framer-motion";
import {
  AlertCircle,
  CheckCircle2,
  FileDiff,
  GitCommitHorizontal,
  History,
  Lock,
  LockOpen,
  MoonStar,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { estimateTokens } from "@kuro/core";
import type {
  AgentDefinition,
  DreamStatus,
  EvolutionInspection,
  EvolutionRecord,
  HabitDocument,
} from "@kuro/core";
import { HARNESSES } from "../data/seed";
import { cn } from "../lib/cn";
import type { KuroApiClient } from "../lib/api";
import {
  describeEvolutionAttribution,
  describeEvolutionError,
  evolutionActionLabel,
  evolutionOriginLabel,
  evolutionSignalLabel,
  evolutionStatusLabel,
  evolutionTargetLock,
  evolutionTokenSummary,
  filterEvolutions,
  formatEvolutionTime,
  shortCommit,
  type EvolutionFilter,
} from "./evolutionState.ts";

interface EvolutionTimelineViewProps {
  api: KuroApiClient;
  evolutions: EvolutionRecord[];
  habits: HabitDocument[];
  agents: AgentDefinition[];
  loading: boolean;
  error: string | null;
  /** The commit the quiet micro-notice asked the Timeline to open. */
  focusedEvolutionId: string | null;
  /** The Evolution whose rollback or lock toggle is currently in flight. */
  pendingEvolutionId: string | null;
  onRefresh: () => void;
  onRevert: (evolution: EvolutionRecord) => void;
  onToggleLock: (evolution: EvolutionRecord) => void;
  /** Slow-cadence idle Dream status; omitted by a focused unit test. */
  dream?: DreamStatus | null;
  dreamRunning?: boolean;
  onRunDream?: () => void;
}

/**
 * The live Evolution Timeline (ADR-0005): every row is a REAL Home Repo commit,
 * linked to the Friction and Context Snapshots that caused it, reversible with
 * one click. There is no approval queue: applied Evolutions are simply listed.
 */
export function EvolutionTimelineView({
  api,
  evolutions,
  habits,
  agents,
  loading,
  error,
  focusedEvolutionId,
  pendingEvolutionId,
  onRefresh,
  onRevert,
  onToggleLock,
  dream = null,
  dreamRunning = false,
  onRunDream,
}: EvolutionTimelineViewProps) {
  const [filter, setFilter] = useState<EvolutionFilter>("all");
  const [selectedId, setSelectedId] = useState<string>(evolutions[0]?.id ?? "");
  const [inspection, setInspection] = useState<EvolutionInspection | null>(null);
  const [inspectionError, setInspectionError] = useState<string | null>(null);
  const [inspectionLoading, setInspectionLoading] = useState(false);

  // The micro-notice's "Inspect" action focuses one commit, and selecting a row
  // moves the detail pane with it.
  useEffect(() => {
    if (focusedEvolutionId !== null) {
      setSelectedId(focusedEvolutionId);
      setFilter("all");
    }
  }, [focusedEvolutionId]);

  const filtered = useMemo(
    () => filterEvolutions(evolutions, filter),
    [evolutions, filter],
  );
  const selected =
    filtered.find((evolution) => evolution.id === selectedId) ??
    filtered[0] ??
    null;

  // The detail pane loads the authoritative commit patch and evidence for the
  // selected Evolution, so a stale list row can never invent a diff.
  useEffect(() => {
    if (selected === null) {
      setInspection(null);
      return;
    }
    let cancelled = false;
    // Selecting another commit must never show the previous patch while loading.
    setInspection(null);
    setInspectionLoading(true);
    setInspectionError(null);
    void api
      .getEvolution(selected.id)
      .then((next) => {
        if (!cancelled) setInspection(next);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setInspection(null);
          setInspectionError(describeEvolutionError(cause));
        }
      })
      .finally(() => {
        if (!cancelled) setInspectionLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, selected?.id]);

  const appliedCount = evolutions.filter(
    (evolution) => evolution.status === "applied",
  ).length;
  const autoRevertedCount = evolutions.filter(
    (evolution) => evolution.status === "auto-reverted",
  ).length;
  const savedTokens = evolutions
    .filter((evolution) => evolution.status === "applied")
    .reduce(
      (sum, evolution) => (evolution.tokenDelta < 0 ? sum + -evolution.tokenDelta : sum),
      0,
    );
  const habitTokens = habits.reduce(
    (sum, habit) => sum + estimateTokens(habit.body),
    0,
  );
  const lock = selected === null ? { found: false, locked: false } : evolutionTargetLock(selected, habits, agents);
  // Guard rendering too: an effect clearing state is asynchronous, so this
  // render must never pair commit B's selection with commit A's inspection.
  const visibleInspection =
    inspection !== null && inspection.evolution.id === selected?.id
      ? inspection
      : null;
  const pending = selected !== null && pendingEvolutionId === selected.id;
  // Attribution is computed from the snapshots the Daemon actually recorded, so
  // a Habit that was budget-filtered and an Agent target are both reported
  // honestly instead of being asserted to be "in" `includedRuleIds`.
  const attribution =
    selected === null
      ? { ok: true, label: "—" }
      : visibleInspection === null
        ? { ok: true, label: "读取归因…" }
        : describeEvolutionAttribution(selected, visibleInspection.snapshots);

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col bg-white">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-[#ECECE9] px-6">
        <div className="flex items-center gap-2.5">
          <History className="h-4 w-4 text-[#1D1D1F]" />
          <h1 className="text-[14px] font-semibold tracking-[-0.01em] text-[#1D1D1F]">
            Evolution Timeline
          </h1>
          <span className="rounded-full bg-[#F4F4F2] px-2 py-0.5 text-[11px] font-medium text-[#6E6E73]">
            乐观自主 RSI · 零审批打扰
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E6E6E3] bg-white px-2.5 py-1 text-[11.5px] font-medium text-[#515155] transition-colors hover:bg-[#F5F5F3] hover:text-[#1D1D1F] disabled:opacity-50"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
            <span>刷新</span>
          </button>
          <span className="hidden items-center gap-1 rounded-md border border-[#E8E8E5] bg-[#FAFAFA] px-2 py-1 font-mono text-[11px] text-[#6E6E73] sm:inline-flex">
            <GitCommitHorizontal className="h-3.5 w-3.5 text-[#059669]" />
            Home Repo Git
          </span>
        </div>
      </header>

      <div className="grid shrink-0 grid-cols-2 gap-3 border-b border-[#ECECE9] bg-[#FBFBFB] px-6 py-3 lg:grid-cols-4">
        <KpiCard
          icon={<Sparkles className="h-3.5 w-3.5 text-[#1D1D1F]" />}
          label="自主生效进化"
          value={`${appliedCount} 次提交`}
          sub="后台静默 Git Commit"
        />
        <KpiCard
          icon={<ShieldCheck className="h-3.5 w-3.5 text-[#059669]" />}
          label="规则体积"
          value={`${habitTokens} tok`}
          sub={
            savedTokens > 0
              ? `已自动精简节省 ${savedTokens} tok`
              : `${habits.length} 条 Habit 正在编译`
          }
        />
        <KpiCard
          icon={<GitCommitHorizontal className="h-3.5 w-3.5 text-[#2563EB]" />}
          label="可追溯提交"
          value={`${evolutions.length} 条`}
          sub="每条都链接 Friction 证据"
        />
        <KpiCard
          icon={<RotateCcw className="h-3.5 w-3.5 text-[#D97706]" />}
          label="自动回滚护栏"
          value={`已拦截 ${autoRevertedCount} 次`}
          sub="负收益进化自动 git revert"
        />
      </div>

      {dream !== null && (
        <div
          data-testid="dream-status-strip"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[#ECECE9] bg-white px-6 py-2.5"
        >
          <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[#515155]">
            <span className="inline-flex items-center gap-1.5 font-semibold text-[#1D1D1F]">
              <MoonStar className="h-3.5 w-3.5 text-[#6366F1]" />
              空闲 Dream 整合
            </span>
            <span
              className={cn(
                "rounded-full px-2 py-0.5 text-[10.5px] font-medium",
                dream.enabled
                  ? dream.idle
                    ? "bg-[#ECFDF5] text-[#065F46]"
                    : "bg-[#FFFBEB] text-[#92400E]"
                  : "bg-[#F4F4F2] text-[#6E6E73]",
              )}
            >
              {!dream.enabled
                ? "已关闭"
                : dreamRunning
                  ? "整合中…"
                  : dream.idle
                    ? "空闲，可整合"
                    : `${dream.activeMissionCount} 个 Mission 进行中，已暂缓`}
            </span>
            <span className="text-[#86868B]">
              节奏：空闲触发 · 合并重复 / 消解冲突 / 归档过时
            </span>
            {dream.lastRun !== null && (
              <span className="text-[#86868B]">
                上次：
                {dream.lastRun.status === "skipped"
                  ? "暂缓"
                  : dream.lastRun.status === "failed"
                    ? "失败"
                    : `提交 ${dream.lastRun.applied.length} 条`}
              </span>
            )}
            {dream.lastError !== null && (
              <span className="max-w-[280px] truncate text-[#B91C1C]" title={dream.lastError}>
                上次失败：{dream.lastError}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onRunDream}
            disabled={dreamRunning || !dream.enabled}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E6E6E3] bg-white px-2.5 py-1 text-[11.5px] font-medium text-[#515155] transition-colors hover:bg-[#F5F5F3] hover:text-[#1D1D1F] disabled:opacity-50"
          >
            {dreamRunning ? (
              <RefreshCw className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Play className="h-3.5 w-3.5" />
            )}
            <span>立即整合</span>
          </button>
        </div>
      )}

      {error !== null && (
        <div className="flex shrink-0 items-center gap-2 border-b border-[#FECACA] bg-[#FEF2F2] px-6 py-2 text-[12px] text-[#B91C1C]">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <div className="flex w-[310px] shrink-0 flex-col border-r border-[#ECECE9] bg-[#FBFBFB]">
          <div className="flex items-center gap-1 border-b border-[#ECECE9] p-2.5">
            {(
              [
                { id: "all", label: `全部 (${evolutions.length})` },
                { id: "applied", label: `生效中 (${appliedCount})` },
                {
                  id: "reverted",
                  label: `已回滚 (${evolutions.length - appliedCount})`,
                },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setFilter(item.id)}
                className={cn(
                  "flex-1 rounded-lg py-1.5 text-[11.5px] font-medium transition-all",
                  filter === item.id
                    ? "bg-white text-[#1D1D1F] shadow-2xs ring-1 ring-[#E5E5E2]"
                    : "text-[#6E6E73] hover:text-[#1D1D1F]",
                )}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="flex-1 space-y-1.5 overflow-y-auto p-2.5">
            {filtered.map((evolution) => {
              const isSelected = selected?.id === evolution.id;
              return (
                <button
                  key={evolution.id}
                  type="button"
                  onClick={() => setSelectedId(evolution.id)}
                  className={cn(
                    "w-full rounded-xl border p-3 text-left transition-all",
                    isSelected
                      ? "border-[#D4D4D0] bg-white shadow-[0_2px_6px_rgba(0,0,0,0.04)]"
                      : "border-transparent bg-transparent hover:bg-[#F2F2EF]",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5">
                      <StatusPill status={evolution.status} />
                      {evolution.origin !== "reflection" && (
                        <span
                          className={cn(
                            "rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                            evolution.origin === "dream"
                              ? "bg-[#EEF2FF] text-[#4338CA]"
                              : "bg-[#F0FDF4] text-[#166534]",
                          )}
                        >
                          {evolutionOriginLabel(evolution.origin)}
                        </span>
                      )}
                    </span>
                    <span className="font-mono text-[10.5px] text-[#86868B]">
                      {shortCommit(evolution.commitHash)}
                    </span>
                  </div>
                  <div
                    className={cn(
                      "mt-1.5 text-[12.5px] font-semibold leading-snug",
                      evolution.status === "applied"
                        ? "text-[#1D1D1F]"
                        : "text-[#6E6E73] line-through decoration-[#C7C7CC]",
                    )}
                  >
                    {evolution.title}
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[10.5px] text-[#86868B]">
                    <span>{formatEvolutionTime(evolution.appliedAt)}</span>
                    <span
                      className={cn(
                        "font-mono font-medium tabular-nums",
                        evolution.tokenDelta < 0
                          ? "text-[#059669]"
                          : "text-[#86868B]",
                      )}
                    >
                      {evolutionTokenSummary(evolution)}
                    </span>
                  </div>
                </button>
              );
            })}
            {filtered.length === 0 && (
              <p className="px-2 py-6 text-center text-[12px] leading-relaxed text-[#86868B]">
                {loading
                  ? "正在读取 Home Repo 进化历史…"
                  : "还没有任何自主进化：Kuro 只在真的学到东西时才提交。"}
              </p>
            )}
          </div>
        </div>

        {selected ? (
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-white">
            <div className="border-b border-[#F0F0ED] px-6 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <StatusPill status={selected.status} />
                <span className="rounded-full bg-[#F4F4F2] px-2 py-0.5 text-[10.5px] font-medium text-[#515155]">
                  {evolutionSignalLabel(selected.signal)}
                </span>
                <span className="rounded-full bg-[#EEF2FF] px-2 py-0.5 text-[10.5px] font-medium text-[#4338CA]">
                  {evolutionOriginLabel(selected.origin)}
                </span>
                <span className="rounded-full bg-[#F0FDF4] px-2 py-0.5 text-[10.5px] font-medium text-[#166534]">
                  {evolutionActionLabel(selected.action)}
                </span>
                <span className="font-mono text-[11px] text-[#86868B]">
                  commit {shortCommit(selected.commitHash)}
                </span>
                <span className="text-[11px] text-[#9A9AA0]">
                  · {formatEvolutionTime(selected.appliedAt)}
                </span>
              </div>
              <h2 className="mt-1.5 text-[17px] font-semibold tracking-[-0.015em] text-[#1D1D1F]">
                {selected.title}
              </h2>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[#515155]">
                {selected.rationale}
              </p>
              {selected.rollbackReason && (
                <div className="mt-3 flex items-center gap-2 rounded-lg border border-[#FDE68A] bg-[#FFFBEB] px-3 py-2 text-[12px] text-[#92400E]">
                  <ShieldAlert className="h-4 w-4 shrink-0 text-[#D97706]" />
                  <span>{selected.rollbackReason}</span>
                </div>
              )}
            </div>

            <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto bg-[#FAFAFA] p-6 xl:grid-cols-3">
              <div className="flex flex-col rounded-xl border border-[#E8E8E5] bg-white p-4 shadow-2xs">
                <div className="mb-3 flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#1D1D1F]">
                    <AlertCircle className="h-3.5 w-3.5 text-[#D97706]" />
                    1. 触发摩擦现场
                  </span>
                  <span className="text-[11px] text-[#86868B]">
                    {formatEvolutionTime(selected.appliedAt)}
                  </span>
                </div>

                <div className="rounded-lg border border-[#FDE68A] bg-[#FFFBEB] p-3 text-[12.5px] leading-relaxed text-[#78350F]">
                  {selected.evidence.quote}
                </div>

                <div className="mt-3 space-y-2 text-[12px]">
                  <EvidenceRow
                    label="Mission 目标"
                    value={selected.evidence.missionObjective}
                  />
                  <EvidenceRow label="结果" value={selected.evidence.outcome} />
                  <div className="flex items-center justify-between border-b border-[#F2F2EF] pb-2">
                    <span className="text-[#86868B]">观测 Harness</span>
                    <HarnessBadge harnessId={selected.evidence.harnessId} />
                  </div>
                  <EvidenceRow
                    label="Friction 证据"
                    value={
                      selected.evidence.frictionIds.length === 0
                        ? "无（基于验收/Review 结果）"
                        : selected.evidence.frictionIds.join(", ")
                    }
                  />
                  {visibleInspection !== null && visibleInspection.friction.length > 0 && (
                    <ul className="space-y-1 rounded-lg border border-[#F0F0ED] bg-[#FAFAFA] p-2.5 text-[11.5px] text-[#515155]">
                      {visibleInspection.friction.map((record) => (
                        <li key={record.id} className="leading-snug">
                          <span className="font-mono text-[10.5px] text-[#86868B]">
                            [{record.kind}]
                          </span>{" "}
                          {record.message}
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="pt-1 text-[11.5px] leading-relaxed text-[#6E6E73]">
                    学到的一课：{selected.evidence.lesson}
                  </p>
                </div>
              </div>

              <div className="flex flex-col rounded-xl border border-[#E8E8E5] bg-white p-4 shadow-2xs">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#1D1D1F]">
                    <FileDiff className="h-3.5 w-3.5 text-[#2563EB]" />
                    2. Home Repo Git Commit
                  </span>
                  <span className="rounded bg-[#F4F4F2] px-1.5 py-0.5 text-[10.5px] uppercase text-[#515155]">
                    {evolutionActionLabel(selected.action)}
                  </span>
                </div>

                <div className="mb-2 truncate rounded-md bg-[#F6F6F4] px-2.5 py-1.5 font-mono text-[11px] text-[#3A3A3D]">
                  {selected.targetPath}
                </div>

                <div className="rounded-lg border border-[#ECECE9] bg-[#FCFCFB] p-2.5 font-mono text-[11.5px] leading-relaxed">
                  {selected.diffLines.map((line, index) => (
                    <div
                      key={`${line.type}-${index}`}
                      className={cn(
                        "rounded px-1.5 py-0.5 whitespace-pre-wrap",
                        line.type === "add" && "bg-[#ECFDF5] text-[#065F46]",
                        line.type === "del" && "bg-[#FEF2F2] text-[#991B1B] line-through",
                        line.type === "ctx" && "text-[#6E6E73]",
                      )}
                    >
                      <span className="mr-2 inline-block w-3 select-none opacity-60">
                        {line.type === "add" ? "+" : line.type === "del" ? "-" : " "}
                      </span>
                      {line.text || " "}
                    </div>
                  ))}
                </div>

                <div className="mt-2 min-h-0 flex-1 overflow-auto rounded-lg border border-[#ECECE9] bg-white p-2.5">
                  <div className="mb-1 font-mono text-[10px] uppercase tracking-wide text-[#9A9AA0]">
                    git show {shortCommit(selected.commitHash)}
                  </div>
                  {inspectionLoading && (
                    <p className="text-[11.5px] text-[#86868B]">读取真实 diff…</p>
                  )}
                  {inspectionError !== null && (
                    <p className="text-[11.5px] text-[#B91C1C]">{inspectionError}</p>
                  )}
                  {visibleInspection !== null && visibleInspection.patch.trim().length > 0 && (
                    <pre className="overflow-x-auto font-mono text-[11px] leading-relaxed whitespace-pre text-[#3A3A3D]">
                      {visibleInspection.patch}
                    </pre>
                  )}
                </div>
              </div>

              <div className="flex flex-col rounded-xl border border-[#E8E8E5] bg-white p-4 shadow-2xs">
                <div className="mb-3 flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#1D1D1F]">
                    <ShieldCheck className="h-3.5 w-3.5 text-[#059669]" />
                    3. 系统不变量与归因
                  </span>
                  <span
                    className={cn(
                      "rounded-full px-2 py-0.5 text-[10.5px] font-semibold",
                      selected.status === "applied"
                        ? "bg-[#ECFDF5] text-[#059669]"
                        : "bg-[#FEF2F2] text-[#B91C1C]",
                    )}
                  >
                    {selected.status === "applied" ? "IN FORCE" : "REVERTED"}
                  </span>
                </div>

                <div className="space-y-2.5 text-[12px]">
                  <GuardRow
                    title="目标文档锁"
                    value={
                      !lock.found
                        ? "文档已不在 Home Repo 中"
                        : lock.locked
                          ? "已锁定为铁律，自主进化永不修改"
                          : "未锁定，Kuro 可继续自主优化"
                    }
                    ok={!lock.locked}
                  />
                  <GuardRow
                    title="上下文体积变化"
                    value={evolutionTokenSummary(selected)}
                    ok
                  />
                  <GuardRow
                    title="Context Snapshot 归因"
                    value={
                      selected.evidence.contextSnapshotIds.length === 0
                        ? "无快照（Mission 未编译上下文）"
                        : `${selected.evidence.contextSnapshotIds
                            .map((id) => id.slice(0, 8))
                            .join(", ")} · home ${selected.evidence.homeCommit?.slice(0, 7) ?? "unversioned"}`
                    }
                    ok
                  />
                  <GuardRow
                    title="目标归因"
                    value={attribution.label}
                    ok={attribution.ok}
                  />
                  <GuardRow
                    title="提交可追溯性"
                    value={`base ${shortCommit(selected.baseCommit)} → commit ${shortCommit(selected.commitHash)}${selected.revertCommit ? ` → revert ${shortCommit(selected.revertCommit)}` : ""}`}
                    ok
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between border-t border-[#ECECE9] bg-white px-6 py-3.5">
              <div className="text-[12px] text-[#6E6E73]">
                {selected.status === "applied"
                  ? `该进化已提交到 Home Repo（commit ${shortCommit(selected.commitHash)}）并自动注入全部 Harness。不满意随时一键回滚。`
                  : "该提交已回滚，不会再被注入到任何 Harness。"}
              </div>

              <div className="flex items-center gap-2">
                {lock.found && (
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => onToggleLock(selected)}
                    title={lock.locked ? "Unlock" : "Lock"}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-[12.5px] font-medium transition-colors disabled:opacity-50",
                      lock.locked
                        ? "border-[#1D1D1F] bg-[#1D1D1F] text-white"
                        : "border-[#E5E5E2] bg-white text-[#3A3A3D] hover:bg-[#F5F5F3]",
                    )}
                  >
                    {lock.locked ? (
                      <>
                        <Lock className="h-3.5 w-3.5" />
                        <span>已锁定为铁律</span>
                      </>
                    ) : (
                      <>
                        <LockOpen className="h-3.5 w-3.5" />
                        <span>锁定为铁律</span>
                      </>
                    )}
                  </button>
                )}

                {selected.status === "applied" ? (
                  <motion.button
                    whileTap={{ scale: 0.97 }}
                    type="button"
                    disabled={pending}
                    onClick={() => onRevert(selected)}
                    title="Undo"
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-4 py-2 text-[12.5px] font-medium text-[#B91C1C] transition-colors hover:bg-[#FEE2E2] disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>{pending ? "正在 git revert…" : "一键 Git Revert"}</span>
                  </motion.button>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded-xl border border-[#E5E5E2] bg-[#FAFAFA] px-4 py-2 text-[12.5px] font-medium text-[#6E6E73]">
                    <GitCommitHorizontal className="h-4 w-4" />
                    <span>{evolutionStatusLabel(selected.status)}</span>
                  </span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center text-[13px] text-[#86868B]">
            暂无匹配的自主进化记录
          </div>
        )}
      </div>
    </main>
  );
}

function KpiCard({
  icon,
  label,
  value,
  sub,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  sub: string;
}) {
  return (
    <div className="rounded-xl border border-[#EAEAE7] bg-white px-3.5 py-2.5 shadow-2xs">
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#6E6E73]">
        {icon}
        <span>{label}</span>
      </div>
      <div className="mt-1 text-[16px] font-semibold tracking-[-0.015em] tabular-nums text-[#1D1D1F]">
        {value}
      </div>
      <div className="mt-0.5 text-[10.5px] text-[#86868B]">{sub}</div>
    </div>
  );
}

function EvidenceRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-[#F2F2EF] pb-2">
      <span className="shrink-0 text-[#86868B]">{label}</span>
      <span className="max-w-[200px] truncate text-right font-medium text-[#1D1D1F]">
        {value}
      </span>
    </div>
  );
}

function HarnessBadge({ harnessId }: { harnessId: string | null }) {
  const info =
    harnessId !== null && harnessId in HARNESSES
      ? HARNESSES[harnessId as keyof typeof HARNESSES]
      : null;
  if (info === null) {
    return <span className="text-[11.5px] text-[#86868B]">{harnessId ?? "未知"}</span>;
  }
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
        info.bgTintClass,
        info.textClass,
      )}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full", info.dotClass)} />
      {info.name}
    </span>
  );
}

function StatusPill({ status }: { status: EvolutionRecord["status"] }) {
  if (status === "applied") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-[#ECFDF5] px-2 py-0.5 text-[10.5px] font-medium text-[#059669]">
        <span className="h-1.5 w-1.5 rounded-full bg-[#10B981]" />
        已自动生效
      </span>
    );
  }
  if (status === "auto-reverted") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-[#FFFBEB] px-2 py-0.5 text-[10.5px] font-medium text-[#B45309]">
        <span className="h-1.5 w-1.5 rounded-full bg-[#F59E0B]" />
        已自动回滚
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-[#F3F4F6] px-2 py-0.5 text-[10.5px] font-medium text-[#6B7280]">
      <span className="h-1.5 w-1.5 rounded-full bg-[#9CA3AF]" />
      已手动撤销
    </span>
  );
}

function GuardRow({
  title,
  value,
  ok,
}: {
  title: string;
  value: string;
  ok: boolean;
}) {
  return (
    <div className="rounded-lg border border-[#F0F0ED] bg-[#FAFAFA] p-2.5">
      <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#515155]">
        <CheckCircle2
          className={cn("h-3.5 w-3.5", ok ? "text-[#059669]" : "text-[#D97706]")}
        />
        <span>{title}</span>
      </div>
      <p className="mt-1 text-[12px] leading-snug text-[#1D1D1F]">{value}</p>
    </div>
  );
}
