import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ThreadRecord,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceFileTree,
} from "@kuro/core";
import { ArrowLeft, FileText, Folder, FolderOpen, Search } from "lucide-react";
import type { KuroApiClient } from "../../client/api";
import type { KuroHostBridge } from "../../client/hostBridge";
import { cn } from "../../lib/cn";
import { createLatestRequestGuard } from "../../lib/latestRequest";
import { FileContentView } from "./FileContentView";

/**
 * The Inspector's Files tab: a read-only browser of the Thread's checkout.
 *
 * The tree comes from `GET /api/threads/:id/files` (bounded, symlink-checked,
 * dependency directories already excluded) and one file from
 * `GET /api/threads/:id/file?path=…`. It refreshes on every `workspace.*`
 * revision bump and on the toolbar's Refresh, so the browser never shows a
 * checkout the Daemon has already moved past.
 */
export interface FilesTabProps {
  api: KuroApiClient;
  thread: ThreadRecord;
  /** Incremented by the store on `workspace.*` events. */
  revision: number;
  /** Incremented by the Inspector's Refresh button. */
  refreshToken: number;
  bridge: KuroHostBridge;
}

/** Path depth drives the indent; entries arrive depth-first from the Daemon. */
function depthOf(relativePath: string): number {
  return relativePath.split("/").length - 1;
}

