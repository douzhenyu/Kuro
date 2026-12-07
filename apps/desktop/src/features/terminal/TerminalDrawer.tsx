import { useCallback, useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";
import { RefreshCw, X } from "lucide-react";
import type { KuroWsClient, RealtimeConnectionStatus } from "../../client/wsClient";
import {
  PANE_STORAGE_KEYS,
  TERMINAL_RANGE,
  clampSize,
  readStoredSize,
  writeStoredSize,
  ResizeHandle,
} from "../common/usePaneSizes";
import { cn } from "../../lib/cn";
import { TerminalPane } from "./TerminalPane";
import { TerminalTabStrip } from "./TerminalTabStrip";

/**
 * The collapsible, multi-tab PTY drawer (`control-plane.md` §6.2, §8.2).
 *
 * Every tab is an independent `TerminalPane`, so switching tabs never destroys
 * an xterm instance or its scrollback. A dropped connection leaves every PTY
 * dead — `replay_gap` cannot resurrect one — which is what Restart is for.
 *
 * The top border is a drag handle: 160–560 px, remembered in `localStorage`.
 * A caller may pass a controlled `height` instead, in which case the Workbench's
 * own pane store owns persistence.
 */
export interface TerminalDrawerProps {
  threadId: string;
  ws: KuroWsClient;
  status: RealtimeConnectionStatus;
  onClose(): void;
  /** Controlled height; when omitted the drawer keeps its own persisted height. */
  height?: number;
  onResize?(height: number): void;
}

interface TerminalTab {
  /** Stable identity for React keys and for the PTY's id prefix. */
  id: string;
  /** 1-based shell number shown in the strip (`Shell 1`, `Shell 2`, …). */
  index: number;
  /** Bumped on restart so a brand-new PTY (and xterm instance) is created. */
  generation: number;
  shell: string | null;
  exitCode: number | null;
}

function createTab(index: number): TerminalTab {
  return { id: `t${index}`, index, generation: 0, shell: null, exitCode: null };
}

export function TerminalDrawer(props: TerminalDrawerProps) {
  const { threadId, ws, status } = props;
  const counter = useRef(1);
  const [tabs, setTabs] = useState<TerminalTab[]>([createTab(1)]);
  const [activeId, setActiveId] = useState("t1");
  const [localHeight, setLocalHeight] = useState(() =>
    readStoredSize(
      PANE_STORAGE_KEYS.terminalHeight,
      TERMINAL_RANGE.fallback,
      TERMINAL_RANGE.min,
      TERMINAL_RANGE.max,
    ),
  );

  const height = props.height ?? localHeight;

  const applyHeight = useCallback(
    (next: number) => {
      const clamped = clampSize(next, TERMINAL_RANGE.min, TERMINAL_RANGE.max);
      if (props.onResize !== undefined) {
        props.onResize(clamped);
        return;
      }
      setLocalHeight(clamped);
      writeStoredSize(PANE_STORAGE_KEYS.terminalHeight, clamped);
    },
    [props],
  );

  // A new Thread starts from a clean strip; a stale tab would point at a PTY
  // that belongs to another checkout.
  useEffect(() => {
    counter.current = 1;
    setTabs([createTab(1)]);
    setActiveId("t1");
  }, [threadId]);

  // A connection that comes back after a drop needs brand-new PTYs.
  const wasDisconnected = useRef(false);
  useEffect(() => {
    if (status === "disconnected") {
      wasDisconnected.current = true;
      return;
    }
    if (status === "connected" && wasDisconnected.current) {
      wasDisconnected.current = false;
      setTabs((current) =>
        current.map((tab) => ({
          ...tab,
          generation: tab.generation + 1,
          shell: null,
          exitCode: null,
        })),
      );
    }
  }, [status]);

  const update = (id: string, patch: Partial<TerminalTab>) =>
    setTabs((current) =>
      current.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)),
    );

  const addTab = () => {
    counter.current += 1;
    const tab = createTab(counter.current);
    setTabs((current) => [...current, tab]);
    setActiveId(tab.id);
  };

  const closeTab = (id: string) => {
    const index = tabs.findIndex((tab) => tab.id === id);
    const next = tabs.filter((tab) => tab.id !== id);
    if (next.length === 0) {
      props.onClose();
      return;
    }
    setTabs(next);
    if (id === activeId) {
      const fallback = next[Math.max(0, index - 1)] ?? next[0];
      if (fallback !== undefined) setActiveId(fallback.id);
    }
  };

  const restart = (id: string) => {
    const target = tabs.find((tab) => tab.id === id);
    if (target === undefined) return;
    update(id, {
      generation: target.generation + 1,
      shell: null,
      exitCode: null,
    });
  };

  const active = tabs.find((tab) => tab.id === activeId) ?? tabs[0];

  return (
    <section
      className="flex shrink-0 flex-col border-t border-[#E7E7EA] bg-white"
      style={{ height }}
    >
      <ResizeHandle
        axis="y"
        label="Resize terminal"
        // The drawer is anchored at the bottom, so dragging up grows it.
        onDrag={(delta) => applyHeight(height - delta)}
      />
      <div className="flex items-center gap-1 border-b border-[#F0F0F2] px-3 py-1.5">
        <TerminalTabStrip
          tabs={tabs}
          activeId={active?.id ?? null}
          onSelect={setActiveId}
          onClose={closeTab}
          onAdd={addTab}
        />
        {active?.shell != null && (
          <span className="shrink-0 font-mono text-[10px] text-[#9A9AA0]">
            {active.shell}
          </span>
        )}
        <span
          className={cn(
            "shrink-0 rounded px-1.5 py-0.5 text-[9.5px] uppercase tracking-[0.05em]",
            status === "connected"
              ? "bg-[#EAF6EE] text-[#2E7D4F]"
              : "bg-[#F0F0F2] text-[#6F6F76]",
          )}
        >
          {status}
        </span>
        {active?.exitCode != null && (
          <span className="shrink-0 text-[10px] text-[#B45309]">
            exited ({active.exitCode})
          </span>
        )}
        <button
          type="button"
          onClick={() => active !== undefined && restart(active.id)}
          title="Restart terminal"
          aria-label="Restart terminal"
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]"
        >
          <RefreshCw size={11} />
        </button>
        <button
          type="button"
          onClick={props.onClose}
          title="Close terminal (Cmd+J)"
          aria-label="Close terminal"
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]"
        >
          <X size={12} />
        </button>
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden px-2 py-1.5">
        {tabs.map((tab) => (
          <TerminalPane
            key={`${tab.id}-${tab.generation}`}
            terminalId={`kuro-${threadId}-${tab.id}-${tab.generation}`}
            threadId={threadId}
            ws={ws}
            status={status}
            active={tab.id === active?.id}
            onShell={(shell) => update(tab.id, { shell })}
            onExit={(exitCode) => update(tab.id, { exitCode })}
          />
        ))}
      </div>
    </section>
  );
}

export default TerminalDrawer;
