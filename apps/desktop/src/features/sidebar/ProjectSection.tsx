import { useState } from "react";
import type { ProjectRecord, ThreadRecord } from "@kuro/core";
import { ChevronRight, FolderGit2, Plus, Settings, Trash2 } from "lucide-react";
import { cn } from "../../lib/cn";
import { isImeComposing } from "../../lib/ime";

const STATE_DOT: Record<ThreadRecord["state"], string> = {
  idle: "bg-[#C9C9CE]",
  running: "bg-[#2E9E5B]",
  waiting: "bg-[#D97706]",
  error: "bg-[#DC2626]",
};

export interface ProjectSectionProps {
  project: ProjectRecord;
  threads: ThreadRecord[];
  selectedThreadId: string | null;
  pendingByThread: Record<string, number>;
  onSelectThread(threadId: string): void;
  onCreateThread(projectId: string): void;
  onOpenProjectSettings(projectId: string): void;
  onDeleteThread(threadId: string): void;
}

/** One Project and its Threads, collapsible so long lists stay scannable. */
export function ProjectSection(props: ProjectSectionProps) {
  const [open, setOpen] = useState(true);
  const { project, threads } = props;

  return (
    <section className="mb-1">
      <div className="group flex items-center gap-1 rounded-md px-1 py-1 hover:bg-[#F2F2F4]">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          title={project.path}
        >
          <ChevronRight
            size={12}
            className={cn(
              "shrink-0 text-[#9A9AA0] transition-transform",
              open && "rotate-90",
            )}
          />
          <FolderGit2 size={12} className="shrink-0 text-[#6F6F76]" />
          <span className="truncate text-[12px] font-medium">{project.name}</span>
        </button>
        <button
          type="button"
          onClick={() => props.onOpenProjectSettings(project.id)}
          title={`${project.name} settings`}
          aria-label={`${project.name} settings`}
          className="flex h-5 w-5 items-center justify-center rounded text-[#9A9AA0] opacity-0 hover:bg-[#E7E7EA] hover:text-[#1D1D1F] group-hover:opacity-100"
        >
          <Settings size={11} />
        </button>
        <button
          type="button"
          onClick={() => props.onCreateThread(project.id)}
          title={`New thread in ${project.name}`}
          aria-label={`New thread in ${project.name}`}
          className="flex h-5 w-5 items-center justify-center rounded text-[#9A9AA0] opacity-0 hover:bg-[#E7E7EA] hover:text-[#1D1D1F] group-hover:opacity-100"
        >
          <Plus size={12} strokeWidth={2} />
        </button>
      </div>

      {open && (
        <ul className="ml-3 mt-0.5 space-y-0.5 border-l border-[#E7E7EA] pl-2">
          {threads.length === 0 && (
            <li className="px-2 py-1 text-[11px] text-[#B0B0B6]">暂无 Thread</li>
          )}
          {threads.map((thread) => {
            const selected = thread.id === props.selectedThreadId;
            const pending = props.pendingByThread[thread.id] ?? 0;
            return (
              <li key={thread.id}>
                <div
                  className={cn(
                    "group flex items-center gap-1.5 rounded-md px-2 py-1",
                    selected
                      ? "bg-[#EDEDF1] text-[#1D1D1F]"
                      : "text-[#3A3A40] hover:bg-[#F2F2F4]",
                  )}
                >
                  <span
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full",
                      STATE_DOT[thread.state],
                    )}
                    title={thread.state}
                  />
                  <button
                    type="button"
                    onClick={() => props.onSelectThread(thread.id)}
                    className="min-w-0 flex-1 truncate text-left text-[12px]"
                    title={thread.title}
                  >
                    {thread.title}
                  </button>
                  {pending > 0 && (
                    <span
                      className="rounded-full bg-[#FFF1DC] px-1.5 py-0.5 text-[9.5px] font-semibold text-[#B45309]"
                      title={`${pending} pending permission request(s)`}
                    >
                      {pending}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => props.onDeleteThread(thread.id)}
                    title="Delete thread"
                    aria-label={`Delete thread ${thread.title}`}
                    className="flex h-5 w-5 items-center justify-center rounded text-[#A0A0A6] opacity-0 hover:bg-[#F3D6D6] hover:text-[#B91C1C] group-hover:opacity-100"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Browser-dev fallback: the shell's native picker does not exist. */
export function AddProjectForm({
  onCancel,
  onSubmit,
}: {
  onCancel(): void;
  onSubmit(path: string): void;
}) {
  const [projectPath, setProjectPath] = useState("");
  const submit = () => {
    const trimmed = projectPath.trim();
    if (trimmed.length === 0) return;
    onSubmit(trimmed);
  };
  return (
    <div className="mx-3 mb-2 rounded-lg border border-[#E1E1E5] bg-white p-2">
      <input
        autoFocus
        value={projectPath}
        onChange={(event) => setProjectPath(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== "Escape") return;
          // An IME candidate window owns Enter/Escape while it is open (B#9).
          if (isImeComposing(event)) return;
          if (event.key === "Enter") {
            event.preventDefault();
            submit();
            return;
          }
          // B#P2-9: Escape here closes the form only. It must never reach the
          // global shortcut that interrupts a running Turn.
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }}
        placeholder="/absolute/path/to/repo"
        aria-label="Project repository path"
        className="w-full rounded-md border border-[#E1E1E5] px-2 py-1 font-mono text-[11px] outline-none focus:border-[#1D1D1F]"
      />
      <div className="mt-2 flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md px-2 py-1 text-[11px] text-[#6F6F76] hover:bg-[#F2F2F4]"
        >
          取消
        </button>
        <button
          type="button"
          onClick={submit}
          className="rounded-md bg-[#1D1D1F] px-2 py-1 text-[11px] text-white hover:bg-black"
        >
          添加
        </button>
      </div>
    </div>
  );
}
