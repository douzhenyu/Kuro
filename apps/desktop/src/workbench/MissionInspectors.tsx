import { useState } from "react";
import { ChevronRight, Coins, FileCode2, X } from "lucide-react";
import type {
  ContextSnapshotRecord,
  MissionBriefRecord,
  MissionTokenUsage,
} from "@kuro/core";
import { cn } from "../lib/cn";
import { SectionLabel } from "./ui";

export type InspectorMode = "usage" | "snapshots";

/**
 * On-demand inspectors for the two pieces of evidence a human needs before
 * accepting work: what the Mission spent, and exactly which compiled context the
 * Daemon delivered. Both read authoritative Daemon state; nothing is estimated
 * in the UI.
 */
export function MissionInspector({
  mode,
  usage,
  snapshots,
  brief,
  onClose,
}: {
  mode: InspectorMode;
  usage: MissionTokenUsage | null;
  snapshots: readonly ContextSnapshotRecord[];
  brief: MissionBriefRecord | null;
  onClose: () => void;
}) {
  return (
    <aside
      data-testid="mission-inspector"
      className="fixed inset-y-0 right-0 z-40 flex w-[480px] max-w-[92vw] flex-col border-l border-[#ECECE9] bg-white shadow-2xl"
    >
      <header className="flex items-center justify-between border-b border-[#F0F0ED] px-4 py-3">
        <div className="flex items-center gap-2">
          {mode === "usage" ? (
            <Coins className="h-3.5 w-3.5 text-[#047857]" />
          ) : (
            <FileCode2 className="h-3.5 w-3.5 text-[#1D4ED8]" />
          )}
          <SectionLabel>
            {mode === "usage" ? "Token 用量" : "Context Snapshot"}
          </SectionLabel>
        </div>
        <button type="button" onClick={onClose} aria-label="关闭检查器">
          <X className="h-4 w-4 text-[#86868B]" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {mode === "usage" ? (
          <TokenUsagePanel usage={usage} />
        ) : (
          <SnapshotPanel snapshots={snapshots} brief={brief} />
        )}
      </div>
    </aside>
  );
}

