import { useEffect, useRef } from "react";
import type { Dispatch, SetStateAction } from "react";
import type {
  DeliveryStrategy,
  HarnessDescriptor,
  ThreadDetail,
  ThreadRecord,
} from "@kuro/core";
import { GitBranch, Loader2, PanelRight, SquareTerminal } from "lucide-react";
import { cn } from "../../lib/cn";
import { countActiveSubtasks } from "../inspector/subtaskGroups";
import { Composer, type ComposerSendInput } from "./Composer";
import type { ComposerDrafts } from "./composer/drafts";
import { checkpointRestoreRule } from "./composer/rules";
import { TimelineItemCard } from "./TimelineItemCard";

/**
 * The middle pane: Thread header, the auto-scrolling Timeline, and the Composer
 * (`control-plane.md` §8.2).
 *
 * The timeline is fully event-sourced: streaming text, tool cards, inline
 * approval cards, subtask cards, and checkpoint dividers all arrive as state
 * updates. This view only renders what the store already folded in.
 */
export interface ThreadViewProps {
  thread: ThreadRecord;
  detail: ThreadDetail;
  harnesses: HarnessDescriptor[];
  inspectorOpen: boolean;
  terminalOpen: boolean;
  onToggleInspector(): void;
  onToggleTerminal(): void;
  composerDrafts: ComposerDrafts;
  onComposerDraftsChange: Dispatch<SetStateAction<ComposerDrafts>>;
  /** `true` only when the Daemon accepted the message (B#8). */
  onSend(input: ComposerSendInput): Promise<boolean>;
  onInterrupt(): Promise<void>;
  onAccept(strategy: DeliveryStrategy): Promise<void>;
  onDecidePermission(
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
  ): Promise<void>;
  onRestoreCheckpoint(checkpointId: string): Promise<void>;
  onCancelSubtask(subtaskId: string): Promise<void>;
}

const STATE_STYLE: Record<ThreadRecord["state"], string> = {
  idle: "bg-[#F0F0F2] text-[#6F6F76]",
  running: "bg-[#EAF6EE] text-[#2E7D4F]",
  waiting: "bg-[#FFF3E2] text-[#B45309]",
  error: "bg-[#FDEEEE] text-[#B91C1C]",
};

