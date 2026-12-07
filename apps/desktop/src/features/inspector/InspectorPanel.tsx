import { useCallback, useEffect, useState } from "react";
import type { DeliveryStrategy, ThreadDetail, ThreadRecord, WorkspaceDiff } from "@kuro/core";
import { RefreshCw, X } from "lucide-react";
import type { KuroApiClient } from "../../client/api";
import { cn } from "../../lib/cn";
import { ChangesTab } from "./ChangesTab";
import { CheckpointsTab } from "./CheckpointsTab";

/**
 * The right pane: live Changes and Turn Checkpoints (`control-plane.md` §8.2).
 *
 * The Daemon never pushes whole diffs over `/ws`; it appends
 * `workspace.diff_changed` / `workspace.checkpoint_created`, which the store
 * turns into a revision bump. This panel refetches on that bump, so the
 * Inspector stays live without streaming large patches.
 */
export interface InspectorPanelProps {
  api: KuroApiClient;
  thread: ThreadRecord;
  detail: ThreadDetail;
  /** Incremented by the store on `workspace.*` events. */
  revision: number;
  onClose(): void;
  /** Called after any write so the caller can refresh the Thread detail. */
  onChanged(): void;
}

export function InspectorPanel(props: InspectorPanelProps) {
  const { thread, detail } = props;
  const [tab, setTab] = useState<"changes" | "checkpoints">("changes");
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

  const fileCount = diff?.files.length ?? 0;

  return (
    <aside className="flex h-full w-[382px] shrink-0 flex-col border-l border-[#E7E7EA] bg-[#FCFCFD]">
      <div className="flex items-center gap-1 border-b border-[#E7E7EA] px-3 py-2">
        {(["changes", "checkpoints"] as const).map((value) => (
          <button
            key={value}
            type="button"
            onClick={() => setTab(value)}
            className={cn(
              "rounded-md px-2 py-1 text-[11.5px] capitalize",
              tab === value
                ? "bg-[#EDEDF1] font-medium text-[#1D1D1F]"
                : "text-[#6F6F76] hover:bg-[#F2F2F4]",
            )}
          >
            {value}
            {value === "changes" && fileCount > 0 ? ` (${fileCount})` : ""}
            {value === "checkpoints" && detail.checkpoints.length > 0
              ? ` (${detail.checkpoints.length})`
              : ""}
          </button>
        ))}
        <button
          type="button"
          onClick={() => setRefreshToken((value) => value + 1)}
          title="Refresh diff"
          aria-label="Refresh diff"
          className="ml-auto flex h-6 w-6 items-center justify-center rounded-md text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]"
        >
          <RefreshCw size={12} />
        </button>
        <button
          type="button"
          onClick={props.onClose}
          title="Close inspector"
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

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {tab === "changes" ? (
          <ChangesTab
            thread={thread}
            diff={diff}
            busy={busy}
            onRevert={(filePath) => void revert(filePath)}
            onAccept={(strategy) => void accept(strategy)}
          />
        ) : (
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
