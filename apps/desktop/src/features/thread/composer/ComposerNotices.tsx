import type { DeliveryStrategy, ThreadRecord } from "@kuro/core";
import { ArrowRightLeft, GitMerge, GitPullRequest, MessageCircleQuestion, Upload } from "lucide-react";

/**
 * The three banners that sit above the Composer's input
 * (`control-plane.md` §8.2): a finished Worktree waiting for a delivery
 * decision, an Agent blocked on a human answer, and a Harness hand-off.
 *
 * Split out of `Composer.tsx` so the input's own logic stays readable.
 */

const DELIVERY: {
  strategy: DeliveryStrategy;
  label: string;
  icon: typeof GitMerge;
}[] = [
  { strategy: "merge", label: "Merge", icon: GitMerge },
  { strategy: "keep_branch", label: "Keep branch", icon: Upload },
  { strategy: "pr_handoff", label: "PR handoff", icon: GitPullRequest },
];

/** A Worktree with deliverable changes; this one carries the human token. */
export function AcceptanceNotice({
  thread,
  busy,
  onAccept,
}: {
  thread: ThreadRecord;
  busy: boolean;
  onAccept(strategy: DeliveryStrategy): void | Promise<void>;
}) {
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-[#CBE6D6] bg-[#F6FCF8] px-3 py-2">
      <span className="text-[11.5px] text-[#2E7D4F]">
        Worktree 有可交付改动
        {thread.waitingPrompt ? ` · ${thread.waitingPrompt}` : ""}
      </span>
      <div className="ml-auto flex gap-1.5">
        {DELIVERY.map(({ strategy, label, icon: Icon }) => (
          <button
            key={strategy}
            type="button"
            disabled={busy}
            onClick={() => void onAccept(strategy)}
            className="flex items-center gap-1 rounded-md border border-[#BFDCCB] bg-white px-2 py-1 text-[11px] text-[#2E7D4F] hover:bg-[#EDF8F1] disabled:opacity-50"
          >
            <Icon size={11} /> {label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** `ask_human` is blocking the Turn: the Agent asked a question. */
export function WaitingNotice({ prompt }: { prompt: string | null }) {
  return (
    <div className="mb-2 flex items-start gap-2 rounded-lg border border-[#F0D4A8] bg-[#FFFBF2] px-3 py-2">
      <MessageCircleQuestion size={13} className="mt-0.5 shrink-0 text-[#B45309]" />
      <div className="min-w-0">
        <p className="text-[11.5px] font-medium text-[#8A5A12]">Agent 等待你的回复</p>
        {prompt !== null && prompt.length > 0 && (
          <p className="mt-0.5 whitespace-pre-wrap text-[11px] text-[#8A5A12]">
            {prompt}
          </p>
        )}
      </div>
    </div>
  );
}

/** The next send switches Harness, so its context is handed off. */
export function HandoffNotice({ notice }: { notice: string }) {
  return (
    <div className="mb-1.5 flex items-center gap-1.5 rounded-md border border-[#D7DBF8] bg-[#F6F7FF] px-2 py-1 text-[10.5px] text-[#353B7D]">
      <ArrowRightLeft size={11} className="shrink-0" />
      <span className="truncate" title={notice}>
        {notice}
      </span>
    </div>
  );
}
