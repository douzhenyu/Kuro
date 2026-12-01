import { useMemo } from "react";
import { Diff, Hunk, parseDiff, type FileData } from "react-diff-view";

/**
 * The one diff surface of the Workbench, built on the established
 * `react-diff-view` renderer (ADR-0010) instead of a hand-rolled unified-diff
 * parser. Both the Worker drawer (one ChangeSet) and the Acceptance Boundary
 * (integrated delivery) render through it.
 */
export function DiffView({
  patch,
  emptyHint = "这段交付没有文本差异。",
}: {
  patch: string;
  emptyHint?: string;
}) {
  const files = useMemo<FileData[]>(() => parsePatch(patch), [patch]);

  if (files.length === 0) {
    return (
      <div
        data-testid="diff-empty"
        className="rounded-lg border border-dashed border-[#E6E6E3] px-3 py-4 text-center text-[11.5px] text-[#9A9AA0]"
      >
        {emptyHint}
      </div>
    );
  }

  return (
    <div data-testid="diff-view" className="space-y-3">
      {files.map((file) => {
        const path = file.newPath === "/dev/null" ? file.oldPath : file.newPath;
        return (
          <section
            key={`${file.oldPath}->${file.newPath}`}
            data-diff-file={path}
            className="overflow-hidden rounded-lg border border-[#ECECE9] bg-white"
          >
            <header className="flex items-center justify-between gap-2 border-b border-[#F0F0ED] bg-[#FAFAF9] px-3 py-1.5">
              <span className="truncate font-mono text-[11px] text-[#3A3A3D]">
                {path}
              </span>
              <span className="shrink-0 text-[10.5px] text-[#86868B]">
                {file.type === "add"
                  ? "新增"
                  : file.type === "delete"
                    ? "删除"
                    : file.type === "rename"
                      ? "重命名"
                      : "修改"}
              </span>
            </header>
            <div className="overflow-x-auto">
              <Diff viewType="unified" diffType={file.type} hunks={file.hunks}>
                {(hunks) =>
                  hunks.map((hunk) => <Hunk key={hunk.content} hunk={hunk} />)
                }
              </Diff>
            </div>
          </section>
        );
      })}
    </div>
  );
}

/** A malformed or empty patch renders as an honest empty state, never a crash. */
export function parsePatch(patch: string): FileData[] {
  if (patch.trim().length === 0) return [];
  try {
    return parseDiff(patch, { nearbySequences: "zip" });
  } catch {
    return [];
  }
}
