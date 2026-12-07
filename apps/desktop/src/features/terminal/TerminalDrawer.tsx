import { useCallback, useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";
import type { KuroWsClient, RealtimeConnectionStatus } from "../../client/wsClient";
import {
  PANE_STORAGE_KEYS,
  TERMINAL_RANGE,
  clampSize,
  readStoredSize,
  writeStoredSize,
  ResizeHandle,
} from "../common/usePaneSizes";
import { TerminalPane } from "./TerminalPane";
import { TerminalToolbar } from "./TerminalToolbar";
import {
  createTab,
  disconnectTab,
  exitedTab,
  readyTab,
  reconnectTab,
  restartTab,
  type TerminalTab,
} from "./terminalTabs";

/**
 * The collapsible, multi-tab PTY drawer (`control-plane.md` §6.2, §8.2).
 *
 * Every tab is an independent `TerminalPane`, so switching tabs never destroys
 * an xterm instance or its scrollback. A dropped connection leaves every PTY
 * dead — `replay_gap` cannot resurrect one — which is what Restart is for.
 *
 * Each tab carries an honest lifecycle (`connecting -> ready -> exited`, see
 * `terminalTabs.ts`) and a generation bumped on Restart AND on every newly
 * opened WebSocket, so a replaced socket never leaves a tab pointing at a PTY
 * that went with the old one (B#11).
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
  /** Reports a drag delta (px, positive = taller); the caller accumulates it. */
  onResizeBy?(deltaPx: number): void;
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
  // Read inside the drag handler so a mid-drag re-render never re-applies a
  // stale absolute height (B#P2-5).
  const heightRef = useRef(height);
  heightRef.current = height;

  const applyHeight = useCallback(
    (next: number) => {
      const clamped = clampSize(next, TERMINAL_RANGE.min, TERMINAL_RANGE.max);
      if (props.onResizeBy !== undefined) {
        props.onResizeBy(clamped - heightRef.current);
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

  // Every NEW socket needs brand-new PTYs; this also covers a live token
  // rotation, where the status goes `connected -> connecting -> connected`.
  const [connectionId, setConnectionId] = useState(() => ws.connectionId);
  const seenConnectionRef = useRef(connectionId);
  useEffect(() => ws.onConnected(setConnectionId), [ws]);
  useEffect(() => {
    if (seenConnectionRef.current === connectionId) return;
    seenConnectionRef.current = connectionId;
    setTabs((current) => current.map(reconnectTab));
  }, [connectionId]);

  // A dead socket cannot own a live PTY: say so instead of showing `ready`.
  useEffect(() => {
    if (status === "connected") return;
    setTabs((current) => {
      const next = current.map((tab) => disconnectTab(tab) ?? tab);
      return next.every((tab, index) => tab === current[index]) ? current : next;
    });
  }, [status]);

  const update = (id: string, transform: (tab: TerminalTab) => TerminalTab) =>
    setTabs((current) =>
      current.map((tab) => (tab.id === id ? transform(tab) : tab)),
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

  const active = tabs.find((tab) => tab.id === activeId) ?? tabs[0] ?? null;

  return (
    <section
      className="flex shrink-0 flex-col border-t border-[#E7E7EA] bg-white"
      style={{ height }}
    >
      <ResizeHandle
        axis="y"
        label="Resize terminal"
        // The drawer is anchored at the bottom, so dragging up grows it; the
        // callback is applied to the LATEST height, never a stale closure.
        onDrag={(delta) => applyHeight(heightRef.current - delta)}
      />
      <TerminalToolbar
        tabs={tabs}
        activeId={active?.id ?? null}
        onSelect={setActiveId}
        onCloseTab={closeTab}
        onAddTab={addTab}
        active={active}
        status={status}
        onRestart={() => active !== null && update(active.id, restartTab)}
        onCloseDrawer={props.onClose}
      />

      <div className="relative min-h-0 flex-1 overflow-hidden px-2 py-1.5">
        {tabs.map((tab) => (
          <TerminalPane
            key={`${tab.id}-${tab.generation}`}
            terminalId={`kuro-${threadId}-${tab.id}-${tab.generation}`}
            threadId={threadId}
            ws={ws}
            status={status}
            active={tab.id === active?.id}
            onReady={(shell) => update(tab.id, (current) => readyTab(current, shell))}
            onExit={(exitCode) => update(tab.id, (current) => exitedTab(current, exitCode))}
          />
        ))}
      </div>
    </section>
  );
}

export default TerminalDrawer;
