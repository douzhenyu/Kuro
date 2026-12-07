import { useMemo, useState } from "react";
import type { ProjectRecord, ThreadRecord } from "@kuro/core";
import { Plus, Search, Settings } from "lucide-react";
import type { RealtimeConnectionStatus } from "../../client/wsClient";
import { cn } from "../../lib/cn";
import { AddProjectForm, ProjectSection } from "./ProjectSection";

/**
 * The left pane: the Project registry and each Project's Threads
 * (`control-plane.md` §8.2).
 *
 * It only renders what it is given and emits intent: state lives in the
 * deterministic store, the Daemon owns the truth. The native directory picker
 * is used when the Electron bridge exists; a browser dev session gets a plain
 * path input instead.
 */
export interface SidebarProps {
  projects: ProjectRecord[];
  threads: Record<string, ThreadRecord>;
  threadOrder: string[];
  selectedThreadId: string | null;
  /** Pending permission count per Thread, for the amber badge. */
  pendingByThread: Record<string, number>;
  connectionStatus: RealtimeConnectionStatus;
  daemonUrl: string | null;
  canPickDirectory: boolean;
  /** Drag-resized width in pixels; the caller owns the default. */
  width?: number;
  onSelectThread(threadId: string): void;
  onCreateThread(projectId: string): void;
  onOpenProjectSettings(projectId: string): void;
  onAddProject(path: string | null): void;
  onDeleteThread(threadId: string): void;
  onOpenSettings(): void;
  onOpenCommandPalette(): void;
}

const STATUS_LABEL: Record<RealtimeConnectionStatus, string> = {
  connecting: "连接中",
  connected: "已连接",
  disconnected: "未连接",
};

const STATUS_DOT: Record<RealtimeConnectionStatus, string> = {
  connecting: "bg-[#D97706]",
  connected: "bg-[#2E9E5B]",
  disconnected: "bg-[#DC2626]",
};

export function Sidebar(props: SidebarProps) {
  const [addingProject, setAddingProject] = useState(false);

  const threadsByProject = useMemo(() => {
    const groups: Record<string, ThreadRecord[]> = {};
    for (const id of props.threadOrder) {
      const thread = props.threads[id];
      if (thread === undefined) continue;
      (groups[thread.projectId] ??= []).push(thread);
    }
    return groups;
  }, [props.threadOrder, props.threads]);

  const startAddProject = () => {
    if (props.canPickDirectory) props.onAddProject(null);
    else setAddingProject(true);
  };

  return (
    <aside
      className="flex h-full shrink-0 flex-col border-r border-[#E7E7EA] bg-[#FAFAFB]"
      style={{ width: props.width ?? 252 }}
    >
      <div className="flex items-center justify-between px-4 pb-2 pt-4">
        <div className="flex items-baseline gap-2">
          <span className="text-[13px] font-semibold tracking-[-0.01em]">Kuro</span>
          <span className="text-[10px] uppercase tracking-[0.08em] text-[#9A9AA0]">
            workbench
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={props.onOpenCommandPalette}
            title="Command palette (Cmd+K)"
            aria-label="Open command palette"
            className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[#9A9AA0] hover:bg-[#EFEFF2] hover:text-[#1D1D1F]"
          >
            <Search size={11} />
            <span className="font-mono text-[9.5px]">⌘K</span>
          </button>
          <button
            type="button"
            onClick={startAddProject}
            title="Add project"
            aria-label="Add project"
            className="flex h-6 w-6 items-center justify-center rounded-md text-[#6F6F76] hover:bg-[#EFEFF2] hover:text-[#1D1D1F]"
          >
            <Plus size={14} strokeWidth={2} />
          </button>
        </div>
      </div>

      {addingProject && (
        <AddProjectForm
          onCancel={() => setAddingProject(false)}
          onSubmit={(path) => {
            props.onAddProject(path);
            setAddingProject(false);
          }}
        />
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {props.projects.length === 0 && (
          <p className="px-2 py-6 text-[11.5px] leading-relaxed text-[#9A9AA0]">
            还没有项目。点击右上角 + 注册一个本地 Git 仓库，然后创建第一个 Thread。
          </p>
        )}
        {props.projects.map((project) => (
          <ProjectSection
            key={project.id}
            project={project}
            threads={threadsByProject[project.id] ?? []}
            selectedThreadId={props.selectedThreadId}
            pendingByThread={props.pendingByThread}
            onSelectThread={props.onSelectThread}
            onCreateThread={props.onCreateThread}
            onOpenProjectSettings={props.onOpenProjectSettings}
            onDeleteThread={props.onDeleteThread}
          />
        ))}
      </div>

      <div className="border-t border-[#E7E7EA] px-3 py-2">
        <button
          type="button"
          onClick={props.onOpenSettings}
          className="flex w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-left hover:bg-[#F2F2F4]"
        >
          <span
            className={cn(
              "h-1.5 w-1.5 rounded-full",
              STATUS_DOT[props.connectionStatus],
            )}
          />
          <span className="text-[11px] text-[#6F6F76]">
            Daemon {STATUS_LABEL[props.connectionStatus]}
          </span>
          <span className="ml-auto flex items-center gap-1 text-[11px] text-[#9A9AA0]">
            <Settings size={12} />
          </span>
        </button>
        {props.daemonUrl !== null && props.daemonUrl.length > 0 && (
          <p className="truncate px-1.5 pt-0.5 font-mono text-[10px] text-[#B0B0B6]">
            {props.daemonUrl}
          </p>
        )}
      </div>
    </aside>
  );
}