export function ThreadView(props: ThreadViewProps) {
  const { thread, detail } = props;
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  /** The human is at (or near) the bottom, so streaming may follow the tail. */
  const stickToBottomRef = useRef(true);
  const lastItem = detail.items.at(-1);
  const scrollKey = `${detail.items.length}:${lastItem?.id ?? ""}:${String(
    (lastItem?.payload as { text?: string } | undefined)?.text?.length ?? 0,
  )}`;

  // A different Thread is a fresh reading position: always start at the tail.
  useEffect(() => {
    stickToBottomRef.current = true;
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    scroller.scrollTop = scroller.scrollHeight;
  }, [thread.id]);

  // B#P2-4: streaming only follows the tail while the human has not scrolled up.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller === null || !stickToBottomRef.current) return;
    scroller.scrollTop = scroller.scrollHeight;
  }, [scrollKey]);

  const trackScroll = () => {
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    const distance =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    stickToBottomRef.current = distance < 64;
  };

  const tokens = thread.inputTokens + thread.outputTokens;
  const activeSubtasks = countActiveSubtasks(detail.subtasks);
  const restoreRule = checkpointRestoreRule(thread, activeSubtasks);
  const canRestoreCheckpoint = restoreRule.allowed;
  const restoreBlockedReason = restoreRule.reason;

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-white">
      <header className="flex items-center gap-2 border-b border-[#E7E7EA] px-4 py-2">
        <div className="min-w-0">
          <h1 className="truncate text-[13px] font-semibold">{thread.title}</h1>
          <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[#9A9AA0]">
            <span
              className={cn(
                "rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-[0.05em]",
                STATE_STYLE[thread.state],
              )}
            >
              {thread.state}
            </span>
            {thread.branch !== null && (
              <span className="flex items-center gap-1 rounded bg-[#F5F5F7] px-1.5 py-0.5 font-mono text-[10px] text-[#6F6F76]">
                <GitBranch size={9} /> {thread.branch}
              </span>
            )}
            <span className="font-mono">{thread.harnessId}</span>
            {tokens > 0 && (
              <span className="font-mono" title="input + output tokens">
                {thread.inputTokens}↑ {thread.outputTokens}↓
              </span>
            )}
            {detail.pendingPermissions.length > 0 && (
              <span className="rounded bg-[#FFF1DC] px-1.5 py-0.5 text-[10px] font-medium text-[#B45309]">
                {detail.pendingPermissions.length} pending
              </span>
            )}
            {activeSubtasks > 0 && (
              <span
                title="delegate sub-tasks still working"
                className="flex items-center gap-1 rounded bg-[#F6F7FF] px-1.5 py-0.5 text-[10px] font-medium text-[#353B7D]"
              >
                <Loader2 size={9} className="animate-spin" />
                {activeSubtasks} subtask(s) running
              </span>
            )}
          </div>
        </div>
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={props.onToggleTerminal}
            title="Toggle terminal (Cmd+J)"
            aria-label="Toggle terminal"
            className={cn(
              "flex h-6 w-6 items-center justify-center rounded-md hover:bg-[#F2F2F4]",
              props.terminalOpen ? "text-[#1D1D1F]" : "text-[#9A9AA0]",
            )}
          >
            <SquareTerminal size={13} />
          </button>
          <button
            type="button"
            onClick={props.onToggleInspector}
            title="Toggle inspector"
            aria-label="Toggle inspector"
            className={cn(
              "flex h-6 w-6 items-center justify-center rounded-md hover:bg-[#F2F2F4]",
              props.inspectorOpen ? "text-[#1D1D1F]" : "text-[#9A9AA0]",
            )}
          >
            <PanelRight size={13} />
          </button>
        </div>
      </header>

      <div
        ref={scrollerRef}
        onScroll={trackScroll}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-3"
      >
        {detail.items.length === 0 && (
          <div className="mx-auto mt-10 max-w-md rounded-xl border border-dashed border-[#E1E1E5] px-4 py-6 text-center">
            <p className="text-[12.5px] font-medium">开始这个 Thread</p>
            <p className="mt-1 text-[11.5px] leading-relaxed text-[#9A9AA0]">
              在下方选择 Harness / 模型 / 权限模式，发送第一条消息即可启动 Turn。
              {thread.worktreePath !== null && (
                <span className="mt-1 block break-all font-mono text-[10.5px]">
                  {thread.worktreePath}
                </span>
              )}
            </p>
          </div>
        )}
        <div className="space-y-2">
          {detail.items.map((item) => (
            <TimelineItemCard
              key={item.id}
              item={item}
              onDecidePermission={props.onDecidePermission}
              onRestoreCheckpoint={props.onRestoreCheckpoint}
              canRestoreCheckpoint={canRestoreCheckpoint}
              restoreBlockedReason={restoreBlockedReason}
              onCancelSubtask={props.onCancelSubtask}
            />
          ))}
        </div>
        {thread.lastError !== null && (
          <p className="mt-2 rounded-lg bg-[#FFF7F7] px-3 py-2 text-[11.5px] text-[#8A1F1F]">
            {thread.lastError}
          </p>
        )}
      </div>

      <Composer
        thread={thread}
        harnesses={props.harnesses}
        hasHistory={detail.items.length > 0}
        drafts={props.composerDrafts}
        onDraftsChange={props.onComposerDraftsChange}
        onSend={props.onSend}
        onInterrupt={props.onInterrupt}
        onAccept={props.onAccept}
      />
    </section>
  );
}
