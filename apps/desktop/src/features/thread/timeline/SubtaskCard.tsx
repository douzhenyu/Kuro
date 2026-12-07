import { useState, type MouseEvent } from "react";
import type { SubtaskTimelinePayload } from "@kuro/core";
import { Bot, Loader2, X } from "lucide-react";
import { cn } from "../../../lib/cn";
import { SUBTASK_TONE, isCancellable, shortId } from "../../../lib/subtaskView";
import { Card, Collapsible, Field, Pills, shortSha } from "./parts";

/**
 * A `delegate`-spawned sub-agent card (`control-plane.md` §3.3).
 *
 * The summary line stays one line so a fan-out of five sub-agents is still
 * scannable; everything the sub-agent reported lives in the collapsible body.
 * Cancelling is the only affordance here and it stops propagation, so a click
 * on `Cancel` never toggles the card it sits inside.
 */
export interface SubtaskCardProps {
  payload: SubtaskTimelinePayload;
  onCancelSubtask?(subtaskId: string): void | Promise<void>;
}

export function SubtaskCard({ payload, onCancelSubtask }: SubtaskCardProps) {
  const [busy, setBusy] = useState(false);
  const tone = SUBTASK_TONE[payload.state];
  const running = payload.state === "running";
  const cancellable = isCancellable(payload.state) && onCancelSubtask !== undefined;

  const cancel = async (event: MouseEvent<HTMLButtonElement>) => {
    // `preventDefault` cancels the `<summary>` activation; `stopPropagation`
    // keeps it from reaching any parent handler as well.
    event.preventDefault();
    event.stopPropagation();
    if (busy || onCancelSubtask === undefined) return;
    setBusy(true);
    try {
      await onCancelSubtask(payload.subtaskId);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="bg-[#FCFCFD]">
      <Collapsible
        summary={
          <>
            <Bot size={12} className="text-[#5A5AC0]" />
            <span className="font-medium">{payload.agentLabel}</span>
            <span
              className={cn(
                "flex items-center gap-1 rounded border px-1 py-px text-[10px] font-medium",
                tone.badge,
              )}
            >
              {running ? (
                <Loader2 size={9} className="animate-spin" />
              ) : (
                <span className={cn("h-1.5 w-1.5 rounded-full", tone.dot)} />
              )}
              {payload.state}
            </span>
            <span className="font-mono text-[10px] text-[#9A9AA0]">
              {payload.harnessId}
            </span>
            {payload.batchId ? (
              <span className="rounded bg-[#F2F2F4] px-1 py-px font-mono text-[9.5px] text-[#9A9AA0]">
                {shortId(payload.batchId)}
              </span>
            ) : null}
            {cancellable ? (
              <button
                type="button"
                disabled={busy}
                onClick={(event) => void cancel(event)}
                title="Cancel this sub-task"
                className="ml-auto flex items-center gap-0.5 rounded border border-[#E7E7EA] bg-white px-1 py-px text-[10px] text-[#6F6F76] hover:border-[#F0C6C6] hover:text-[#8A1F1F] disabled:opacity-50"
              >
                {busy ? <Loader2 size={9} className="animate-spin" /> : <X size={9} />}
                Cancel
              </button>
            ) : null}
          </>
        }
      >
        <div className="space-y-1.5">
          <p className="whitespace-pre-wrap text-[11.5px] text-[#4A4A50]">
            {payload.objective}
          </p>
          <Pills label="write scope" items={payload.writeScope ?? []} mono />
          {payload.summary ? (
            <Field label="summary">
              <span className="whitespace-pre-wrap text-[11.5px] text-[#3A3A40]">
                {payload.summary}
              </span>
            </Field>
          ) : null}
          <Pills label="artifacts" items={payload.artifacts ?? []} mono />
          {(payload.decisions ?? []).length > 0 ? (
            <Field label="decisions">
              <ul className="list-disc space-y-0.5 pl-4 text-[11.5px] text-[#4A4A50]">
                {(payload.decisions ?? []).map((decision, index) => (
                  <li key={`${index}:${decision}`}>{decision}</li>
                ))}
              </ul>
            </Field>
          ) : null}
          {payload.verification ? (
            <Field label="verification">
              <span className="whitespace-pre-wrap text-[11.5px] text-[#2E7D4F]">
                {payload.verification}
              </span>
            </Field>
          ) : null}
          {payload.commit ? (
            <p className="font-mono text-[10.5px] text-[#9A9AA0]">
              commit {shortSha(payload.commit)}
            </p>
          ) : null}
          {payload.error ? (
            <p className="rounded-md bg-[#FFF7F7] px-2 py-1 text-[11px] text-[#8A1F1F]">
              {payload.error}
            </p>
          ) : null}
        </div>
      </Collapsible>
    </Card>
  );
}
