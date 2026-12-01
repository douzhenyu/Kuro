import { useState } from "react";
import { ArrowUp, GitBranch, Plus, Settings2 } from "lucide-react";
import type {
  AgentDefinition,
  MissionRecord,
  ProjectBinding,
  ProjectFileOverlap,
  SquadDefinition,
} from "@kuro/core";
import { cn } from "../lib/cn";
import {
  ProjectBindingFields,
  type BindingDraft,
} from "./ProjectBindingFields";
import {
  Card,
  MissionStateBadge,
  PrimaryButton,
  SecondaryButton,
  SectionLabel,
} from "./ui";

/**
 * The Project landing surface: its binding, its Missions, and the one composer
 * that starts a new Mission. Re-binding between Solo and Squad happens here and
 * never touches a running Mission.
 */
export function ProjectOverview({
  project,
  missions,
  agents,
  squads,
  overlaps,
  pending,
  onStartMission,
  onSelectMission,
  onRebind,
  onNewProject,
}: {
  project: ProjectBinding;
  missions: readonly MissionRecord[];
  agents: readonly AgentDefinition[];
  squads: readonly SquadDefinition[];
  overlaps: readonly ProjectFileOverlap[];
  pending: boolean;
  onStartMission: (objective: string) => Promise<void>;
  onSelectMission: (missionId: string) => Promise<void>;
  onRebind: (input: {
    mode: "solo" | "squad";
    agentId?: string;
    squadId?: string;
    setupHook?: string | null;
  }) => Promise<void>;
  onNewProject: () => void;
}) {
  const [objective, setObjective] = useState("");
  const [editingBinding, setEditingBinding] = useState(false);
  const [draft, setDraft] = useState<BindingDraft>({
    mode: project.mode,
    agentId: project.leader,
    squadId: project.squad,
    setupHook: project.setupHook ?? "",
  });

  const squad = squads.find((entry) => entry.id === project.squad);
  const leader = agents.find((entry) => entry.id === project.leader);

  const submitObjective = async (): Promise<void> => {
    const trimmed = objective.trim();
    if (trimmed.length === 0) return;
    await onStartMission(trimmed);
    setObjective("");
  };

  return (
    <div className="mx-auto w-full max-w-[760px] space-y-4 px-5 py-6">
      <Card testId="project-overview" className="px-4 py-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-[15px] font-semibold tracking-[-0.01em] text-[#1D1D1F]">
                {project.name}
              </h2>
              <span className="rounded-md border border-[#E6E6E3] bg-white px-1.5 py-0.5 text-[10.5px] font-medium text-[#515155]">
                {project.mode === "squad" ? "Squad" : "Solo"}
              </span>
            </div>
            <p className="mt-1 truncate font-mono text-[11px] text-[#86868B]">
              {project.path}
            </p>
            <p className="mt-1 text-[11.5px] text-[#515155]">
              {project.mode === "squad"
                ? `Squad ${squad?.name ?? project.squad} · Leader ${leader?.name ?? project.leader}`
                : `Solo Agent ${leader?.name ?? project.leader}`}
              {project.setupHook !== undefined
                ? ` · setup hook: ${project.setupHook}`
                : ""}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <SecondaryButton
              testId="toggle-rebind"
              onClick={() => setEditingBinding((value) => !value)}
            >
              <Settings2 className="h-3.5 w-3.5" />
              切换绑定
            </SecondaryButton>
            <SecondaryButton onClick={onNewProject}>
              <Plus className="h-3.5 w-3.5" />
              新 Project
            </SecondaryButton>
          </div>
        </div>

        {editingBinding && (
          <div className="mt-3 space-y-2.5 border-t border-[#F0F0ED] pt-3">
            <ProjectBindingFields
              agents={agents}
              squads={squads}
              draft={draft}
              onChange={setDraft}
            />
            <div className="flex items-center gap-2">
              <PrimaryButton
                testId="save-binding"
                disabled={pending}
                onClick={() => {
                  void onRebind({
                    mode: draft.mode,
                    ...(draft.mode === "squad"
                      ? { squadId: draft.squadId }
                      : { agentId: draft.agentId }),
                    setupHook: draft.setupHook.trim(),
                  }).then(() => setEditingBinding(false));
                }}
              >
                保存绑定
              </PrimaryButton>
              <SecondaryButton onClick={() => setEditingBinding(false)}>
                取消
              </SecondaryButton>
            </div>
          </div>
        )}
      </Card>

      {overlaps.length > 0 && (
        <div
          data-testid="overlap-warning"
          className="rounded-xl border border-[#F6E3C4] bg-[#FDF7EC] px-3.5 py-2.5"
        >
          <p className="text-[11.5px] font-medium text-[#B45309]">
            并发 Mission 文件重叠：这些片段可能互相覆盖
          </p>
          <ul className="mt-1 space-y-0.5">
            {overlaps.map((overlap) => (
              <li
                key={overlap.path}
                className="flex flex-wrap items-center gap-1 font-mono text-[10.5px] text-[#8A5A12]"
              >
                <span>{overlap.path}</span>
                <span>·</span>
                {overlap.missionIds.map((missionId) => (
                  <span key={missionId}>
                    {missions.find((mission) => mission.id === missionId)
                      ?.objective ?? missionId}
                  </span>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}

      <Card className="px-4 py-3.5">
        <SectionLabel>启动新 Mission</SectionLabel>
        <div className="mt-1.5 rounded-xl border border-[#E4E4E0] bg-white focus-within:border-[#B8B8B3]">
          <textarea
            rows={2}
            value={objective}
            onChange={(event) => setObjective(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void submitObjective();
              }
            }}
            aria-label="Mission 目标"
            placeholder="描述这次要实现的目标；Leader 会先提出 Dispatch Plan 等你批准"
            className="w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-[13px] leading-relaxed text-[#1D1D1F] placeholder-[#9A9AA0] focus:outline-none"
          />
          <div className="flex items-center justify-between px-2.5 pb-2">
            <span className="text-[10.5px] text-[#9A9AA0]">
              {project.mode === "squad"
                ? "Squad 模式：Leader 规划、派发并整合 ChangeSet"
                : "Solo 模式：Agent 直接执行，无需 Dispatch Plan 审批"}
            </span>
            <button
              type="button"
              data-testid="start-mission"
              disabled={pending || objective.trim().length === 0}
              onClick={() => void submitObjective()}
              aria-label="启动 Mission"
              className={cn(
                "flex h-8 w-8 items-center justify-center rounded-xl transition-all",
                objective.trim().length > 0 && !pending
                  ? "bg-[#1D1D1F] text-white hover:bg-[#3A3A3D]"
                  : "cursor-not-allowed bg-[#F0F0ED] text-[#AEAEB2]",
              )}
            >
              <ArrowUp className="h-4 w-4" />
            </button>
          </div>
        </div>
      </Card>

      <div>
        <div className="flex items-center justify-between px-1 pb-1.5">
          <SectionLabel>Missions</SectionLabel>
          <span className="text-[10.5px] text-[#9A9AA0]">
            {missions.length} 条
          </span>
        </div>
        {missions.length === 0 ? (
          <Card className="px-4 py-6 text-center text-[12px] text-[#9A9AA0]">
            还没有 Mission。写下目标即可启动第一条。
          </Card>
        ) : (
          <ul className="space-y-1.5">
            {missions.map((mission) => (
              <li key={mission.id}>
                <button
                  type="button"
                  data-mission-id={mission.id}
                  onClick={() => void onSelectMission(mission.id)}
                  className="flex w-full items-center justify-between gap-3 rounded-xl border border-[#ECECE9] bg-white px-3.5 py-2.5 text-left shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors hover:bg-[#FAFAF9]"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-[12.5px] font-medium text-[#1D1D1F]">
                      {mission.objective}
                    </span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[#86868B]">
                      <GitBranch className="h-2.5 w-2.5" />
                      {mission.mode === "squad" ? "Squad" : "Solo"} ·{" "}
                      {mission.leaderAgentId}
                    </span>
                  </span>
                  <MissionStateBadge state={mission.state} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
