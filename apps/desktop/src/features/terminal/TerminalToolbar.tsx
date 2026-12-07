import { RefreshCw, X } from "lucide-react";
import type { RealtimeConnectionStatus } from "../../client/wsClient";
import { cn } from "../../lib/cn";
import { TerminalTabStrip } from "./TerminalTabStrip";
import { STATE_LABEL, type TerminalTab } from "./terminalTabs";

/**
 * The terminal drawer's header: tab strip, connection badge, the active tab's
 * lifecycle, and Restart/Close.
 *
 * Split out of `TerminalDrawer.tsx` so the drawer keeps owning only the PTY
 * lifecycle and the drag handle.
 */
export interface TerminalToolbarProps {
  tabs: TerminalTab[];
  activeId: string | null;
  onSelect(id: string): void;
  onCloseTab(id: string): void;
  onAddTab(): void;
  active: TerminalTab | null;
  status: RealtimeConnectionStatus;
  onRestart(): void;
  onCloseDrawer(): void;
}

export function TerminalToolbar(props: TerminalToolbarProps) {
  const { active } = props;
  return (
    <div className="flex items-center gap-1 border-b border-[#F0F0F2] px-3 py-1.5">
      <TerminalTabStrip
        tabs={props.tabs}
        activeId={props.activeId}
        onSelect={props.onSelect}
        onClose={props.onCloseTab}
        onAdd={props.onAddTab}
      />
      {active?.shell != null && (
        <span className="shrink-0 font-mono text-[10px] text-[#9A9AA0]">
          {active.shell}
        </span>
      )}
      <span
        className={cn(
          "shrink-0 rounded px-1.5 py-0.5 text-[9.5px] uppercase tracking-[0.05em]",
          props.status === "connected"
            ? "bg-[#EAF6EE] text-[#2E7D4F]"
            : "bg-[#F0F0F2] text-[#6F6F76]",
        )}
      >
        {props.status}
      </span>
      {active !== null && (
        <span
          title={active.error ?? undefined}
          className={cn(
            "shrink-0 text-[10px]",
            active.state === "exited" ? "text-[#B45309]" : "text-[#9A9AA0]",
          )}
        >
          {STATE_LABEL[active.state]}
          {active.state === "exited" && active.exitCode !== null
            ? ` (${active.exitCode})`
            : ""}
        </span>
      )}
      <button
        type="button"
        onClick={props.onRestart}
        title="Restart terminal"
        aria-label="Restart terminal"
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]"
      >
        <RefreshCw size={11} />
      </button>
      <button
        type="button"
        onClick={props.onCloseDrawer}
        title="Close terminal (Cmd+J)"
        aria-label="Close terminal"
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]"
      >
        <X size={12} />
      </button>
    </div>
  );
}