export function FilesTab({
  api,
  thread,
  revision,
  refreshToken,
  bridge,
}: FilesTabProps) {
  const [tree, setTree] = useState<WorkspaceFileTree | null>(null);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<WorkspaceFileEntry | null>(null);
  const [file, setFile] = useState<WorkspaceFileContent | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  // B#10: every request is guarded so any answer whose id is no longer the
  // newest (or whose Thread is no longer open) is dropped.
  const threadIdRef = useRef(thread.id);
  threadIdRef.current = thread.id;
  const treeGuardRef = useRef(
    createLatestRequestGuard(() => threadIdRef.current),
  );
  const fileGuardRef = useRef(
    createLatestRequestGuard(() => threadIdRef.current),
  );

  useEffect(() => {
    const threadId = thread.id;
    const isCurrent = treeGuardRef.current.begin(threadId);
    // A refresh keeps the current tree visible; only a Thread switch blanks it.
    setTreeError(null);
    void (async () => {
      try {
        const next = await api.listThreadFiles(threadId);
        if (!isCurrent()) return;
        setTree(next);
      } catch (caught) {
        if (!isCurrent()) return;
        setTreeError(caught instanceof Error ? caught.message : String(caught));
      }
    })();
  }, [api, thread.id, revision, refreshToken]);

  // The selected file belongs to the previous checkout once the Thread changes.
  useEffect(() => {
    // Any in-flight read for the previous Thread is now stale by definition.
    fileGuardRef.current.invalidate();
    setTree(null);
    setTreeError(null);
    setSelected(null);
    setFile(null);
    setFileError(null);
    setFileLoading(false);
  }, [thread.id]);

  const ensureFile = async (entry: WorkspaceFileEntry) => {
    const threadId = thread.id;
    const isCurrent = fileGuardRef.current.begin(threadId);
    setSelected(entry);
    setFile(null);
    setFileError(null);
    setFileLoading(true);
    try {
      const next = await api.readThreadFile(threadId, entry.path);
      if (!isCurrent()) return;
      setFile(next);
    } catch (caught) {
      if (!isCurrent()) return;
      setFileError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (isCurrent()) setFileLoading(false);
    }
  };

  const backToList = () => {
    // Discards any read still in flight for the file being left behind.
    fileGuardRef.current.invalidate();
    setSelected(null);
    setFile(null);
    setFileError(null);
    setFileLoading(false);
  };

  const entries = useMemo(() => {
    const all = tree?.entries ?? [];
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) return all;
    return all.filter((entry) => entry.path.toLowerCase().includes(needle));
  }, [tree, query]);

  const root = tree?.root ?? null;
  const absolutePath =
    root !== null && selected !== null ? `${root}/${selected.path}` : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mb-1.5 flex items-center gap-1.5">
        {selected !== null && (
          <button
            type="button"
            onClick={backToList}
            title="Back to file list"
            aria-label="Back to file list"
            className="flex items-center gap-1 rounded px-1 py-0.5 text-[10.5px] text-[#6F6F76] hover:bg-[#EFEFF2] hover:text-[#1D1D1F]"
          >
            <ArrowLeft size={10} /> Files
          </button>
        )}
        {selected !== null ? (
          <span className="truncate font-mono text-[10.5px] text-[#6F6F76]">
            {selected.path}
          </span>
        ) : (
          <div className="relative min-w-0 flex-1">
            <Search
              size={11}
              className="pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 text-[#B0B0B6]"
            />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter files…"
              aria-label="Filter files"
              className="w-full rounded-md border border-[#E7E7EA] bg-white py-1 pl-6 pr-2 text-[11px] outline-none focus:border-[#1D1D1F]"
            />
          </div>
        )}
        {bridge.kind === "electron" && root !== null && selected === null && (
          <button
            type="button"
            onClick={() => void bridge.openPath(root)}
            title="Open checkout in OS"
            aria-label="Open checkout in OS"
            className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[#6F6F76] hover:bg-[#EFEFF2] hover:text-[#1D1D1F]"
          >
            <FolderOpen size={11} /> Root
          </button>
        )}
      </div>

      {treeError !== null && (
        <p className="rounded-md bg-[#FFF7F7] px-2 py-1.5 text-[11px] text-[#8A1F1F]">
          {treeError}
        </p>
      )}

      {selected !== null ? (
        fileLoading ? (
          <p className="px-2 py-6 text-center text-[11px] text-[#9A9AA0]">读取中…</p>
        ) : fileError !== null ? (
          <p className="rounded-md bg-[#FFF7F7] px-2 py-1.5 text-[11px] text-[#8A1F1F]">
            {fileError}
          </p>
        ) : file !== null && absolutePath !== null ? (
          <FileContentView
            file={file}
            absolutePath={absolutePath}
            canOpenPath={bridge.kind === "electron"}
            onOpenPath={(path) => void bridge.openPath(path)}
          />
        ) : null
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {tree !== null && tree.entries.length === 0 && (
            <p className="rounded-lg border border-dashed border-[#E1E1E5] px-3 py-6 text-center text-[11.5px] text-[#9A9AA0]">
              checkout 为空。
            </p>
          )}
          {tree !== null && tree.entries.length > 0 && entries.length === 0 && (
            <p className="px-2 py-4 text-center text-[11.5px] text-[#9A9AA0]">
              没有匹配 “{query.trim()}” 的文件。
            </p>
          )}
          <ul className="space-y-px">
            {entries.map((entry) => (
              <li key={entry.path}>
                {entry.kind === "dir" ? (
                  <div
                    className="flex items-center gap-1 px-1 py-0.5 text-[11.5px] text-[#6F6F76]"
                    style={{ paddingLeft: `${depthOf(entry.path) * 10 + 4}px` }}
                    title={entry.path}
                  >
                    <Folder size={11} className="shrink-0 text-[#B0B0B6]" />
                    <span className="truncate">{entry.name}</span>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => void ensureFile(entry)}
                    title={entry.path}
                    className="flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-[11.5px] text-[#3A3A40] hover:bg-[#F2F2F4]"
                    style={{ paddingLeft: `${depthOf(entry.path) * 10 + 4}px` }}
                  >
                    <FileText size={11} className="shrink-0 text-[#B0B0B6]" />
                    <span className="truncate">{entry.name}</span>
                  </button>
                )}
              </li>
            ))}
          </ul>
          {tree?.truncated === true && (
            <p className="px-2 py-1.5 text-[10px] text-[#B45309]">
              列表已截断，仅显示前 {tree.entries.length} 项。
            </p>
          )}
        </div>
      )}
    </div>
  );
}
