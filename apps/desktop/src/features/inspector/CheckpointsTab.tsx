import { useState } from "react";
import type { CheckpointRecord } from "@kuro/core";
import { RotateCcw } from "lucide-react";

/**
 * Turn-level snapshots, newest first. Restore is a two-step action and is only
 * offered while the Thread still owns an active worktree and is not running:
 * the Daemon never restores into the primary checkout.
 */
export function CheckpointsTab({
  checkpoints,
  busy,
  canRestore,
  restoreBlockedReason,
  onRestore,
}: {
  checkpoints: CheckpointRecord[];
  busy: boolean;
  canRestore: boolean;
  restoreBlockedReason: string | null;
  onRestore(checkpointId: string): void;
}) {
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  if (checkpoints.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-[#E1E1E5] px-3 py-6 text-center text-[11.5px] text-[#9A9AA0]">
        还没有 Turn Checkpoint。完成一个 Turn 后会自动生成可回退快照。
      </p>
    );
  }
  return (
    <div className="space-y-1.5">
      {[...checkpoints]
        .sort((left, right) => (left.createdAt < right.createdAt ? 1 : -1))
        .map((checkpoint) => (
          <div
            key={checkpoint.id}
            className="flex items-center gap-2 rounded-lg border border-[#E7E7EA] bg-white px-2 py-1.5"
          >
            <div className="min-w-0">
              <p className="font-mono text-[11px]">{checkpoint.headCommit.slice(0, 7)}</p>
              <p className="text-[10px] text-[#9A9AA0]">
                {checkpoint.filesChanged} file(s) ·{" "}
                {new Date(checkpoint.createdAt).toLocaleString()}
              </p>
            </div>
            {confirmingId === checkpoint.id ? (
              <span className="ml-auto flex items-center gap-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    onRestore(checkpoint.id);
                    setConfirmingId(null);
                  }}
                  className="flex items-center gap-1 rounded-md border border-[#F3C7C7] bg-[#FDECEC] px-2 py-1 text-[11px] font-medium text-[#B91C1C] hover:bg-[#FBDDDD] disabled:opacity-50"
                >
                  <RotateCcw size={11} /> Confirm restore
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmingId(null)}
                  className="rounded-md border border-[#E7E7EA] px-2 py-1 text-[11px] text-[#6F6F76] hover:bg-[#F5F5F7] disabled:opacity-50"
                >
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                disabled={busy || !canRestore}
                title={
                  canRestore
                    ? "Restore the checkout to this checkpoint"
                    : (restoreBlockedReason ??
                      "This checkpoint cannot be restored right now")
                }
                onClick={() => setConfirmingId(checkpoint.id)}
                className="ml-auto flex items-center gap-1 rounded-md border border-[#E7E7EA] px-2 py-1 text-[11px] text-[#3A3A40] hover:bg-[#F5F5F7] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <RotateCcw size={11} /> Restore
              </button>
            )}
          </div>
        ))}
    </div>
  );
}
