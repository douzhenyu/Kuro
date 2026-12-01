import {
  Brain,
  FolderGit2,
  GitBranch,
  History,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  Plus,
  Users,
} from "lucide-react";
import type { Project, Thread } from "@kuro/core";
import { HARNESSES } from "../data/seed";
import { cn } from "../lib/cn";

export type ActivePage =
  | "workbench"
  | "evolutions"
  | "squad-studio"
  | "home-repo";

interface SidebarProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  activePage: ActivePage;
  onSelectPage: (page: ActivePage) => void;
  projects: Project[];
  threads: Thread[];
  activeThreadId: string;
  onSelectThread: (threadId: string) => void;
  onCreateThread: () => void;
  appliedEvolutionsCount: number;
  hasRecentEvolution: boolean;
  habitsCount: number;
}

export function Sidebar({
  collapsed,
  onToggleCollapse,
  activePage,
  onSelectPage,
  projects,
  threads,
  activeThreadId,
  onSelectThread,
  onCreateThread,
  appliedEvolutionsCount,
  hasRecentEvolution,
  habitsCount,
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
        </div>

        <button
          onClick={onCreateThread}
          title="新建 Thread"
          className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#E4E4E0] bg-white text-[#1D1D1F] shadow-2xs transition-all hover:bg-[#F2F2F0]"
        >
          <Plus className="h-4 w-4" />
        </button>
      </aside>
    );
  }

  const primaryProject = projects[0];

  return (
    <aside className="flex h-full w-[252px] shrink-0 flex-col border-r border-[#EAEAE7] bg-[#F8F8F7] select-none">
      {/* Brand Header */}
      <div className="flex h-12 items-center justify-between px-3.5">
        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-[7px] bg-[#1D1D1F] text-white shadow-2xs">
            <span className="text-[11px] font-semibold tracking-tight">K</span>
          </div>
          <span className="text-[14px] font-semibold tracking-[-0.015em] text-[#1D1D1F]">
            Kuro
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-[#E5E5E2] bg-white px-1.5 py-0.5 text-[10px] font-medium text-[#6E6E73]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#10B981]" />
            Auto RSI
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

      {/* Primary Navigation */}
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
      </nav>

      <div className="mx-3 my-3 h-px bg-[#EAEAE7]" />

      {/* Workspace / Threads */}
      <div className="flex-1 overflow-y-auto px-2.5">
        <div className="mb-1.5 flex items-center justify-between px-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#86868B]">
            <FolderGit2 className="h-3 w-3" />
            <span>{primaryProject?.name ?? "Kuro"}</span>
            <span className="inline-flex items-center gap-0.5 rounded bg-[#EFEFEC] px-1 py-0.2 font-mono text-[10px] text-[#6E6E73]">
              <GitBranch className="h-2.5 w-2.5" />
              {primaryProject?.branch ?? "main"}
            </span>
          </div>
          <button
            onClick={onCreateThread}
            title="新建 Thread"
            className="flex h-5 w-5 items-center justify-center rounded text-[#86868B] transition-colors hover:bg-[#E8E8E5] hover:text-[#1D1D1F]"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="space-y-0.5">
          {threads.map((thread) => {
            const harness = HARNESSES[thread.activeHarness];
            const isSelected = activePage === "workbench" && thread.id === activeThreadId;
            return (
              <button
                key={thread.id}
                onClick={() => {
                  onSelectThread(thread.id);
                  onSelectPage("workbench");
                }}
                className={cn(
                  "group relative flex w-full flex-col gap-1 rounded-lg px-2.5 py-2 text-left transition-all",
                  isSelected
                    ? "bg-white text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.05)] ring-1 ring-[#E6E6E3]"
                    : "text-[#515155] hover:bg-[#EFEFED]",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[12.5px] font-medium leading-snug">
                    {thread.title}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px] text-[#86868B]">
                  <span className="inline-flex items-center gap-1.5">
                    <span className={cn("h-1.5 w-1.5 rounded-full", harness.dotClass)} />
                    <span>{harness.shortName}</span>
                    {thread.pins.length > 0 && (
                      <span className="inline-flex items-center gap-0.5 text-[#2563EB]">
                        <Pin className="h-2.5 w-2.5" />
                        <span className="tabular-nums">{thread.pins.length}</span>
                      </span>
                    )}
                  </span>
                  <span className="text-[10.5px] text-[#9A9AA0]">{thread.updatedAt}</span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Footer: Calm Local Runtime Status */}
      <div className="border-t border-[#EAEAE7] p-3">
        <div className="rounded-lg border border-[#E8E8E5] bg-white px-2.5 py-2 shadow-2xs">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-medium text-[#3A3A3D]">静默自治守护</span>
            <span className="inline-flex items-center gap-1 text-[10.5px] text-[#059669]">
              <span className="h-1.5 w-1.5 rounded-full bg-[#10B981]" />4 Harnesses
            </span>
          </div>
          <div className="mt-1.5 flex items-center gap-1 font-mono text-[10px] text-[#86868B]">
            <span className="truncate">~/kuro-home</span>
            <span>·</span>
            <span className="shrink-0 text-[#6E6E73]">自动回滚就绪</span>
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
