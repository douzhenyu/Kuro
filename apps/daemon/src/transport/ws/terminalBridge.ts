import type { WsClientFrame, WsServerFrame } from "@kuro/core";
import type { TerminalService } from "../../workspace/terminalService.ts";
import type { TurnRunner } from "../../runtime/turnRunner.ts";

/**
 * PTY terminal multiplexing inside the single `/ws` connection
 * (`control-plane.md` §6.2).
 *
 * One bridge per socket: it remembers exactly which terminals this connection
 * opened, so a client that disconnects (or a page that is refreshed) can never
 * leave a shell running, and can never close a terminal it does not own.
 */
export interface TerminalBridgeInput {
  terminals: TerminalService;
  turnRunner: TurnRunner;
  send: (frame: WsServerFrame) => void;
}

export class TerminalBridge {
  private readonly terminals: TerminalService;
  private readonly turnRunner: TurnRunner;
  private readonly send: (frame: WsServerFrame) => void;
  private readonly owned = new Set<string>();

  constructor(input: TerminalBridgeInput) {
    this.terminals = input.terminals;
    this.turnRunner = input.turnRunner;
    this.send = input.send;
  }

  /** Handles one `terminal.*` frame. Unknown frames are ignored by the caller. */
  handle(frame: WsClientFrame): void {
    switch (frame.type) {
      case "terminal.open":
        this.open(frame);
        return;
      case "terminal.input":
        this.terminals.write(frame.terminalId, frame.data);
        return;
      case "terminal.resize":
        this.terminals.resize(frame.terminalId, frame.cols, frame.rows);
        return;
      case "terminal.close":
        this.terminals.close(frame.terminalId);
        this.owned.delete(frame.terminalId);
        return;
      default:
        return;
    }
  }

  /** Closes every terminal this connection opened. Idempotent. */
  dispose(): void {
    for (const terminalId of [...this.owned]) {
      this.terminals.close(terminalId);
    }
    this.owned.clear();
  }

  private open(frame: Extract<WsClientFrame, { type: "terminal.open" }>): void {
    let cwd: string;
    try {
      cwd = this.turnRunner.resolveThreadCwd(frame.threadId);
    } catch (error) {
      this.send({
        type: "error",
        code: "terminal_open_failed",
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    try {
      const info = this.terminals.open(
        {
          terminalId: frame.terminalId,
          threadId: frame.threadId,
          cwd,
          cols: frame.cols,
          rows: frame.rows,
        },
        {
          onOutput: (terminalId, data) => {
            this.send({ type: "terminal.output", terminalId, data });
          },
          onExit: (terminalId, exitCode) => {
            this.owned.delete(terminalId);
            this.send({ type: "terminal.exited", terminalId, exitCode });
          },
        },
      );
      this.owned.add(info.terminalId);
      this.send({
        type: "terminal.opened",
        terminalId: info.terminalId,
        cwd: info.cwd,
        shell: info.shell,
      });
    } catch (error) {
      this.send({
        type: "error",
        code: "terminal_open_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
