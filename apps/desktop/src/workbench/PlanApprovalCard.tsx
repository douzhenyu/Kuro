import { useState } from "react";
import { Check, Coins, ShieldQuestion, X } from "lucide-react";
import type { AgentDefinition, MissionPlanRecord } from "@kuro/core";
import { Card, PrimaryButton, SecondaryButton, SectionLabel } from "./ui";

const COST_LABELS: Record<string, string> = {
  low: "低成本",
  medium: "中成本",
  high: "高成本",
};

/**
 * The Dispatch Plan confirmation gate. No Worker Run may start before the human
 * approves (ADR-0011); rejecting returns the Mission to planning so the Leader
 * must revise instead of silently proceeding.
 */
export function PlanApprovalCard({
  plan,
  agents,
  pending,
  onApprove,
  onReject,
}: {
  plan: MissionPlanRecord;
  agents: readonly AgentDefinition[];
  pending: boolean;
  onApprove: (note?: string) => void;
  onReject: (reason?: string) => void;
}) {
  const [note, setNote] = useState("");
  const [rejecting, setRejecting] = useState(false);
  const decided = plan.state !== "pending";
  const agentName = (agentId: string) =>
    agents.find((agent) => agent.id === agentId)?.name ?? agentId;

  return (
    <Card testId="plan-approval" className="overflow-hidden border-[#F0E2C6]">
      <header className="flex items-center justify-between gap-2 border-b border-[#F6ECD9] bg-[#FDF9F1] px-3.5 py-2">
        <div className="flex items-center gap-2">
          <ShieldQuestion className="h-3.5 w-3.5 text-[#B45309]" />
          <SectionLabel>Dispatch Plan 待确认</SectionLabel>
          <span className="text-[10.5px] text-[#86868B]">
            第 {plan.revision} 版
          </span>
        </div>
        <span className="text-[10.5px] text-[#86868B]">
          {decided
            ? plan.state === "approved"
              ? "已批准"
              : plan.state === "rejected"
                ? "已拒绝"
                : "已被新版本取代"
            : "批准前不会启动任何 Worker Run"}
        </span>
      </header>
      <div className="space-y-2.5 px-3.5 py-3">
        <p className="text-[12.5px] leading-relaxed text-[#1D1D1F]">
          {plan.summary}
        </p>
        <ul className="space-y-1.5">
          {plan.dispatches.map((dispatch, index) => (
            <li
              key={`${dispatch.agentId}-${index}`}
              className="rounded-lg border border-[#F0F0ED] bg-[#FAFAF9] px-2.5 py-2"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[12px] font-medium text-[#1D1D1F]">
                  {agentName(dispatch.agentId)}
                </span>
                <span className="inline-flex items-center gap-1 rounded bg-white px-1.5 py-0.5 text-[10px] text-[#6E6E73]">
                  <Coins className="h-2.5 w-2.5" />
                  {COST_LABELS[dispatch.estimatedCostTier] ??
                    dispatch.estimatedCostTier}
                </span>
                {dispatch.writeScope.map((scope) => (
                  <span
                    key={scope}
                    className="rounded bg-white px-1.5 py-0.5 font-mono text-[10px] text-[#515155]"
                  >
                    {scope}
                  </span>
                ))}
              </div>
              <p className="mt-1 text-[11.5px] leading-relaxed text-[#515155]">
                {dispatch.objective}
              </p>
            </li>
          ))}
        </ul>

        {decided ? (
          plan.decisionNote !== null && (
            <p className="text-[11.5px] text-[#86868B]">
              决定备注：{plan.decisionNote}
            </p>
          )
        ) : rejecting ? (
          <div className="space-y-2">
            <textarea
              value={note}
              onChange={(event) => setNote(event.target.value)}
              rows={2}
              aria-label="拒绝 Dispatch Plan 的原因"
              placeholder="说明拒绝原因及希望调整的范围或成本，Leader 会据此重新规划"
              className="w-full resize-none rounded-lg border border-[#E4E4E0] px-2.5 py-2 text-[12px] text-[#1D1D1F] placeholder-[#9A9AA0] focus:border-[#B8B8B3] focus:outline-none"
            />
            <div className="flex items-center gap-2">
              <SecondaryButton
                testId="plan-reject-confirm"
                disabled={pending}
                onClick={() => onReject(note.trim() || undefined)}
              >
                <X className="h-3.5 w-3.5" />
                确认拒绝
              </SecondaryButton>
              <SecondaryButton onClick={() => setRejecting(false)}>
                取消
              </SecondaryButton>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <PrimaryButton
              testId="plan-approve"
              disabled={pending}
              onClick={() => onApprove(note.trim() || undefined)}
            >
              <Check className="h-3.5 w-3.5" />
              批准并执行
            </PrimaryButton>
            <SecondaryButton
              testId="plan-reject"
              disabled={pending}
              onClick={() => setRejecting(true)}
            >
              <X className="h-3.5 w-3.5" />
              拒绝并要求重规划
            </SecondaryButton>
            <span className="text-[10.5px] text-[#9A9AA0]">
              批准是唯一会启动 Worker Run 的路径
            </span>
          </div>
        )}
      </div>
    </Card>
  );
}
