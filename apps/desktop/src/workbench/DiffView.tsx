import { useMemo } from "react";
import { Diff, Hunk } from "react-diff-view";
import {
  decodeDiffPath,
  diffDisplayPaths,
  diffFileMetadata,
  inspectPatch,
} from "./patchInspection";
export { inspectPatch } from "./patchInspection";
export type { PatchInspection } from "./patchInspection";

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
  const displayPaths = useMemo(
    () => (inspection.ok ? diffDisplayPaths(patch, inspection.files) : []),
    [patch, inspection],
  );
  const metadata = useMemo(() => diffFileMetadata(patch), [patch]);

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
      {files.map((file, index) => {
        const path =
          displayPaths[index] ||
          decodeDiffPath(
            file.newPath === "/dev/null" ? file.oldPath : file.newPath,
          );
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
              <span className="flex shrink-0 items-center gap-1.5 text-[10.5px] text-[#86868B]">
                {metadata[index]?.binary === true && (
                  <span
                    data-badge="binary"
                    className="rounded border border-[#D3DAFB] bg-[#F1F3FD] px-1.5 py-0.5 font-medium text-[#3C4BB8]"
                  >
                    二进制文件
                  </span>
                )}
                {metadata[index]?.oldMode !== null &&
                  metadata[index]?.newMode !== null &&
                  metadata[index]?.oldMode !== metadata[index]?.newMode && (
                    <span
                      data-badge="mode"
                      className="rounded border border-[#F6E3C4] bg-[#FDF7EC] px-1.5 py-0.5 font-mono font-medium text-[#8A5A12]"
                    >
                      {metadata[index]?.oldMode} → {metadata[index]?.newMode}
                    </span>
                  )}
                <span>
                  {file.type === "add"
                    ? "新增"
                    : file.type === "delete"
                      ? "删除"
                      : file.type === "rename"
                        ? "重命名"
                        : "修改"}
                </span>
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
