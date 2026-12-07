import { useCallback, useEffect, useState } from "react";
import type {
  DeliveryStrategy,
  ThreadDetail,
  ThreadRecord,
  WorkspaceDiff,
} from "@kuro/core";
import { FolderOpen, RefreshCw, X } from "lucide-react";
import type { KuroApiClient } from "../../client/api";
import type { KuroHostBridge } from "../../client/hostBridge";
import { cn } from "../../lib/cn";
import { ChangesTab } from "./ChangesTab";
import { CheckpointsTab } from "./CheckpointsTab";
import { FilesTab } from "./FilesTab";
import { SubtasksTab } from "./SubtasksTab";
import { countActiveSubtasks } from "./subtaskGroups";

/**
 * The right pane: live Changes, the checkout's Files, delegated Subtasks, and
 * Turn Checkpoints (`control-plane.md` §8.2).
 *
 * The Daemon never pushes whole diffs over `/ws`; it appends
 * `workspace.diff_changed` / `workspace.checkpoint_created`, which the store
 * turns into a revision bump. This panel refetches on that bump, so the
 * Inspector stays live without streaming large patches.
 */
export type InspectorTab = "changes" | "files" | "subtasks" | "checkpoints";

export interface InspectorPanelProps {
  api: KuroApiClient;
  bridge: KuroHostBridge;
  thread: ThreadRecord;
  detail: ThreadDetail;
  /** Incremented by the store on `workspace.*` events. */
  revision: number;
  /** Drag-resized width in pixels; the caller owns the default. */
  width?: number;
  onClose(): void;
  /** Called after any write so the caller can refresh the Thread detail. */
  onChanged(): void;
}

const TABS: InspectorTab[] = ["changes", "files", "subtasks", "checkpoints"];

export function InspectorPanel(props: InspectorPanelProps) {
  const { thread, detail, bridge } = props;
  const [tab, setTab] = useState<InspectorTab>("changes");
  const [diff, setDiff] = useState<WorkspaceDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);

  const loadDiff = useCallback(async () => {
    try {
      setDiff(await props.api.getThreadDiff(thread.id));
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [props.api, thread.id]);

  useEffect(() => {
    void loadDiff();
  }, [loadDiff, props.revision, refreshToken]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const revert = (filePath: string) =>
    run(async () => {
      setDiff(await props.api.revertThreadFile(thread.id, filePath));
      props.onChanged();
    });

  const restore = (checkpointId: string) =>
    run(async () => {
      const restored = await props.api.restoreCheckpoint(thread.id, checkpointId);
      setDiff(restored.diff);
      props.onChanged();
    });

  const accept = (strategy: DeliveryStrategy) =>
    run(async () => {
      await props.api.acceptThread(thread.id, { strategy });
      props.onChanged();
      await loadDiff();
    });

  const cancelSubtask = (subtaskId: string) =>
    run(async () => {
      await props.api.cancelSubtask(thread.id, subtaskId);
      props.onChanged();
    });

  const fileCount = diff?.files.length ?? 0;
  const checkoutPath = thread.worktreePath ?? null;
  const activeSubtasks = countActiveSubtasks(detail.subtasks);

  const badge = (value: InspectorTab): string => {
    if (value === "changes" && fileCount > 0) return ` (${fileCount})`;
    if (value === "subtasks" && detail.subtasks.length > 0) {
      return ` (${detail.subtasks.length})`;
    }
    if (value === "checkpoints" && detail.checkpoints.length > 0) {
      return ` (${detail.checkpoints.length})`;
    }
    return "";
  };

  return (
    <aside
      className="flex h-full shrink-0 flex-col border-l border-[#E7E7EA] bg-[#FCFCFD]"
      style={{ width: props.width ?? 382 }}
    >
      <div className="flex items-center gap-1 border-b border-[#E7E7EA] px-3 py-2">
        {TABS.map((value) => (
          <button
            key={value}
            type="button"
            onClick={() => setTab(value)}
            aria-pressed={tab === value}
            className={cn(
              "rounded-md px-2 py-1 text-[11.5px] capitalize",
              tab === value
                ? "bg-[#EDEDF1] font-medium text-[#1D1D1F]"
                : "text-[#6F6F76] hover:bg-[#F2F2F4]",
            )}
          >
            {value}
            {badge(value)}
            {value === "subtasks" && activeSubtasks > 0 && (
              <span
                title={`${activeSubtasks} sub-task(s) still running`}
                className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-[#5A5AC0] align-middle"
              />
            )}
          </button>
        ))}
        {checkoutPath !== null && bridge.kind === "electron" && (
          <button
            type="button"
            onClick={() => void bridge.openPath(checkoutPath)}
            title="Open checkout in OS"
            aria-label="Open checkout in OS"
            className="ml-auto flex h-6 w-6 items-center justify-center rounded-md text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]"
          >
            <FolderOpen size={12} />
          </button>
        )}
        <button
          type="button"
          onClick={() => setRefreshToken((value) => value + 1)}
          title="Refresh"
          aria-label="Refresh"
          className={cn(
            "flex h-6 w-6 items-center justify-center rounded-md text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]",
            checkoutPath === null || bridge.kind !== "electron" ? "ml-auto" : "",
          )}
        >
          <RefreshCw size={12} />
        </button>
        <button
          type="button"
          onClick={props.onClose}
          title="Close inspector (Cmd+B)"
          aria-label="Close inspector"
          className="flex h-6 w-6 items-center justify-center rounded-md text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]"
        >
          <X size={13} />
        </button>
      </div>

      {error !== null && (
        <p className="mx-3 mt-2 rounded-md bg-[#FFF7F7] px-2 py-1.5 text-[11px] text-[#8A1F1F]">
          {error}
        </p>
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2">
        {tab === "changes" && (
          <ChangesTab
            thread={thread}
            diff={diff}
            busy={busy}
            onRevert={(filePath) => void revert(filePath)}
            onAccept={(strategy) => void accept(strategy)}
          />
        )}
        {tab === "files" && (
          <FilesTab
            api={props.api}
            thread={thread}
            revision={props.revision}
            refreshToken={refreshToken}
            bridge={bridge}
          />
        )}
        {tab === "subtasks" && (
          <SubtasksTab
            subtasks={detail.subtasks}
            onCancelSubtask={(subtaskId) => void cancelSubtask(subtaskId)}
          />
        )}
        {tab === "checkpoints" && (
          <CheckpointsTab
            checkpoints={detail.checkpoints}
            busy={busy}
            onRestore={(checkpointId) => void restore(checkpointId)}
          />
        )}
      </div>
    </aside>
  );
}
