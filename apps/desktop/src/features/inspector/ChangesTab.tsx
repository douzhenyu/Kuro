import { useState } from "react";
import type { DeliveryStrategy, ThreadRecord, WorkspaceDiff } from "@kuro/core";
import { ChevronDown, Undo2 } from "lucide-react";
import { cn } from "../../lib/cn";
import { PatchView } from "./PatchView";
import { DELIVERY, STATUS_BADGE } from "./parts";

/** Live working-tree changes with per-file revert and delivery actions. */
export function ChangesTab({
  thread,
  diff,
  busy,
  onRevert,
  onAccept,
}: {
  thread: ThreadRecord;
  diff: WorkspaceDiff | null;
  busy: boolean;
  onRevert(filePath: string): void;
  onAccept(strategy: DeliveryStrategy): void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const files = diff?.files ?? [];

  return (
    <>
      <div className="mb-2 flex items-center gap-2 text-[10.5px] text-[#9A9AA0]">
        <span className="font-mono">{diff?.branch ?? thread.branch ?? "—"}</span>
        {diff?.baseCommit != null && (
          <span className="font-mono">base {diff.baseCommit.slice(0, 7)}</span>
        )}
        <span className="ml-auto">{files.length} file(s)</span>
      </div>

      {files.length === 0 && (
        <p className="rounded-lg border border-dashed border-[#E1E1E5] px-3 py-6 text-center text-[11.5px] text-[#9A9AA0]">
          工作区暂无改动。
        </p>
      )}

      <div className="space-y-1.5">
        {files.map((file) => {
          const badge = STATUS_BADGE[file.status];
          const open = expanded[file.path] === true;
          return (
            <div
              key={`${file.path}-${file.oldPath ?? ""}`}
              className="overflow-hidden rounded-lg border border-[#E7E7EA] bg-white"
            >
              <div className="flex items-center gap-1.5 px-2 py-1.5">
                <button
                  type="button"
                  onClick={() =>
                    setExpanded((current) => ({ ...current, [file.path]: !open }))
                  }
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  title={file.path}
                >
                  <ChevronDown
                    size={11}
                    className={cn(
                      "shrink-0 text-[#9A9AA0] transition-transform",
                      open && "rotate-180",
                    )}
                  />
                  <span
                    className={cn(
                      "shrink-0 rounded px-1 text-[9.5px] font-semibold",
                      badge.className,
                    )}
                  >
                    {badge.letter}
                  </span>
                  <span className="truncate font-mono text-[11px]">{file.path}</span>
                </button>
                <span className="shrink-0 font-mono text-[10px] text-[#2E7D4F]">
                  +{file.additions}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-[#B91C1C]">
                  -{file.deletions}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onRevert(file.path)}
                  title="Revert this file"
                  aria-label={`Revert ${file.path}`}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[#9A9AA0] hover:bg-[#FFF1F1] hover:text-[#B91C1C] disabled:opacity-50"
                >
                  <Undo2 size={11} />
                </button>
              </div>
              {open && <PatchView patch={file.patch} filePath={file.path} />}
            </div>
          );
        })}
      </div>

      {thread.workspaceMode === "worktree" &&
        diff !== null &&
        (diff.hasUncommitted || diff.hasCommits) && (
          <div className="mt-3 rounded-lg border border-[#CBE6D6] bg-[#F6FCF8] p-2">
            <p className="mb-1.5 text-[10.5px] uppercase tracking-[0.06em] text-[#2E7D4F]">
              Worktree delivery
            </p>
            <div className="flex flex-wrap gap-1.5">
              {DELIVERY.map(({ strategy, label, icon: Icon }) => (
                <button
                  key={strategy}
                  type="button"
                  disabled={busy}
                  onClick={() => onAccept(strategy)}
                  className="flex items-center gap-1 rounded-md border border-[#BFDCCB] bg-white px-2 py-1 text-[11px] text-[#2E7D4F] hover:bg-[#EDF8F1] disabled:opacity-50"
                >
                  <Icon size={11} /> {label}
                </button>
              ))}
            </div>
          </div>
        )}
    </>
  );
}
