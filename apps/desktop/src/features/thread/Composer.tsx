import { useEffect, useState } from "react";
import type {
  AgentPermissionMode,
  DeliveryStrategy,
  HarnessDescriptor,
  HarnessId,
  MessageDeliveryMode,
  ThreadRecord,
} from "@kuro/core";
import { Loader2, Send, Square } from "lucide-react";
import { cn } from "../../lib/cn";
import {
  AcceptanceNotice,
  HandoffNotice,
  WaitingNotice,
} from "./composer/ComposerNotices";
import {
  DEFAULT_PLACEHOLDER,
  REPLY_PLACEHOLDER,
  awaitingReply,
  handoffNotice,
  harnessIsWritable,
  permissionModeFor,
  readOnlyOnlyReason,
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
  onSend(input: ComposerSendInput): Promise<void>;
  onInterrupt(): Promise<void>;
  onAccept(strategy: DeliveryStrategy): Promise<void>;
}

export function Composer(props: ComposerProps) {
  const { thread } = props;
  const running = thread.state === "running";
  const [message, setMessage] = useState("");
  const [mode, setMode] = useState<MessageDeliveryMode>("queue");
  const [harnessId, setHarnessId] = useState<HarnessId>(thread.harnessId);
  const [model, setModel] = useState(thread.model ?? "");
  const [permissionMode, setPermissionMode] = useState<AgentPermissionMode>(
    thread.permissionMode,
  );
  const [busy, setBusy] = useState(false);

  // A Thread switch must present that Thread's own configuration.
  useEffect(() => {
    setHarnessId(thread.harnessId);
    setModel(thread.model ?? "");
    setPermissionMode(permissionModeFor(thread.harnessId, thread.permissionMode));
  }, [thread.id, thread.harnessId, thread.model, thread.permissionMode]);

  const selectedHarness = props.harnesses.find((entry) => entry.id === harnessId);
  const harnessReady = selectedHarness === undefined || selectedHarness.installed;
  const writable = harnessIsWritable(harnessId);
  const handoff = handoffNotice(thread.harnessId, harnessId, props.hasHistory);
  const replying = awaitingReply(thread.state, thread.waitingReason);

  const submit = async () => {
    const text = message.trim();
    if (text.length === 0 || busy || !harnessReady) return;
    setBusy(true);
    try {
      await props.onSend({
        message: text,
        mode,
        harnessId,
        model: model.trim().length > 0 ? model.trim() : null,
        permissionMode: permissionModeFor(harnessId, permissionMode),
      });
      setMessage("");
    } finally {
      setBusy(false);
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
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey) return;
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
        <div className="flex flex-wrap items-center gap-1.5 border-t border-[#F0F0F2] px-2 py-1.5">
          <select
            value={harnessId}
            onChange={(event) => {
              const next = event.target.value as HarnessId;
              setHarnessId(next);
              setPermissionMode((current) => permissionModeFor(next, current));
            }}
            aria-label="Harness"
            className="rounded-md border border-transparent bg-[#F5F5F7] px-1.5 py-1 text-[11px] outline-none hover:border-[#E1E1E5]"
          >
            {props.harnesses.length === 0 && (
              <option value={harnessId}>{harnessId}</option>
            )}
            {props.harnesses.map((descriptor) => (
              <option key={descriptor.id} value={descriptor.id}>
                {descriptor.name}
                {descriptor.installed ? "" : " (unavailable)"}
              </option>
            ))}
          </select>
          <input
            value={model}
            onChange={(event) => setModel(event.target.value)}
            placeholder="model (optional)"
            aria-label="Model"
            className="w-32 rounded-md border border-transparent bg-[#F5F5F7] px-1.5 py-1 font-mono text-[11px] outline-none hover:border-[#E1E1E5]"
          />
          <div className="flex overflow-hidden rounded-md border border-[#E7E7EA]">
            {(["workspace-write", "read-only"] as AgentPermissionMode[]).map(
              (value) => {
                const blocked = value === "workspace-write" && !writable;
                return (
                  <button
                    key={value}
                    type="button"
                    disabled={blocked}
                    title={
                      blocked
                        ? readOnlyOnlyReason(selectedHarness?.name ?? harnessId)
                        : undefined
                    }
                    onClick={() => setPermissionMode(value)}
                    className={cn(
                      "px-1.5 py-1 text-[10.5px]",
                      permissionMode === value
                        ? "bg-[#1D1D1F] text-white"
                        : "bg-white text-[#6F6F76] hover:bg-[#F5F5F7]",
                      blocked && "cursor-not-allowed text-[#C4C4CA] hover:bg-white",
                    )}
                  >
                    {value}
                  </button>
                );
              },
            )}
          </div>

          <div className="ml-auto flex items-center gap-1.5">
            {running && (
              <>
                <div className="flex overflow-hidden rounded-md border border-[#E7E7EA]">
                  {(["queue", "interrupt"] as MessageDeliveryMode[]).map((value) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setMode(value)}
                      className={cn(
                        "px-1.5 py-1 text-[10.5px]",
                        mode === value
                          ? "bg-[#1D1D1F] text-white"
                          : "bg-white text-[#6F6F76] hover:bg-[#F5F5F7]",
                      )}
                    >
                      {value === "queue" ? "Queue" : "Interrupt & send"}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => void props.onInterrupt()}
                  title="Stop (Esc)"
                  className="flex items-center gap-1 rounded-md border border-[#E7E7EA] px-2 py-1 text-[11px] text-[#B91C1C] hover:bg-[#FFF1F1]"
                >
                  <Square size={10} /> Stop
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => void submit()}
              disabled={busy || message.trim().length === 0 || !harnessReady}
              className="flex items-center gap-1 rounded-md bg-[#1D1D1F] px-2.5 py-1 text-[11px] text-white hover:bg-black disabled:opacity-40"
            >
              {busy ? <Loader2 size={11} className="animate-spin" /> : <Send size={11} />}
              Send
            </button>
          </div>
        </div>
      </div>
      {!harnessReady && (
        <p className="mt-1 text-[10.5px] text-[#B45309]">
          该 Harness 未安装，无法启动 Turn。请先在设置中确认本地 CLI 状态。
        </p>
      )}
    </div>
  );
}
