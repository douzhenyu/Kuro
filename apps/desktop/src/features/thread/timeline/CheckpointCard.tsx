import { useState } from "react";
import type { CheckpointTimelinePayload } from "@kuro/core";
import { GitCommitHorizontal, RotateCcw } from "lucide-react";
import { shortSha } from "./parts";

/**
 * A Turn checkpoint divider with a two-step restore.
 *
 * Restore is only offered while the Thread still owns an active worktree and is
 * not running: the Daemon refuses to touch the primary checkout, so the UI must
 * never suggest it can.
 */
export function CheckpointCard({
  payload,
  canRestore,
  restoreBlockedReason,
  onRestoreCheckpoint,
}: {
  payload: CheckpointTimelinePayload;
  canRestore: boolean;
  restoreBlockedReason: string | null;
  onRestoreCheckpoint(checkpointId: string): void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const disabled = busy || !canRestore;

  const restore = (): void => {
    setBusy(true);
    void Promise.resolve(onRestoreCheckpoint(payload.checkpointId)).finally(() => {
      setBusy(false);
      setConfirming(false);
    });
  };

  return (
    <div className="flex items-center gap-2 py-1 text-[10.5px] text-[#9A9AA0]">
      <span className="h-px flex-1 bg-[#E7E7EA]" />
      <GitCommitHorizontal size={11} />
      <span>checkpoint {shortSha(payload.headCommit)}</span>
      <span>· {payload.filesChanged} file(s)</span>
      {confirming ? (
        <span className="flex items-center gap-1">
          <button
            type="button"
            disabled={busy}
            onClick={restore}
            className="flex items-center gap-1 rounded bg-[#FDECEC] px-1.5 py-0.5 text-[10.5px] font-medium text-[#B91C1C] hover:bg-[#FBDDDD] disabled:opacity-50"
          >
            <RotateCcw size={10} /> Confirm restore
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirming(false)}
            className="rounded px-1.5 py-0.5 text-[10.5px] text-[#6F6F76] hover:bg-[#F2F2F4] disabled:opacity-50"
          >
            Cancel
          </button>
        </span>
      ) : (
        <button
          type="button"
          disabled={disabled}
          title={
            canRestore
              ? "Restore the checkout to this checkpoint"
              : (restoreBlockedReason ??
                "This checkpoint cannot be restored right now")
          }
          onClick={() => setConfirming(true)}
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[#3A3A40] hover:bg-[#F2F2F4] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RotateCcw size={10} /> Restore
        </button>
      )}
      <span className="h-px flex-1 bg-[#E7E7EA]" />
    </div>
  );
}
