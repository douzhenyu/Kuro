import { useEffect, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type {
  AgentPermissionMode,
  DeliveryStrategy,
  HarnessDescriptor,
  HarnessId,
  MessageDeliveryMode,
  ThreadRecord,
} from "@kuro/core";
import { isImeComposing } from "../../lib/ime";
import { ComposerControls } from "./composer/ComposerControls";
import {
  AcceptanceNotice,
  HandoffNotice,
  WaitingNotice,
} from "./composer/ComposerNotices";
import {
  clearSubmittedDraft,
  deliveryModeFor,
  draftFor,
  setDraftMessage,
  setDraftMode,
  type ComposerDrafts,
} from "./composer/drafts";
import {
  DEFAULT_PLACEHOLDER,
  REPLY_PLACEHOLDER,
  awaitingReply,
  handoffNotice,
  permissionModeFor,
} from "./composer/rules";

/**
 * The Composer (`control-plane.md` §8.2).
 *
 * One input, one harness picker, one optional model, one permission mode, and
 * the delivery banner for a Worktree that finished with changes to hand off.
 * While a Turn runs the same input either queues the follow-up or interrupts
 * and sends — the Daemon owns that decision, this only states the intent.
 *
 * Three guards live here: a Harness without a real sandbox can never be asked
 * for `workspace-write`, a Harness switch on a Thread with history warns that
 * the send hands off context, and a Thread waiting on `ask_human` turns the
 * input into an answer box.
 *
 * Drafts are per Thread (`composer/drafts.ts`): switching from A to B presents
 * B's own text and delivery mode, an in-flight send is tracked per Thread, and
 * only an accepted send whose text is still the submitted one is cleared — new
 * typing during the round-trip always survives (B#7). The draft map itself is
 * OWNED BY THE WORKBENCH (`App`), because a Thread with no hydrated detail
 * unmounts this component for a moment; keeping the drafts here would silently
 * drop them on the way through.
 */
export interface ComposerSendInput {
  message: string;
  mode: MessageDeliveryMode;
  harnessId: HarnessId;
  model: string | null;
  permissionMode: AgentPermissionMode;
}

export interface ComposerProps {
  thread: ThreadRecord;
  harnesses: HarnessDescriptor[];
  /** `detail.items.length > 0`: a switch from here is a context hand-off. */
  hasHistory: boolean;
  /** Per-Thread drafts, owned above this component so a switch keeps them. */
  drafts: ComposerDrafts;
  onDraftsChange: Dispatch<SetStateAction<ComposerDrafts>>;
  /** `true` only when the Daemon accepted the message (B#8). */
  onSend(input: ComposerSendInput): Promise<boolean>;
  onInterrupt(): Promise<void>;
  onAccept(strategy: DeliveryStrategy): Promise<void>;
}

export function Composer(props: ComposerProps) {
  const { thread, drafts, onDraftsChange: setDrafts } = props;
  const running = thread.state === "running";
  const [sending, setSending] = useState<ReadonlySet<string>>(() => new Set());
  const [harnessId, setHarnessId] = useState<HarnessId>(thread.harnessId);
  const [model, setModel] = useState(thread.model ?? "");
  const [permissionMode, setPermissionMode] = useState<AgentPermissionMode>(
    thread.permissionMode,
  );

  // A Thread switch must present that Thread's own configuration.
  useEffect(() => {
    setHarnessId(thread.harnessId);
    setModel(thread.model ?? "");
    setPermissionMode(permissionModeFor(thread.harnessId, thread.permissionMode));
  }, [thread.id, thread.harnessId, thread.model, thread.permissionMode]);

  const draft = draftFor(drafts, thread.id);
  const message = draft.message;
  const mode = deliveryModeFor(thread, draft.mode);
  const busy = sending.has(thread.id);
  const selectedHarness = props.harnesses.find((entry) => entry.id === harnessId);
  const harnessReady = selectedHarness === undefined || selectedHarness.installed;
  const handoff = handoffNotice(thread.harnessId, harnessId, props.hasHistory);
  const replying = awaitingReply(thread.state, thread.waitingReason);

  const markSending = (threadId: string, value: boolean) =>
    setSending((current) => {
      const next = new Set(current);
      if (value) next.add(threadId);
      else next.delete(threadId);
      return next;
    });

  const submit = async () => {
    const text = message.trim();
    const threadId = thread.id;
    if (text.length === 0 || busy || !harnessReady) return;
    // The exact text this send owns: anything typed afterwards is kept.
    const submitted = message;
    markSending(threadId, true);
    try {
      const accepted = await props.onSend({
        message: text,
        mode,
        harnessId,
        model: model.trim().length > 0 ? model.trim() : null,
        permissionMode: permissionModeFor(harnessId, permissionMode),
      });
      if (accepted) {
        setDrafts((current) => clearSubmittedDraft(current, threadId, submitted));
      }
    } finally {
      markSending(threadId, false);
    }
  };

  return (
    <div className="border-t border-[#E7E7EA] bg-white px-4 pb-3 pt-2.5">
      {thread.state === "waiting" && thread.waitingReason === "acceptance" && (
        <AcceptanceNotice thread={thread} busy={busy} onAccept={props.onAccept} />
      )}
      {replying && <WaitingNotice prompt={thread.waitingPrompt} />}

      <div className="rounded-xl border border-[#E1E1E5] bg-white focus-within:border-[#1D1D1F]">
        <textarea
          value={message}
          onChange={(event) =>
            setDrafts((current) =>
              setDraftMessage(current, thread.id, event.target.value),
            )
          }
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey) return;
            // Confirming a Chinese/Japanese candidate must never send (B#9).
            if (isImeComposing(event)) return;
            event.preventDefault();
            void submit();
          }}
          rows={3}
          placeholder={replying ? REPLY_PLACEHOLDER : DEFAULT_PLACEHOLDER}
          aria-label="Message"
          className="block max-h-56 w-full resize-none bg-transparent px-3 py-2 text-[12.5px] leading-relaxed outline-none placeholder:text-[#B0B0B6]"
        />
        {handoff !== null && (
          <div className="px-2">
            <HandoffNotice notice={handoff} />
          </div>
        )}
        <ComposerControls
          harnessId={harnessId}
          harnesses={props.harnesses}
          onHarnessChange={(next) => {
            setHarnessId(next);
            setPermissionMode((current) => permissionModeFor(next, current));
          }}
          model={model}
          onModelChange={setModel}
          permissionMode={permissionMode}
          onPermissionModeChange={setPermissionMode}
          running={running}
          mode={mode}
          onModeChange={(next) =>
            setDrafts((current) => setDraftMode(current, thread.id, next))
          }
          onInterrupt={() => void props.onInterrupt()}
          onSubmit={() => void submit()}
          busy={busy}
          canSubmit={message.trim().length > 0 && harnessReady}
        />
      </div>
      {!harnessReady && (
        <p className="mt-1 text-[10.5px] text-[#B45309]">
          该 Harness 未安装，无法启动 Turn。请先在设置中确认本地 CLI 状态。
        </p>
      )}
    </div>
  );
}
