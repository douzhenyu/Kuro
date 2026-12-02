import {
  Brain,
  FolderGit2,
  GitBranch,
  History,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  ScanLine,
  Users,
} from "lucide-react";
import type { MissionRecord, ProjectBinding } from "@kuro/core";
import { cn } from "../lib/cn";
import { MissionStateBadge } from "../workbench/ui";

export type ActivePage =
  | "workbench"
  | "evolutions"
  | "squad-studio"
  | "home-repo"
  | "onboarding";

interface SidebarProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  activePage: ActivePage;
  onSelectPage: (page: ActivePage) => void;
  projects: readonly ProjectBinding[];
  missions: readonly MissionRecord[];
  selectedProjectId: string | null;
  selectedMissionId: string | null;
  onSelectProject: (projectId: string) => void;
  onSelectMission: (missionId: string, projectId: string) => void;
  onNewProject: () => void;
  appliedEvolutionsCount: number;
  hasRecentEvolution: boolean;
  habitsCount: number;
  connected: boolean;
  homeRepoPath: string | null;
}

/** The live Project / Mission navigator. Missions are the only work items. */
export function Sidebar({
  collapsed,
  onToggleCollapse,
  activePage,
  onSelectPage,
  projects,
  missions,
  selectedProjectId,
  selectedMissionId,
  onSelectProject,
  onSelectMission,
  onNewProject,
  appliedEvolutionsCount,
  hasRecentEvolution,
  habitsCount,
  connected,
  homeRepoPath,
}: SidebarProps) {
  if (collapsed) {
    return (
      <aside className="flex h-full w-14 shrink-0 flex-col items-center justify-between border-r border-[#EAEAE7] bg-[#F8F8F7] py-3">
        <div className="flex flex-col items-center gap-3">
          <button
            onClick={onToggleCollapse}
            title="展开侧边栏"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[#6E6E73] transition-colors hover:bg-[#EBEBE8] hover:text-[#1D1D1F]"
          >
            <PanelLeftOpen className="h-4 w-4" />
          </button>
          <div className="h-px w-6 bg-[#E6E6E3]" />
          <IconNavButton
            active={activePage === "workbench"}
            onClick={() => onSelectPage("workbench")}
            title="工作台"
          >
            <MessageSquare className="h-4 w-4" />
          </IconNavButton>
          <IconNavButton
            active={activePage === "evolutions"}
            onClick={() => onSelectPage("evolutions")}
            title="Evolution Timeline"
            pulse={hasRecentEvolution}
          >
            <History className="h-4 w-4" />
          </IconNavButton>
          <IconNavButton
            active={activePage === "squad-studio"}
            onClick={() => onSelectPage("squad-studio")}
            title="Squad Studio"
          >
            <Users className="h-4 w-4" />
          </IconNavButton>
          <IconNavButton
            active={activePage === "home-repo"}
            onClick={() => onSelectPage("home-repo")}
            title="Home Repo"
          >
            <Brain className="h-4 w-4" />
          </IconNavButton>
          <IconNavButton
            active={activePage === "onboarding"}
            onClick={() => onSelectPage("onboarding")}
            title="Onboarding 本地历史扫描"
          >
            <ScanLine className="h-4 w-4" />
          </IconNavButton>
        </div>

        <button
          onClick={onNewProject}
          title="登记 Project"
          className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#E4E4E0] bg-white text-[#1D1D1F] shadow-2xs transition-all hover:bg-[#F2F2F0]"
        >
          <Plus className="h-4 w-4" />
        </button>
      </aside>
    );
  }

  return (
    <aside className="flex h-full w-[252px] shrink-0 flex-col border-r border-[#EAEAE7] bg-[#F8F8F7] select-none">
      <div className="flex h-12 items-center justify-between px-3.5">
        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-[7px] bg-[#1D1D1F] text-white shadow-2xs">
            <span className="text-[11px] font-semibold tracking-tight">K</span>
          </div>
          <span className="text-[14px] font-semibold tracking-[-0.015em] text-[#1D1D1F]">
            Kuro
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-[#E5E5E2] bg-white px-1.5 py-0.5 text-[10px] font-medium text-[#6E6E73]">
            <span
              className={cn(
                "h-1.5 w-1.5 rounded-full",
                connected ? "bg-[#10B981]" : "bg-[#EF4444]",
              )}
            />
            {connected ? "Daemon" : "Offline"}
          </span>
        </div>
        <button
          onClick={onToggleCollapse}
          title="收起侧边栏"
          className="flex h-7 w-7 items-center justify-center rounded-md text-[#86868B] transition-colors hover:bg-[#EBEBE8] hover:text-[#1D1D1F]"
        >
          <PanelLeftClose className="h-3.5 w-3.5" />
        </button>
      </div>

      <nav className="space-y-0.5 px-2.5 pt-1">
        <NavItem
          active={activePage === "workbench"}
          onClick={() => onSelectPage("workbench")}
          icon={<MessageSquare className="h-3.5 w-3.5" />}
          label="工作台"
        />
        <NavItem
          active={activePage === "evolutions"}
          onClick={() => onSelectPage("evolutions")}
          icon={<History className="h-3.5 w-3.5" />}
          label="Evolution Timeline"
          rightSlot={
            <span className="inline-flex items-center gap-1.5 text-[10.5px] font-medium tabular-nums text-[#86868B]">
              {hasRecentEvolution && (
                <span className="h-1.5 w-1.5 rounded-full bg-[#10B981]" title="刚完成静默进化" />
              )}
              <span>{appliedEvolutionsCount} 生效</span>
            </span>
          }
        />
        <NavItem
          active={activePage === "squad-studio"}
          onClick={() => onSelectPage("squad-studio")}
          icon={<Users className="h-3.5 w-3.5" />}
          label="Squad Studio"
          rightSlot={
            <span className="rounded-md bg-[#EFEFEC] px-1.5 py-0.5 text-[10px] font-medium text-[#6E6E73]">
              Agents · Squads
            </span>
          }
        />
        <NavItem
          active={activePage === "home-repo"}
          onClick={() => onSelectPage("home-repo")}
          icon={<Brain className="h-3.5 w-3.5" />}
          label="Home Repo"
          rightSlot={
            <span className="rounded-md bg-[#EFEFEC] px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-[#6E6E73]">
              {habitsCount} Habits
            </span>
          }
        />
        <NavItem
          active={activePage === "onboarding"}
          onClick={() => onSelectPage("onboarding")}
          icon={<ScanLine className="h-3.5 w-3.5" />}
          label="Onboarding"
          rightSlot={
            <span className="rounded-md bg-[#EFEFEC] px-1.5 py-0.5 text-[10px] font-medium text-[#6E6E73]">
              本地历史 · 可选
            </span>
          }
        />
      </nav>

      <div className="mx-3 my-3 h-px bg-[#EAEAE7]" />

      <div className="flex-1 overflow-y-auto px-2.5" data-testid="project-nav">
        <div className="mb-1.5 flex items-center justify-between px-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#86868B]">
            <FolderGit2 className="h-3 w-3" />
            <span>Projects</span>
          </div>
          <button
            onClick={onNewProject}
            title="登记 Project"
            className="flex h-5 w-5 items-center justify-center rounded text-[#86868B] transition-colors hover:bg-[#E8E8E5] hover:text-[#1D1D1F]"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        {projects.length === 0 ? (
          <p className="px-2 py-1.5 text-[11px] leading-relaxed text-[#9A9AA0]">
            还没有 Project。登记一个本地仓库开始。
          </p>
        ) : (
          <div className="space-y-1.5">
            {projects.map((project) => {
              const projectMissions = missions.filter(
                (mission) => mission.projectId === project.id,
              );
              const selected = project.id === selectedProjectId;
              return (
                <div key={project.id}>
                  <button
                    type="button"
                    data-project-id={project.id}
                    onClick={() => onSelectProject(project.id)}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-all",
                      selected
                        ? "bg-white text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.05)] ring-1 ring-[#E6E6E3]"
                        : "text-[#515155] hover:bg-[#EFEFED]",
                    )}
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-[12.5px] font-medium leading-snug">
                        {project.name}
                      </span>
                      <span className="mt-0.5 flex items-center gap-1 truncate text-[10px] text-[#9A9AA0]">
                        <GitBranch className="h-2.5 w-2.5" />
                        {project.mode === "squad" ? "Squad" : "Solo"}
                      </span>
                    </span>
                    <span className="shrink-0 text-[10px] tabular-nums text-[#9A9AA0]">
                      {projectMissions.length}
                    </span>
                  </button>
                  {selected && projectMissions.length > 0 && (
                    <ul className="mt-1 space-y-0.5 pl-2">
                      {projectMissions.map((mission) => (
                        <li key={mission.id}>
                          <button
                            type="button"
                            data-mission-nav-id={mission.id}
                            onClick={() =>
                              onSelectMission(mission.id, mission.projectId)
                            }
                            className={cn(
                              "flex w-full flex-col gap-1 rounded-lg px-2.5 py-1.5 text-left transition-all",
                              mission.id === selectedMissionId
                                ? "bg-white ring-1 ring-[#E6E6E3]"
                                : "hover:bg-[#EFEFED]",
                            )}
                          >
                            <span className="truncate text-[11.5px] text-[#1D1D1F]">
                              {mission.objective}
                            </span>
                            <span className="flex items-center gap-1.5">
                              <MissionStateBadge state={mission.state} />
                              <span className="truncate text-[10px] text-[#9A9AA0]">
                                {mission.mode === "squad" ? "Squad" : "Solo"}
                              </span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="border-t border-[#EAEAE7] p-3">
        <div className="rounded-lg border border-[#E8E8E5] bg-white px-2.5 py-2 shadow-2xs">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-medium text-[#3A3A3D]">本地 Daemon</span>
            <span
              className={cn(
                "inline-flex items-center gap-1 text-[10.5px]",
                connected ? "text-[#059669]" : "text-[#B91C1C]",
              )}
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  connected ? "bg-[#10B981]" : "bg-[#EF4444]",
                )}
              />
              {connected ? "已连接" : "未连接"}
            </span>
          </div>
          <div className="mt-1.5 flex items-center gap-1 font-mono text-[10px] text-[#86868B]">
            <span className="truncate">{homeRepoPath ?? "~/kuro-home"}</span>
          </div>
        </div>
      </div>
    </aside>
  );
}

function NavItem({
  active,
  onClick,
  icon,
  label,
  rightSlot,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  rightSlot?: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[13px] font-medium transition-all",
        active
          ? "bg-white text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.04)] ring-1 ring-[#E6E6E3]"
          : "text-[#5C5C61] hover:bg-[#EFEFED] hover:text-[#1D1D1F]",
      )}
    >
      <span className="flex items-center gap-2">
        <span className={active ? "text-[#1D1D1F]" : "text-[#86868B]"}>{icon}</span>
        <span>{label}</span>
      </span>
      {rightSlot}
    </button>
  );
}

function IconNavButton({
  active,
  onClick,
  title,
  pulse,
  children,
}: {
  active: boolean;
  onClick: () => void;
  title: string;
  pulse?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={cn(
        "relative flex h-9 w-9 items-center justify-center rounded-lg transition-all",
        active
          ? "bg-white text-[#1D1D1F] shadow-2xs ring-1 ring-[#E6E6E3]"
          : "text-[#6E6E73] hover:bg-[#EBEBE8] hover:text-[#1D1D1F]",
      )}
    >
      {children}
      {pulse && (
        <span className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-[#10B981]" />
      )}
    </button>
  );
}
