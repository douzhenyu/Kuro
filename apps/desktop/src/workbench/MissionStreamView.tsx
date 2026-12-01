import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { AlertTriangle, CheckCircle2, ShieldCheck, Terminal } from "lucide-react";
import type { AgentDefinition, MissionDetail } from "@kuro/core";
import { cn } from "../lib/cn";
import type { StreamEntry } from "./missionStream";
import { PermissionPromptCard } from "./PermissionPromptCard";
import { PlanApprovalCard } from "./PlanApprovalCard";
import { SquadProgressCard } from "./SquadProgressCard";
import { Card, SectionLabel } from "./ui";
import type { SquadRunView } from "./types";

interface MissionStreamProps {
  entries: StreamEntry[];
  detail: MissionDetail;
  agents: readonly AgentDefinition[];
  runs: SquadRunView[];
  pending: boolean;
  onOpenWorker: (workerRunId: string) => void;
  onApprovePlan: (note?: string) => void;
  onRejectPlan: (reason?: string) => void;
  onDecidePermission: (
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
  ) => void;
}

/**
 * The calm main conversation stream. It renders the Leader Session output,
 * tool calls, and the gated inline cards; parallel Worker Run output never
 * floods it because it is folded into one Squad progress card.
 */
export function MissionStream({
  entries,
  detail,
  agents,
  runs,
  pending,
  onOpenWorker,
  onApprovePlan,
  onRejectPlan,
  onDecidePermission,
}: MissionStreamProps) {
  return (
    <div data-testid="mission-stream" className="space-y-4">
      {entries.length === 0 && (
        <p className="py-6 text-center text-[12px] text-[#9A9AA0]">
          Leader Session 正在准备第一条输出…
        </p>
      )}
      {entries.map((entry) => {
        switch (entry.kind) {
          case "leader":
            return (
              <article key={entry.key} className="space-y-2" data-stream="leader">
                <div className="flex items-center gap-2 text-[11px]">
                  <span className="font-semibold text-[#1D1D1F]">
                    {leaderLabel(detail, agents)}
                  </span>
                  <span className="text-[#9A9AA0]">Leader Session</span>
                </div>
                <div className="space-y-2 text-[13px] leading-[1.7] text-[#1D1D1F] [&_code]:rounded [&_code]:bg-[#F3F3F0] [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[12px] [&_li]:ml-4 [&_li]:list-disc [&_p]:my-1 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-[#FAFAF9] [&_pre]:p-2.5 [&_pre]:font-mono [&_pre]:text-[11.5px] [&_strong]:font-semibold">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>
                    {entry.text}
                  </ReactMarkdown>
                </div>
                {entry.tools.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {entry.tools.map((tool, index) => (
                      <span
                        key={`${tool.tool}-${index}`}
                        className="inline-flex items-center gap-1 rounded-md border border-[#EAEAE7] bg-[#FBFBFB] px-1.5 py-0.5 font-mono text-[10.5px] text-[#515155]"
                      >
                        <Terminal className="h-2.5 w-2.5 text-[#86868B]" />
                        {tool.tool}
                        <span className="text-[#86868B]">{tool.label}</span>
                      </span>
                    ))}
                  </div>
                )}
              </article>
            );
          case "squad": {
            const cardRuns = runs.filter((run) =>
              entry.workerRunIds.includes(run.workerRun.id),
            );
            // The authoritative roster may trail the first live event by one
            // refresh; never render an empty card in the meantime.
            if (cardRuns.length === 0) return null;
            return (
              <SquadProgressCard
                key={entry.key}
                runs={cardRuns}
                onOpen={onOpenWorker}
              />
            );
          }
          case "plan":
            return (
              <PlanApprovalCard
                key={entry.key}
                plan={entry.plan}
                agents={agents}
                pending={pending}
                onApprove={onApprovePlan}
                onReject={onRejectPlan}
              />
            );
          case "permission":
            return (
              <PermissionPromptCard
                key={entry.key}
                request={entry.request}
                agentName={
                  agents.find((agent) => agent.id === entry.request.agentId)
                    ?.name ?? entry.request.agentId
                }
                pending={pending}
                onDecide={(decision, note) =>
                  onDecidePermission(entry.request.id, decision, note)
                }
              />
            );
          case "review":
            return (
              <Card key={entry.key} className="px-3.5 py-3" testId="review-card">
                <div className="flex items-center gap-2">
                  <ShieldCheck
                    className={cn(
                      "h-3.5 w-3.5",
                      entry.review.verdict === "approved"
                        ? "text-[#047857]"
                        : "text-[#B91C1C]",
                    )}
                  />
                  <SectionLabel>
                    Reviewer {entry.review.verdict === "approved" ? "通过" : "拒绝"}
                  </SectionLabel>
                  <span className="text-[10.5px] text-[#9A9AA0]">
                    {entry.review.integrated ? "整体集成" : "单个 ChangeSet"}
                  </span>
                </div>
                <p className="mt-1 text-[12px] leading-relaxed text-[#1D1D1F]">
                  {entry.review.summary}
                </p>
                {entry.review.findings.length > 0 && (
                  <ul className="mt-1 space-y-0.5">
                    {entry.review.findings.map((finding) => (
                      <li key={finding} className="text-[11.5px] text-[#6E6E73]">
                        · {finding}
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            );
          case "friction":
            return (
              <div
                key={entry.key}
                className="flex items-start gap-2 rounded-lg border border-[#F6E3C4] bg-[#FDF7EC] px-3 py-2"
                data-stream="friction"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#B45309]" />
                <div>
                  <p className="text-[11px] font-medium text-[#B45309]">
                    Friction · {entry.friction.kind}
                  </p>
                  <p className="text-[11.5px] text-[#8A5A12]">
                    {entry.friction.message}
                  </p>
                </div>
              </div>
            );
          case "note":
            return (
              <div
                key={entry.key}
                data-stream="note"
                className={cn(
                  "flex items-center gap-2 rounded-lg border px-3 py-1.5 text-[11.5px]",
                  entry.tone === "success"
                    ? "border-[#CDEBDF] bg-[#F1FAF6] text-[#047857]"
                    : entry.tone === "warning"
                      ? "border-[#F6E3C4] bg-[#FDF7EC] text-[#8A5A12]"
                      : "border-[#ECECE9] bg-[#FAFAF9] text-[#515155]",
                )}
              >
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                {entry.text}
              </div>
            );
        }
      })}
    </div>
  );
}

function leaderLabel(
  detail: MissionDetail,
  agents: readonly AgentDefinition[],
): string {
  return (
    agents.find((entry) => entry.id === detail.mission.leaderAgentId)?.name ??
    detail.mission.leaderAgentId
  );
}
