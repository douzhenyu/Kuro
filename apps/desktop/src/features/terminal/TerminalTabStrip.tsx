import { Plus, SquareTerminal, X } from "lucide-react";
import { cn } from "../../lib/cn";

/** The terminal tab the strip renders; the drawer owns the real state. */
export interface TerminalTabView {
  id: string;
  index: number;
}

export interface TerminalTabStripProps {
  tabs: TerminalTabView[];
  activeId: string | null;
  onSelect(id: string): void;
  onClose(id: string): void;
  onAdd(): void;
}

/**
 * The drawer's tab strip.
 *
 * Closing a tab is a nested affordance inside the tab button, so it stops
 * propagation explicitly — selecting a tab and closing one must never fire
 * together.
 */
export function TerminalTabStrip({
  tabs,
  activeId,
  onSelect,
  onClose,
  onAdd,
}: TerminalTabStripProps) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
      <SquareTerminal size={12} className="mr-1 shrink-0 text-[#6F6F76]" />
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          onClick={() => onSelect(tab.id)}
          aria-pressed={tab.id === activeId}
          className={cn(
            "group flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px]",
            tab.id === activeId
              ? "bg-[#EDEDF1] font-medium text-[#1D1D1F]"
              : "text-[#6F6F76] hover:bg-[#F2F2F4]",
          )}
        >
          Shell {tab.index}
          <span
            role="button"
            tabIndex={-1}
            aria-label={`Close shell ${tab.index}`}
            title={`Close shell ${tab.index}`}
            onClick={(event) => {
              event.stopPropagation();
              onClose(tab.id);
            }}
            className="flex h-3.5 w-3.5 items-center justify-center rounded text-[#A0A0A6] opacity-0 hover:bg-[#E1E1E5] hover:text-[#1D1D1F] group-hover:opacity-100"
          >
            <X size={9} />
          </span>
        </button>
      ))}
      <button
        type="button"
        onClick={onAdd}
        title="New terminal tab"
        aria-label="New terminal tab"
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]"
      >
        <Plus size={11} />
      </button>
    </div>
  );
}
