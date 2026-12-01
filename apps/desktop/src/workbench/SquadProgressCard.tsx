import { GitBranch, TerminalSquare } from "lucide-react";
import type { WorkerRunState } from "@kuro/core";
import { cn } from "../lib/cn";
import type { SquadRunView } from "./types";
import { Card, SectionLabel } from "./ui";

const RUN_TONES: Record<WorkerRunState, string> = {
  pending: "bg-[#AEAEB2]",
  running: "bg-[#10B981] animate-pulse",
  completed: "bg-[#047857]",
  failed: "bg-[#B91C1C]",
  interrupted: "bg-[#B45309]",
  cancelled: "bg-[#6E6E73]",
  timed_out: "bg-[#B45309]",
};

const RUN_LABELS: Record<WorkerRunState, string> = {
  pending: "等待中",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  interrupted: "中断",
  cancelled: "已取消",
  timed_out: "超时",
};

/**
 * The compact inline Squad progress card. It is deliberately the ONLY place
 * parallel Worker Run output appears in the main stream: the user sees one row
 * per attempt and opens the Worker drawer for raw output and the diff.
 */
export function SquadProgressCard({
  runs,
  onOpen,
}: {
  runs: SquadRunView[];
  onOpen: (workerRunId: string) => void;
}) {
  const active = runs.filter(
    (run) => run.workerRun.state === "running" || run.workerRun.state === "pending",
  ).length;
  return (
    <Card testId="squad-progress" className="overflow-hidden">
      <header className="flex items-center justify-between gap-2 border-b border-[#F0F0ED] bg-[#FAFAF9] px-3.5 py-2">
        <div className="flex items-center gap-2">
          <SectionLabel>Squad 进度</SectionLabel>
          <span className="text-[11px] text-[#6E6E73]">
            {runs.length} Worker Run{runs.length === 1 ? "" : "s"}
            {active > 0 ? ` · ${active} 执行中` : ""}
          </span>
        </div>
        <span className="text-[10.5px] text-[#9A9AA0]">
          并行日志仅在抽屉中展开
        </span>
      </header>
      <ul className="divide-y divide-[#F4F4F2]">
        {runs.map((run) => (
          <li key={run.workerRun.id}>
            <button
              type="button"
              data-worker-run-id={run.workerRun.id}
              onClick={() => onOpen(run.workerRun.id)}
              className="flex w-full items-start gap-3 px-3.5 py-2 text-left transition-colors hover:bg-[#FAFAF9]"
            >
              <span
                className={cn(
                  "mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full",
                  RUN_TONES[run.workerRun.state],
                )}
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className="truncate text-[12px] font-medium text-[#1D1D1F]">
                    {run.agentName}
                  </span>
                  <span className="shrink-0 rounded bg-[#F4F4F2] px-1.5 py-0.5 font-mono text-[10px] text-[#6E6E73]">
                    {run.harnessName}
                  </span>
                  <span className="shrink-0 text-[10.5px] text-[#86868B]">
                    {RUN_LABELS[run.workerRun.state]}
                    {run.workerRun.attempt > 1 ? ` · 第 ${run.workerRun.attempt} 次` : ""}
                  </span>
                </span>
                <span className="mt-0.5 block truncate text-[11.5px] text-[#515155]">
                  {run.task?.objective ?? "（Task 已归档）"}
                </span>
                {run.lastActivity !== null && (
                  <span className="mt-0.5 flex items-center gap-1 truncate text-[10.5px] text-[#9A9AA0]">
                    <TerminalSquare className="h-2.5 w-2.5 shrink-0" />
                    <span className="truncate">{run.lastActivity}</span>
                  </span>
                )}
              </span>
              <span className="flex shrink-0 items-center gap-1.5 pt-0.5 text-[10.5px] text-[#86868B]">
                {run.changeSet !== null && (
                  <span className="inline-flex items-center gap-1 rounded border border-[#E6E6E3] px-1.5 py-0.5">
                    <GitBranch className="h-2.5 w-2.5" />
                    {run.changeSet.diffStat.filesChanged} 文件
                  </span>
                )}
                <span className="text-[#1D4ED8]">查看</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}
