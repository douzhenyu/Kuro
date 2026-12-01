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
  const inspection = useMemo(() => inspectPatch(patch), [patch]);

  if (!inspection.ok) {
    return (
      <div
        data-testid="diff-parse-error"
        role="alert"
        className="rounded-lg border border-[#F5C6C6] bg-[#FDF2F2] px-3 py-3 text-[11.5px] leading-relaxed text-[#B91C1C]"
      >
        <p className="font-medium">Diff 解析失败，无法完整审阅。</p>
        <p className="mt-0.5 text-[10.5px] text-[#8A2626]">{inspection.error}</p>
      </div>
    );
  }

  const files = inspection.files;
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

export type PatchInspection =
  | { ok: true; files: FileData[] }
  | { ok: false; error: string };

/**
 * Parses a unified diff into renderable files. A patch that is not a standard
 * Git diff (or cannot be parsed) is reported as a failure instead of being
 * silently rendered as "no changes": acceptance must not be offered on a diff
 * the human could not actually review.
 */
export function inspectPatch(patch: string): PatchInspection {
  if (patch.trim().length === 0) return { ok: true, files: [] };
  if (!/^diff --git /m.test(patch)) {
    return {
      ok: false,
      error: "不是标准 unified diff（缺少 diff --git 文件头）。",
    };
  }
  try {
    const files = parseDiff(patch, { nearbySequences: "zip" });
    if (files.length === 0) {
      return { ok: false, error: "diff 中没有可渲染的文件。" };
    }
    if (files.some((file) => file.oldPath === "" && file.newPath === "")) {
      return { ok: false, error: "diff 中的文件缺少可识别的路径。" };
    }
    return { ok: true, files };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
