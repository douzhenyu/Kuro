import { useState } from "react";
import { motion } from "framer-motion";
import {
  AlertCircle,
  CheckCircle2,
  FileDiff,
  GitCommitHorizontal,
  History,
  Lock,
  LockOpen,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  TrendingDown,
} from "lucide-react";
import type { ContextBudget, Evolution, Habit } from "@kuro/core";
import { HARNESSES } from "../data/seed";
import { cn } from "../lib/cn";

interface EvolutionTimelineViewProps {
  evolutions: Evolution[];
  habits: Habit[];
  budget: ContextBudget;
  onRevertEvolution: (evolutionId: string) => void;
  onReapplyEvolution: (evolutionId: string) => void;
  onToggleHabitLock: (habitId: string) => void;
  onSimulateAutoRollback: () => void;
}

export function EvolutionTimelineView({
  evolutions,
  habits,
  budget,
  onRevertEvolution,
  onReapplyEvolution,
  onToggleHabitLock,
  onSimulateAutoRollback,
}: EvolutionTimelineViewProps) {
  const [filter, setFilter] = useState<"all" | "applied" | "reverted">("all");
  const filtered = evolutions.filter((e) => {
    if (filter === "applied") return e.status === "applied";
    if (filter === "reverted") return e.status === "reverted" || e.status === "auto-reverted";
    return true;
  });

  const [selectedId, setSelectedId] = useState<string>(evolutions[0]?.id ?? "");
  const selected = filtered.find((e) => e.id === selectedId) ?? filtered[0] ?? null;

  const appliedCount = evolutions.filter((e) => e.status === "applied").length;
  const autoRevertedCount = evolutions.filter((e) => e.status === "auto-reverted").length;
  const savedTokens = evolutions
    .filter((e) => e.status === "applied" && e.gate.tokenDelta < 0)
    .reduce((sum, e) => sum + Math.abs(e.gate.tokenDelta), 0);

  const linkedHabit = selected?.resultingHabit
    ? habits.find((h) => h.id === selected.resultingHabit?.id)
    : undefined;

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col bg-white">
      {/* Header */}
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
            onClick={onSimulateAutoRollback}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E6E6E3] bg-white px-2.5 py-1 text-[11.5px] font-medium text-[#515155] transition-colors hover:bg-[#F5F5F3] hover:text-[#1D1D1F]"
          >
            <ShieldAlert className="h-3.5 w-3.5 text-[#D97706]" />
            <span>模拟退化自动回滚</span>
          </button>
          <span className="hidden items-center gap-1 rounded-md border border-[#E8E8E5] bg-[#FAFAFA] px-2 py-1 font-mono text-[11px] text-[#6E6E73] sm:inline-flex">
            <GitCommitHorizontal className="h-3.5 w-3.5 text-[#059669]" />
            ~/kuro-home (main)
          </span>
        </div>
      </header>

      {/* Telemetry KPI Strip */}
      <div className="grid shrink-0 grid-cols-2 gap-3 border-b border-[#ECECE9] bg-[#FBFBFB] px-6 py-3 lg:grid-cols-4">
        <KpiCard
          icon={<Sparkles className="h-3.5 w-3.5 text-[#1D1D1F]" />}
          label="自主生效进化"
          value={`${appliedCount} 次提交`}
          sub="后台静默 Git Commit"
        />
        <KpiCard
          icon={<ShieldCheck className="h-3.5 w-3.5 text-[#059669]" />}
          label="硬预算水位"
          value={`${budget.totalTokens} / ${budget.capTokens}`}
          sub={savedTokens > 0 ? `已自动淘汰节省 ${savedTokens} tok` : "超出时自动精简旧规则"}
        />
        <KpiCard
          icon={<TrendingDown className="h-3.5 w-3.5 text-[#2563EB]" />}
          label="重复纠正趋势"
          value="-64%"
          sub="近 7 天跨 Harness 统计"
        />
        <KpiCard
          icon={<RotateCcw className="h-3.5 w-3.5 text-[#D97706]" />}
          label="自动回滚护栏"
          value={`已拦截 ${autoRevertedCount} 次`}
          sub="负收益进化自动 git revert"
        />
      </div>

      <div className="flex min-h-0 flex-1">
        {/* Left Timeline Stream */}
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
            {filtered.map((evo) => {
              const isSelected = selected?.id === evo.id;
              return (
                <button
                  key={evo.id}
                  type="button"
                  onClick={() => setSelectedId(evo.id)}
                  className={cn(
                    "w-full rounded-xl border p-3 text-left transition-all",
                    isSelected
                      ? "border-[#D4D4D0] bg-white shadow-[0_2px_6px_rgba(0,0,0,0.04)]"
                      : "border-transparent bg-transparent hover:bg-[#F2F2EF]",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <StatusPill status={evo.status} />
                    <span className="font-mono text-[10.5px] text-[#86868B]">{evo.commitHash}</span>
                  </div>
                  <div
                    className={cn(
                      "mt-1.5 text-[12.5px] font-semibold leading-snug",
                      evo.status === "applied"
                        ? "text-[#1D1D1F]"
                        : "text-[#6E6E73] line-through decoration-[#C7C7CC]",
                    )}
                  >
                    {evo.title}
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[10.5px] text-[#86868B]">
                    <span>{evo.appliedAt}</span>
                    <span
                      className={cn(
                        "font-mono font-medium tabular-nums",
                        evo.gate.tokenDelta < 0
                          ? "text-[#059669]"
                          : evo.gate.tokenDelta === 0
                            ? "text-[#86868B]"
                            : "text-[#515155]",
                      )}
                    >
                      {evo.gate.tokenDelta > 0 ? `+${evo.gate.tokenDelta}` : evo.gate.tokenDelta} tok
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Right Detail Surface */}
        {selected ? (
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-white">
            <div className="border-b border-[#F0F0ED] px-6 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <StatusPill status={selected.status} />
                <span className="rounded-full bg-[#F4F4F2] px-2 py-0.5 text-[10.5px] font-medium text-[#515155]">
                  {selected.signalLabel}
                </span>
                <span className="font-mono text-[11px] text-[#86868B]">
                  commit {selected.commitHash}
                </span>
                <span className="text-[11px] text-[#9A9AA0]">· {selected.appliedAt}</span>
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

            {/* 3-Column Audit Grid */}
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto bg-[#FAFAFA] p-6 xl:grid-cols-3">
              {/* Col 1: Triggering Friction */}
              <div className="flex flex-col rounded-xl border border-[#E8E8E5] bg-white p-4 shadow-2xs">
                <div className="mb-3 flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#1D1D1F]">
                    <AlertCircle className="h-3.5 w-3.5 text-[#D97706]" />
                    1. 触发摩擦现场
                  </span>
                  <span className="text-[11px] text-[#86868B]">{selected.evidence.timestamp}</span>
                </div>

                <div className="rounded-lg border border-[#FDE68A] bg-[#FFFBEB] p-3 text-[12.5px] leading-relaxed text-[#78350F]">
                  {selected.evidence.quote}
                </div>

                <div className="mt-3 space-y-2 text-[12px]">
                  <div className="flex items-center justify-between border-b border-[#F2F2EF] pb-2">
                    <span className="text-[#86868B]">来源线程</span>
                    <span className="max-w-[180px] truncate font-medium text-[#1D1D1F]">
                      {selected.evidence.threadTitle}
                    </span>
                  </div>
                  <div className="flex items-center justify-between border-b border-[#F2F2EF] pb-2">
                    <span className="text-[#86868B]">观测 Harness</span>
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
                        HARNESSES[selected.evidence.harness].bgTintClass,
                        HARNESSES[selected.evidence.harness].textClass,
                      )}
                    >
                      <span
                        className={cn(
                          "h-1.5 w-1.5 rounded-full",
                          HARNESSES[selected.evidence.harness].dotClass,
                        )}
                      />
                      {HARNESSES[selected.evidence.harness].name}
                    </span>
                  </div>
                  <p className="pt-1 text-[11.5px] leading-relaxed text-[#6E6E73]">
                    {selected.evidence.contextNote}
                  </p>
                </div>
              </div>

              {/* Col 2: Atomic Git Diff */}
              <div className="flex flex-col rounded-xl border border-[#E8E8E5] bg-white p-4 shadow-2xs">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#1D1D1F]">
                    <FileDiff className="h-3.5 w-3.5 text-[#2563EB]" />
                    2. Home Repo Git Commit
                  </span>
                  <span className="rounded bg-[#F4F4F2] px-1.5 py-0.5 font-mono text-[10.5px] uppercase text-[#515155]">
                    {selected.action}
                  </span>
                </div>

                <div className="mb-2 truncate rounded-md bg-[#F6F6F4] px-2.5 py-1.5 font-mono text-[11px] text-[#3A3A3D]">
                  {selected.targetPath}
                </div>

                <div className="flex-1 overflow-x-auto rounded-lg border border-[#ECECE9] bg-[#FCFCFB] p-2.5 font-mono text-[11.5px] leading-relaxed">
                  {selected.diffLines.map((line, i) => (
                    <div
                      key={i}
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
              </div>

              {/* Col 3: Budget & Regression Telemetry */}
              <div className="flex flex-col rounded-xl border border-[#E8E8E5] bg-white p-4 shadow-2xs">
                <div className="mb-3 flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#1D1D1F]">
                    <ShieldCheck className="h-3.5 w-3.5 text-[#059669]" />
                    3. 系统不变量与效果追踪
                  </span>
                  <span
                    className={cn(
                      "rounded-full px-2 py-0.5 text-[10.5px] font-semibold",
                      selected.frictionImpact.status === "regressed"
                        ? "bg-[#FEF2F2] text-[#B91C1C]"
                        : "bg-[#ECFDF5] text-[#059669]",
                    )}
                  >
                    {selected.frictionImpact.status === "regressed"
                      ? "REVERTED"
                      : selected.frictionImpact.status === "improved"
                        ? "VERIFIED"
                        : "WATCHING"}
                  </span>
                </div>

                <div className="space-y-2.5 text-[12px]">
                  <GuardRow
                    title="上线后摩擦率监测"
                    value={selected.frictionImpact.summary}
                    ok={selected.frictionImpact.status !== "regressed"}
                  />
                  <GuardRow
                    title="硬预算天花板检查"
                    value={`${selected.gate.budgetAfterTokens} / ${selected.gate.budgetCapTokens} tok（${
                      selected.gate.tokenDelta < 0
                        ? `净节省 ${Math.abs(selected.gate.tokenDelta)} tok`
                        : `+${selected.gate.tokenDelta} tok`
                    }）`}
                    ok
                  />
                  <GuardRow title="冲突与门禁" value={selected.gate.conflictDetail} ok={selected.gate.conflictStatus === "clean"} />
                  <GuardRow title="作用域" value={selected.gate.matchedScope} ok />
                </div>
              </div>
            </div>

            {/* Bottom Control Bar: Revert / Lock (Not approval!) */}
            <div className="flex items-center justify-between border-t border-[#ECECE9] bg-white px-6 py-3.5">
              <div className="text-[12px] text-[#6E6E73]">
                {selected.status === "applied"
                  ? `该进化已自动生效并同步给全部 4 个 Harness（commit ${selected.commitHash}）。不满意随时一键回滚。`
                  : `该提交已处于回滚状态，不会再被注入到任何 Harness。`}
              </div>

              <div className="flex items-center gap-2">
                {selected.status === "applied" && linkedHabit && (
                  <button
                    type="button"
                    onClick={() => onToggleHabitLock(linkedHabit.id)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-[12.5px] font-medium transition-colors",
                      linkedHabit.locked
                        ? "border-[#1D1D1F] bg-[#1D1D1F] text-white"
                        : "border-[#E5E5E2] bg-white text-[#3A3A3D] hover:bg-[#F5F5F3]",
                    )}
                  >
                    {linkedHabit.locked ? (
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
                    onClick={() => onRevertEvolution(selected.id)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-4 py-2 text-[12.5px] font-medium text-[#B91C1C] transition-colors hover:bg-[#FEE2E2]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>一键 Git Revert</span>
                  </motion.button>
                ) : (
                  <motion.button
                    whileTap={{ scale: 0.97 }}
                    type="button"
                    onClick={() => onReapplyEvolution(selected.id)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#1D1D1F] px-4 py-2 text-[12.5px] font-medium text-white transition-colors hover:bg-[#3A3A3D]"
                  >
                    <GitCommitHorizontal className="h-4 w-4" />
                    <span>重新应用该进化</span>
                  </motion.button>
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

function StatusPill({ status }: { status: Evolution["status"] }) {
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

function GuardRow({ title, value, ok }: { title: string; value: string; ok: boolean }) {
  return (
    <div className="rounded-lg border border-[#F0F0ED] bg-[#FAFAFA] p-2.5">
      <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#515155]">
        <CheckCircle2 className={cn("h-3.5 w-3.5", ok ? "text-[#059669]" : "text-[#D97706]")} />
        <span>{title}</span>
      </div>
      <p className="mt-1 text-[12px] leading-snug text-[#1D1D1F]">{value}</p>
    </div>
  );
}
