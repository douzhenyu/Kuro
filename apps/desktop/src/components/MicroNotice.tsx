import { AnimatePresence, motion } from "framer-motion";
import { AlertCircle, CheckCircle2, Sparkles, X } from "lucide-react";
import type { MicroNotice } from "./useEvolution";

/**
 * The calm, ignorable bottom micro-notice (ADR-0005): one dismissible pill, no
 * modal and no approval queue. `Inspect` opens the Evolution commit and `Undo`
 * performs the real `git revert`; both are ordinary buttons the user may ignore.
 */
export function MicroNoticePill({
  notice,
  onDismiss,
}: {
  notice: MicroNotice | null;
  onDismiss: () => void;
}) {
  return (
    <AnimatePresence>
      {notice && (
        <motion.div
          key={notice.id}
          initial={{ opacity: 0, y: 14, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 10, scale: 0.97 }}
          className="pointer-events-none fixed bottom-5 left-1/2 z-50 -translate-x-1/2"
        >
          <div className="pointer-events-auto inline-flex items-center gap-2.5 rounded-full border border-[#2C2C2E] bg-[#1D1D1F]/95 py-1.5 pr-2 pl-3.5 text-[12px] text-white shadow-lg backdrop-blur-md">
            {notice.tone === "warning" ? (
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#FBBF24]" />
            ) : notice.tone === "success" ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#34D399]" />
            ) : (
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#34D399]" />
            )}
            <span className="max-w-[340px] truncate">{notice.text}</span>
            {notice.onInspect && (
              <button
                type="button"
                title="Inspect"
                onClick={() => {
                  notice.onInspect?.();
                  onDismiss();
                }}
                className="rounded-full bg-white/12 px-2 py-0.5 text-[11px] font-medium text-white transition-colors hover:bg-white/22"
              >
                查看
              </button>
            )}
            {notice.onUndo && (
              <button
                type="button"
                title="Undo"
                onClick={() => {
                  notice.onUndo?.();
                  onDismiss();
                }}
                className="rounded-full bg-white/12 px-2 py-0.5 text-[11px] font-medium text-[#FCA5A5] transition-colors hover:bg-white/22"
              >
                撤销
              </button>
            )}
            <button
              type="button"
              title="Dismiss"
              onClick={onDismiss}
              className="rounded-full p-0.5 text-white/50 transition-colors hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
