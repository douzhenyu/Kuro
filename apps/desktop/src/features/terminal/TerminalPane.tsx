import { useEffect, useRef } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import type { KuroWsClient, RealtimeConnectionStatus } from "../../client/wsClient";

/**
 * One xterm.js instance bound to one PTY (`control-plane.md` §6.2).
 *
 * The terminal rides the SAME `/ws` connection as the event stream: the Daemon
 * already authenticated it, so opening a PTY needs no second handshake. Each tab
 * owns its own `Terminal` + `FitAddon`; switching tabs only toggles visibility,
 * so scrollback and a long-running command survive a tab switch untouched.
 */
export interface TerminalPaneProps {
  terminalId: string;
  threadId: string;
  ws: KuroWsClient;
  status: RealtimeConnectionStatus;
  /** A hidden pane still exists; it just is not measured or focused. */
  active: boolean;
  onShell(shell: string | null): void;
  onExit(exitCode: number | null): void;
}

const THEME = {
  background: "#FFFFFF",
  foreground: "#1D1D1F",
  cursor: "#1D1D1F",
  selectionBackground: "rgba(29,29,31,0.14)",
  black: "#1D1D1F",
  red: "#B91C1C",
  green: "#2E7D4F",
  yellow: "#B45309",
  blue: "#2F5FD0",
  magenta: "#5A4FCF",
  cyan: "#0F7C86",
  white: "#E7E7EA",
} as const;

export function TerminalPane({
  terminalId,
  threadId,
  ws,
  status,
  active,
  onShell,
  onExit,
}: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fitRef = useRef<((sendResize: boolean) => void) | null>(null);

  // Live values are read through refs so a status or callback change never
  // tears the PTY down (that is exactly what the Restart button is for).
  const statusRef = useRef(status);
  statusRef.current = status;
  const shellRef = useRef(onShell);
  shellRef.current = onShell;
  const exitRef = useRef(onExit);
  exitRef.current = onExit;

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;

    const terminal = new Terminal({
      fontFamily:
        '"SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      fontSize: 11.5,
      lineHeight: 1.35,
      cursorBlink: true,
      convertEol: true,
      theme: THEME,
      scrollback: 5_000,
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(container);
    shellRef.current(null);
    exitRef.current(null);

    const size = () => ({
      cols: Math.max(1, terminal.cols),
      rows: Math.max(1, terminal.rows),
    });

    const refit = (sendResize: boolean) => {
      try {
        fit.fit();
      } catch {
        // A hidden pane has no measurable size; skip this fit.
        return;
      }
      if (sendResize && statusRef.current === "connected") {
        const { cols, rows } = size();
        ws.resizeTerminal(terminalId, cols, rows);
      }
    };
    fitRef.current = refit;
    refit(false);

    const dataDisposable = terminal.onData((data) => {
      if (statusRef.current === "connected") ws.sendTerminalInput(terminalId, data);
    });

    const offTerminal = ws.onTerminalFrame((frame) => {
      if (frame.terminalId !== terminalId) return;
      if (frame.type === "terminal.output") terminal.write(frame.data);
      if (frame.type === "terminal.opened") shellRef.current(frame.shell);
      if (frame.type === "terminal.exited") exitRef.current(frame.exitCode);
    });

    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        refit(true);
      });
    });
    observer.observe(container);

    if (statusRef.current === "connected") {
      const { cols, rows } = size();
      ws.openTerminal(terminalId, threadId, cols, rows);
    }

    return () => {
      observer.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
      offTerminal();
      dataDisposable.dispose();
      fitRef.current = null;
      if (statusRef.current === "connected") ws.closeTerminal(terminalId);
      terminal.dispose();
    };
  }, [ws, threadId, terminalId]);

  // Becoming visible again means the pane finally has a size to fit into.
  useEffect(() => {
    if (!active) return;
    const handle = requestAnimationFrame(() => fitRef.current?.(true));
    return () => cancelAnimationFrame(handle);
  }, [active]);

  return (
    <div
      ref={containerRef}
      data-testid="terminal-host"
      data-terminal-id={terminalId}
      className={active ? "h-full w-full" : "hidden"}
    />
  );
}
