import { ArrowLeft, Coins, FileCode2, GitBranch } from "lucide-react";
import type {
  AgentDefinition,
  HarnessDescriptor,
  MissionDetail,
  ProjectBinding,
} from "@kuro/core";
import { MissionStateBadge, ModeBadge, SecondaryButton } from "./ui";
import type { InspectorMode } from "./MissionInspectors";

/** The Mission's own header: identity, live branch, and on-demand inspectors. */
export function MissionHeader({
  mission,
  project,
  agents,
  harnesses,
  integrationBranch,
  inspector,
  onSelectInspector,
  onBackToProject,
}: {
  mission: MissionDetail;
  project: ProjectBinding | null;
  agents: readonly AgentDefinition[];
  harnesses: readonly HarnessDescriptor[];
  integrationBranch: string | null;
  inspector: InspectorMode | null;
  onSelectInspector: (mode: InspectorMode | null) => void;
  onBackToProject: () => void;
}) {
  const leader =
    agents.find((agent) => agent.id === mission.mission.leaderAgentId)?.name ??
    mission.mission.leaderAgentId;
  const harness = harnesses.find(
    (entry) =>
      entry.id ===
      agents.find((agent) => agent.id === mission.mission.leaderAgentId)?.harness,
  );

  return (
    <header className="flex flex-wrap items-start justify-between gap-3 border-b border-[#ECECE9] bg-white px-5 py-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onBackToProject}
            aria-label="返回 Project 概览"
            className="rounded p-0.5 text-[#86868B] transition-colors hover:text-[#1D1D1F]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          <h1 className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-[#1D1D1F]">
            {mission.mission.objective}
          </h1>
          <MissionStateBadge state={mission.mission.state} />
          <ModeBadge mode={mission.mission.mode} />
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-[10.5px] text-[#86868B]">
          <span className="truncate">{project?.name ?? mission.mission.projectId}</span>
          <span className="text-[#D6D6D2]">·</span>
          <span className="inline-flex items-center gap-1">
            <GitBranch className="h-2.5 w-2.5" />
            {integrationBranch ?? "尚未生成 Integration Branch"}
          </span>
          <span className="text-[#D6D6D2]">·</span>
          <span>
            Leader {leader}
            {harness !== undefined ? ` · ${harness.name}` : ""}
          </span>
          <span className="text-[#D6D6D2]">·</span>
          <span className="font-mono">Mission {mission.mission.id}</span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <SecondaryButton
          testId="inspect-token-usage"
          onClick={() =>
            onSelectInspector(inspector === "usage" ? null : "usage")
          }
          className="text-[11.5px]"
        >
          <Coins className="h-3.5 w-3.5" />
          Token 用量
        </SecondaryButton>
        <SecondaryButton
          testId="inspect-context-snapshots"
          onClick={() =>
            onSelectInspector(inspector === "snapshots" ? null : "snapshots")
          }
          className="text-[11.5px]"
        >
          <FileCode2 className="h-3.5 w-3.5" />
          Context Snapshot
        </SecondaryButton>
      </div>
    </header>
  );
}
