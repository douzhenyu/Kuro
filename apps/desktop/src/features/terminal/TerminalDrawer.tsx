import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { RefreshCw, SquareTerminal, X } from "lucide-react";
import type { KuroWsClient, RealtimeConnectionStatus } from "../../client/wsClient";
import { cn } from "../../lib/cn";

/**
 * The collapsible PTY drawer (`control-plane.md` §6.2, §8.2).
 *
 * The terminal rides the SAME `/ws` connection as the event stream: the Daemon
 * already authenticated it, so opening a PTY needs no second handshake. Input,
 * resize, and close are frames; output is a frame. A dropped connection leaves
 * the PTY dead, which `replay_gap`/reconnect cannot resurrect — hence Restart.
 */
export interface TerminalDrawerProps {
  threadId: string;
  ws: KuroWsClient;
  status: RealtimeConnectionStatus;
  onClose(): void;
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

export function TerminalDrawer(props: TerminalDrawerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [generation, setGeneration] = useState(0);
  const [shell, setShell] = useState<string | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const terminalId = `kuro-${props.threadId}-${generation}`;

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
    fit.fit();
    setShell(null);
    setExitCode(null);

    const size = () => ({
      cols: Math.max(1, terminal.cols),
      rows: Math.max(1, terminal.rows),
    });
    const open = () => {
      const { cols, rows } = size();
      props.ws.openTerminal(terminalId, props.threadId, cols, rows);
    };

    const dataDisposable = terminal.onData((data) => {
      if (props.status === "connected") {
        props.ws.sendTerminalInput(terminalId, data);
      }
    });

    const offTerminal = props.ws.onTerminalFrame((frame) => {
      if (frame.terminalId !== terminalId) return;
      if (frame.type === "terminal.output") terminal.write(frame.data);
      if (frame.type === "terminal.opened") setShell(frame.shell);
      if (frame.type === "terminal.exited") setExitCode(frame.exitCode);
    });

    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        try {
          fit.fit();
        } catch {
          // A hidden drawer has no measurable size; skip this fit.
          return;
        }
        if (props.status === "connected") {
          const { cols, rows } = size();
          props.ws.resizeTerminal(terminalId, cols, rows);
        }
      });
    });
    observer.observe(container);

    if (props.status === "connected") open();

    return () => {
      observer.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
      offTerminal();
      dataDisposable.dispose();
      if (props.status === "connected") props.ws.closeTerminal(terminalId);
      terminal.dispose();
    };
    // `props.status` is deliberately NOT a dependency: reconnecting must not
    // tear down the xterm instance (that is what Restart is for).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.ws, props.threadId, terminalId]);

  // A connection that comes back after a drop needs a brand-new PTY.
  const wasDisconnected = useRef(false);
  useEffect(() => {
    if (props.status === "disconnected") {
      wasDisconnected.current = true;
      return;
    }
    if (props.status === "connected" && wasDisconnected.current) {
      wasDisconnected.current = false;
      setGeneration((value) => value + 1);
    }
  }, [props.status]);

  return (
    <section className="flex h-[280px] shrink-0 flex-col border-t border-[#E7E7EA] bg-white">
      <div className="flex items-center gap-2 border-b border-[#F0F0F2] px-3 py-1.5">
        <SquareTerminal size={12} className="text-[#6F6F76]" />
        <span className="text-[11.5px] font-medium">Terminal</span>
        {shell !== null && (
          <span className="font-mono text-[10.5px] text-[#9A9AA0]">{shell}</span>
        )}
        <span
          className={cn(
            "rounded px-1.5 py-0.5 text-[9.5px] uppercase tracking-[0.05em]",
            props.status === "connected"
              ? "bg-[#EAF6EE] text-[#2E7D4F]"
              : "bg-[#F0F0F2] text-[#6F6F76]",
          )}
        >
          {props.status}
        </span>
        {exitCode !== null && (
          <span className="text-[10.5px] text-[#B45309]">
            exited ({exitCode ?? "signal"})
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={() => setGeneration((value) => value + 1)}
            title="Restart terminal"
            aria-label="Restart terminal"
            className="flex h-5 w-5 items-center justify-center rounded text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]"
          >
            <RefreshCw size={11} />
          </button>
          <button
            type="button"
            onClick={props.onClose}
            title="Close terminal (Cmd+J)"
            aria-label="Close terminal"
            className="flex h-5 w-5 items-center justify-center rounded text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]"
          >
            <X size={12} />
          </button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden px-2 py-1.5">
        <div ref={containerRef} className="h-full w-full" data-testid="terminal-host" />
      </div>
    </section>
  );
}

export default TerminalDrawer;
