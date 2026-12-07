import type {
  AgentPermissionMode,
  HarnessDescriptor,
  HarnessId,
  MessageDeliveryMode,
} from "@kuro/core";
import { Loader2, Send, Square } from "lucide-react";
import { cn } from "../../../lib/cn";
import { harnessIsWritable, readOnlyOnlyReason } from "./rules";

/**
 * The Composer's control row: Harness, model, permission mode, delivery mode,
 * Stop, and Send.
 *
 * Split out of `Composer.tsx` so the input's own state (per-Thread drafts, the
 * send lifecycle) stays under the "one screenful" budget. Everything here is
 * presentational: it owns no state and only reports the human's choice.
 */
export interface ComposerControlsProps {
  harnessId: HarnessId;
  harnesses: HarnessDescriptor[];
  onHarnessChange(next: HarnessId): void;
  model: string;
  onModelChange(value: string): void;
  permissionMode: AgentPermissionMode;
  onPermissionModeChange(next: AgentPermissionMode): void;
  /** The Thread is running, so queue/interrupt and Stop are meaningful. */
  running: boolean;
  mode: MessageDeliveryMode;
  onModeChange(next: MessageDeliveryMode): void;
  onInterrupt(): void;
  onSubmit(): void;
  busy: boolean;
  canSubmit: boolean;
}

export function ComposerControls(props: ComposerControlsProps) {
  const writable = harnessIsWritable(props.harnessId);
  const harnessName =
    props.harnesses.find((entry) => entry.id === props.harnessId)?.name ??
    props.harnessId;

  return (
    <div className="flex flex-wrap items-center gap-1.5 border-t border-[#F0F0F2] px-2 py-1.5">
      <select
        value={props.harnessId}
        onChange={(event) => props.onHarnessChange(event.target.value as HarnessId)}
        aria-label="Harness"
        className="rounded-md border border-transparent bg-[#F5F5F7] px-1.5 py-1 text-[11px] outline-none hover:border-[#E1E1E5]"
      >
        {props.harnesses.length === 0 && (
          <option value={props.harnessId}>{props.harnessId}</option>
        )}
        {props.harnesses.map((descriptor) => (
          <option key={descriptor.id} value={descriptor.id}>
            {descriptor.name}
            {descriptor.installed ? "" : " (unavailable)"}
          </option>
        ))}
      </select>
      <input
        value={props.model}
        onChange={(event) => props.onModelChange(event.target.value)}
        placeholder="model (optional)"
        aria-label="Model"
        className="w-32 rounded-md border border-transparent bg-[#F5F5F7] px-1.5 py-1 font-mono text-[11px] outline-none hover:border-[#E1E1E5]"
      />
      <div className="flex overflow-hidden rounded-md border border-[#E7E7EA]">
        {(["workspace-write", "read-only"] as AgentPermissionMode[]).map((value) => {
          const blocked = value === "workspace-write" && !writable;
          return (
            <button
              key={value}
              type="button"
              disabled={blocked}
              title={blocked ? readOnlyOnlyReason(harnessName) : undefined}
              onClick={() => props.onPermissionModeChange(value)}
              className={cn(
                "px-1.5 py-1 text-[10.5px]",
                props.permissionMode === value
                  ? "bg-[#1D1D1F] text-white"
                  : "bg-white text-[#6F6F76] hover:bg-[#F5F5F7]",
                blocked && "cursor-not-allowed text-[#C4C4CA] hover:bg-white",
              )}
            >
              {value}
            </button>
          );
        })}
      </div>

      <div className="ml-auto flex items-center gap-1.5">
        {props.running && (
          <>
            <div className="flex overflow-hidden rounded-md border border-[#E7E7EA]">
              {(["queue", "interrupt"] as MessageDeliveryMode[]).map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => props.onModeChange(value)}
                  className={cn(
                    "px-1.5 py-1 text-[10.5px]",
                    props.mode === value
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
              onClick={props.onInterrupt}
              title="Stop (Esc)"
              className="flex items-center gap-1 rounded-md border border-[#E7E7EA] px-2 py-1 text-[11px] text-[#B91C1C] hover:bg-[#FFF1F1]"
            >
              <Square size={10} /> Stop
            </button>
          </>
        )}
        <button
          type="button"
          onClick={props.onSubmit}
          disabled={props.busy || !props.canSubmit}
          className="flex items-center gap-1 rounded-md bg-[#1D1D1F] px-2.5 py-1 text-[11px] text-white hover:bg-black disabled:opacity-40"
        >
          {props.busy ? (
            <Loader2 size={11} className="animate-spin" />
          ) : (
            <Send size={11} />
          )}
          Send
        </button>
      </div>
    </div>
  );
}
