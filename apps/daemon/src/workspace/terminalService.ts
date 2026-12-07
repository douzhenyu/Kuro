import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  createProcessGroupController,
  type ProcessGroupController,
} from "../kernel/processGroup.ts";

/**
 * Embedded terminal sessions (`control-plane.md` §6.2, §8.2 `features/terminal`).
 *
 * One shell per terminal, bound to ONE Thread's working directory. The service
 * owns nothing else: no PTY framing, no WebSocket, no auth. The `/ws` gateway
 * calls these methods from `terminal.*` frames, so the transport layer stays a
 * pure projection and a terminal can be opened, written, resized, and closed
 * exactly like any other thread-scoped resource.
 *
 * stdio is piped rather than attached to a real TTY: that keeps the child
 * isolated from the Daemon's own controlling terminal, and the shell still
 * receives `COLUMNS`/`LINES`/`TERM` so line editors render correctly. Descendants
 * live in their own process group and are reaped on close, so a `node --watch`
 * started in a terminal can never outlive the Daemon.
 */

export interface TerminalSessionInfo {
  terminalId: string;
  threadId: string;
  cwd: string;
  shell: string;
}

export interface TerminalCallbacks {
  onOutput: (terminalId: string, data: string) => void;
  onExit: (terminalId: string, exitCode: number | null) => void;
}

export interface OpenTerminalInput {
  terminalId: string;
  threadId: string;
  cwd: string;
  cols: number;
  rows: number;
}

export interface TerminalServiceOptions {
  /** Injected for deterministic tests; defaults to the host `SHELL`. */
  shell?: string;
  /** Delay between `SIGTERM` and repeated `SIGKILL` on close. */
  escalationMs?: number;
  /** Injected for deterministic tests; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_ESCALATION_MS = 2_000;

interface TerminalSession {
  info: TerminalSessionInfo;
  child: ChildProcessWithoutNullStreams;
  group: ProcessGroupController;
  cols: number;
  rows: number;
  /** No more output is accepted (the terminal was closed or exited). */
  closed: boolean;
  /** `onExit` fires exactly once, whoever ended the shell. */
  exitNotified: boolean;
}

export class TerminalService {
  private readonly sessions = new Map<string, TerminalSession>();
  private readonly shell: string;
  private readonly escalationMs: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: TerminalServiceOptions = {}) {
    this.shell = options.shell ?? process.env.SHELL ?? "/bin/sh";
    this.escalationMs = options.escalationMs ?? DEFAULT_ESCALATION_MS;
    this.env = options.env ?? process.env;
  }

  /**
   * Starts one interactive shell. Output is streamed as it arrives and `onExit`
   * fires exactly once, whether the shell exited on its own or was closed here.
   */
  open(input: OpenTerminalInput, callbacks: TerminalCallbacks): TerminalSessionInfo {
    const existing = this.sessions.get(input.terminalId);
    if (existing) this.close(input.terminalId);

    const detached = process.platform !== "win32";
    const child = spawn(this.shell, [], {
      cwd: input.cwd,
      env: {
        ...this.env,
        COLUMNS: String(input.cols),
        LINES: String(input.rows),
        TERM: "xterm-256color",
      },
      stdio: ["pipe", "pipe", "pipe"],
      detached,
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const info: TerminalSessionInfo = {
      terminalId: input.terminalId,
      threadId: input.threadId,
      cwd: input.cwd,
      shell: this.shell,
    };
    const group = createProcessGroupController(child, {
      detached,
      escalationMs: this.escalationMs,
    });
    const session: TerminalSession = {
      info,
      child,
      group,
      cols: input.cols,
      rows: input.rows,
      closed: false,
      exitNotified: false,
    };
    this.sessions.set(input.terminalId, session);

    const emit = (chunk: string): void => {
      if (session.closed) return;
      try {
        callbacks.onOutput(input.terminalId, chunk);
      } catch {
        // A broken client must never break the shell itself.
      }
    };
    child.stdout.on("data", emit);
    child.stderr.on("data", emit);

    const settle = (exitCode: number | null): void => {
      if (session.exitNotified) return;
      session.exitNotified = true;
      session.closed = true;
      this.sessions.delete(input.terminalId);
      // A shell that exits on its own can still leave descendants in its group.
      void group.reap().catch(() => undefined);
      try {
        callbacks.onExit(input.terminalId, exitCode);
      } catch {
        // The exit notice is best-effort; the session is already reclaimed.
      }
    };
    child.once("exit", (code) => settle(code));
    // A failed spawn has no exit event beyond `error`; report it as an exit.
    child.once("error", () => settle(null));

    return info;
  }

  /** Forwards keystrokes. False when the terminal is unknown or gone. */
  write(terminalId: string, data: string): boolean {
    const session = this.sessions.get(terminalId);
    if (!session || session.closed) return false;
    try {
      session.child.stdin.write(data);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Records a new terminal size. A piped stdio session has no `TIOCSWINSZ`, so
   * the daemon-side size is authoritative and forwarded to the shell only through
   * the environment it was started with; the frame is still accepted so the
   * client's resize never fails.
   */
  resize(terminalId: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(terminalId);
    if (!session || session.closed) return false;
    session.cols = cols;
    session.rows = rows;
    return true;
  }

  /**
   * Terminates one shell (and its process group). Idempotent.
   *
   * The session leaves the map immediately so no further input or output is
   * accepted, but `onExit` still fires from the child's own exit event — a client
   * that closed the tab and a shell that exited on its own see the same frame.
   */
  close(terminalId: string): boolean {
    const session = this.sessions.get(terminalId);
    if (!session) return false;
    this.sessions.delete(terminalId);
    session.closed = true;
    session.group.terminate();
    try {
      session.child.stdin.end();
    } catch {
      // The shell may already be gone.
    }
    void session.group.reap().catch(() => undefined);
    return true;
  }

  /** Closes every terminal bound to one Thread (a deleted Thread). */
  closeForThread(threadId: string): void {
    for (const [terminalId, session] of [...this.sessions]) {
      if (session.info.threadId === threadId) this.close(terminalId);
    }
  }

  /** Closes everything (Daemon shutdown). */
  closeAll(): void {
    for (const terminalId of [...this.sessions.keys()]) this.close(terminalId);
  }

  /** The live sessions of one Thread; used by a reconnecting client. */
  list(threadId: string): TerminalSessionInfo[] {
    return [...this.sessions.values()]
      .filter((session) => session.info.threadId === threadId)
      .map((session) => session.info);
  }
}