function TokenUsagePanel({ usage }: { usage: MissionTokenUsage | null }) {
  if (usage === null) {
    return (
      <p className="text-[12px] text-[#9A9AA0]">
        正在读取 Daemon 记录的逐事件 Token 用量…
      </p>
    );
  }
  return (
    <div className="space-y-3" data-testid="token-usage">
      <div className="grid grid-cols-2 gap-2">
        <Metric label="输入 Tokens" value={usage.total.inputTokens} />
        <Metric label="输出 Tokens" value={usage.total.outputTokens} />
      </div>
      <div className="space-y-1 rounded-lg border border-[#ECECE9] bg-[#FAFAF9] px-3 py-2">
        <Row label="Leader Session" value={usage.leader} />
        <Row
          label="Context Snapshot 估算"
          value={{
            inputTokens: usage.contextTokens,
            outputTokens: 0,
          }}
          onlyInput
        />
      </div>
      <div>
        <SectionLabel>Worker Runs</SectionLabel>
        {usage.workerRuns.length === 0 ? (
          <p className="pt-1 text-[11.5px] text-[#9A9AA0]">
            该 Mission 还没有并行 Worker Run 用量。
          </p>
        ) : (
          <ul className="mt-1 space-y-1">
            {usage.workerRuns.map((run) => (
              <li
                key={run.workerRunId ?? "unscoped"}
                className="flex items-center justify-between rounded-lg border border-[#F0F0ED] px-2.5 py-1.5"
              >
                <span className="truncate font-mono text-[10.5px] text-[#515155]">
                  {run.workerRunId ?? "(unscoped)"}
                </span>
                <span className="shrink-0 text-[11px] tabular-nums text-[#3A3A3D]">
                  {run.inputTokens} in / {run.outputTokens} out
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div>
        <SectionLabel>Context Snapshot 明细</SectionLabel>
        <ul className="mt-1 space-y-1">
          {usage.contexts.length === 0 ? (
            <li className="text-[11.5px] text-[#9A9AA0]">尚无编译记录。</li>
          ) : (
            usage.contexts.map((context) => (
              <li
                key={context.snapshotId}
                className="flex items-center justify-between gap-2 rounded-lg border border-[#F0F0ED] px-2.5 py-1.5 text-[11px]"
              >
                <span className="truncate text-[#515155]">
                  {context.scope === "leader_turn" ? "Leader 回合" : "Worker Run"}
                  {context.turnId !== null ? ` · ${context.turnId}` : ""}
                  {context.workerRunId !== null ? ` · ${context.workerRunId}` : ""}
                </span>
                <span className="shrink-0 tabular-nums text-[#3A3A3D]">
                  {context.tokenEstimate} tok
                </span>
              </li>
            ))
          )}
        </ul>
      </div>
      <p className="text-[10.5px] leading-relaxed text-[#9A9AA0]">
        Token 用量由 Daemon 逐条汇总已持久化的 <code>harness.token_usage</code>{" "}
        事件，UI 不做二次估算。
      </p>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-[#ECECE9] px-3 py-2">
      <p className="text-[10.5px] text-[#86868B]">{label}</p>
      <p className="text-[18px] font-semibold tracking-tight text-[#1D1D1F] tabular-nums">
        {value}
      </p>
    </div>
  );
}

function Row({
  label,
  value,
  onlyInput,
}: {
  label: string;
  value: { inputTokens: number; outputTokens: number };
  onlyInput?: boolean;
}) {
  return (
    <div className="flex items-center justify-between text-[11.5px]">
      <span className="text-[#515155]">{label}</span>
      <span className="tabular-nums text-[#3A3A3D]">
        {value.inputTokens} in
        {onlyInput === true ? " (估算)" : ` / ${value.outputTokens} out`}
      </span>
    </div>
  );
}

function SnapshotPanel({
  snapshots,
  brief,
}: {
  snapshots: readonly ContextSnapshotRecord[];
  brief: MissionBriefRecord | null;
}) {
  if (snapshots.length === 0) {
    return (
      <p className="text-[12px] text-[#9A9AA0]">
        该 Mission 尚未编译任何 Context Snapshot。
      </p>
    );
  }
  return (
    <div className="space-y-2" data-testid="context-snapshots">
      {brief !== null && (
        <div className="rounded-lg border border-[#ECECE9] bg-[#FAFAF9] px-3 py-2">
          <SectionLabel>Mission Brief</SectionLabel>
          <p className="mt-1 text-[11.5px] leading-relaxed text-[#3A3A3D]">
            {brief.goal}
          </p>
        </div>
      )}
      {snapshots.map((snapshot) => (
        <SnapshotRow key={snapshot.id} snapshot={snapshot} />
      ))}
    </div>
  );
}

function SnapshotRow({ snapshot }: { snapshot: ContextSnapshotRecord }) {
  const [open, setOpen] = useState(false);
  return (
    <div
      data-snapshot-id={snapshot.id}
      className="overflow-hidden rounded-lg border border-[#ECECE9]"
    >
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left hover:bg-[#FAFAF9]"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <ChevronRight
            className={cn(
              "h-3 w-3 shrink-0 text-[#86868B] transition-transform",
              open && "rotate-90",
            )}
          />
          <span className="truncate text-[11.5px] text-[#1D1D1F]">
            {snapshot.scope === "leader_turn" ? "Leader 回合" : "Worker Run"}
            {snapshot.turnId !== null ? ` · ${snapshot.turnId}` : ""}
            {snapshot.workerRunId !== null ? ` · ${snapshot.workerRunId}` : ""}
          </span>
        </span>
        <span className="shrink-0 text-[10.5px] tabular-nums text-[#86868B]">
          {snapshot.tokenEstimate} tok
        </span>
      </button>
      {open && (
        <div className="space-y-1.5 border-t border-[#F0F0ED] px-2.5 py-2">
          <p className="text-[10.5px] text-[#6E6E73]">
            Home Repo {snapshot.homeCommit?.slice(0, 8) ?? "unknown"} · 包含{" "}
            {snapshot.includedRuleIds.length} 条规则 · 排除{" "}
            {snapshot.excludedRuleIds.length} 条
          </p>
          <pre className="max-h-64 overflow-y-auto rounded bg-[#FAFAF9] p-2 font-mono text-[10.5px] whitespace-pre-wrap text-[#3A3A3D]">
            {snapshot.prompt}
          </pre>
        </div>
      )}
    </div>
  );
}
