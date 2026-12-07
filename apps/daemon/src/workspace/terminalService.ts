import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";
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
 * Two backends, one contract:
 *
 * - `pty` (the default on POSIX) runs the shell on a REAL OS pseudo-terminal via
 *   a ~65-line Python 3 stdlib bridge, so `isatty()` is true, prompts and ANSI
 *   colours work, `Ctrl+C` reaches the foreground job, and `TIOCSWINSZ` really
 *   resizes the terminal. It needs no compiled `.node` addon, hence no ABI
 *   coupling to the Electron/Node version. The bridge is spawned with a fourth
 *   stdio pipe (fd 3) used only to carry resize requests.
 * - `pipe` keeps the original piped-stdio shell, used on Windows, when
 *   `ptyMode: "pipe"` is requested, or when no `python3` is on `PATH`.
 *
 * Either way descendants live in their own process group and are reaped on
 * close, so a `node --watch` started in a terminal can never outlive the Daemon.
 */

export interface TerminalSessionInfo {
  terminalId: string;
  threadId: string;
  cwd: string;
  shell: string;
  /** `true` when the shell runs on a real OS pseudo-terminal. */
  pty?: boolean;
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

/** `auto` prefers a real PTY and falls back to piped stdio. */
export type TerminalPtyMode = "auto" | "pty" | "pipe";

export interface TerminalServiceOptions {
  /** Injected for deterministic tests; defaults to the host `SHELL`. */
  shell?: string;
  /** Delay between `SIGTERM` and repeated `SIGKILL` on close. */
  escalationMs?: number;
  /** Injected for deterministic tests; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Backend preference; `auto` (the default) downgrades cleanly. */
  ptyMode?: TerminalPtyMode;
}

const DEFAULT_ESCALATION_MS = 2_000;
/** A real TTY is never killed before it had a chance to reap its own shell. */
const PTY_SHUTDOWN_GRACE_MS = 300;
const PYTHON_PROBE_TIMEOUT_MS = 10_000;

/**
 * The POSIX PTY bridge. It forks a pseudo-terminal, execs the user's shell in
 * interactive mode on it, and shuttles bytes between those two and the Node
 * parent's three pipes:
 *
 *   fd 0 -> keystrokes from the Daemon      (read)
 *   fd 1 -> terminal output to the Daemon   (write)
 *   fd 3 -> `"<cols> <rows>\n"` resize lines (read)
 *
 * A signal handler forwards `SIGTERM`/`SIGHUP` to the shell (which lives in its
 * OWN session, so a process-group kill would never reach it) and the child is
 * always reaped, so no `python3` or `zsh` outlives the terminal.
 */
const PTY_BRIDGE_SCRIPT = String.raw`
import fcntl, os, pty, select, signal, struct, sys, termios, time

def _resize(fd, rows, cols):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except OSError:
        pass

def _write_all(fd, data):
    """A pty/pipe write may be SHORT: loop until every byte was accepted."""
    view = memoryview(data)
    while view:
        try:
            written = os.write(fd, view)
        except OSError:
            return False
        if written <= 0:
            return False
        view = view[written:]
    return True

def _signal_session(pid, master, signum):
    """Signal the pty's foreground group first, then the shell itself.

    The shell lives in its OWN session, so a process-group signal sent from the
    Daemon (which is in another group) can never reach it; the foreground group
    of the pty is the only handle that covers the job the user is looking at.
    """
    pgid = None
    try:
        pgid = os.tcgetpgrp(master)
    except OSError:
        pgid = None
    if pgid is not None and pgid > 0:
        try:
            os.killpg(pgid, signum)
            return
        except OSError:
            pass
    try:
        os.kill(pid, signum)
    except OSError:
        pass

def _reap(pid, master):
    deadline = time.time() + 2.0
    while time.time() < deadline:
        try:
            done, status = os.waitpid(pid, os.WNOHANG)
        except (ChildProcessError, OSError):
            return 0
        if done == pid:
            return status
        time.sleep(0.02)
    _signal_session(pid, master, signal.SIGKILL)
    try:
        return os.waitpid(pid, 0)[1]
    except (ChildProcessError, OSError):
        return 0

def main():
    shell = sys.argv[1]
    cols = int(sys.argv[2])
    rows = int(sys.argv[3])
    pid, master = pty.fork()
    if pid == 0:
        # fd 3 is the parent-only resize control pipe. An inherited copy in the
        # shell would keep the pipe open after the Daemon closes it, so the
        # bridge would never see EOF and the shell could outlive the terminal.
        try:
            os.close(3)
        except OSError:
            pass
        _resize(0, rows, cols)
        try:
            os.execvp(shell, [shell, "-i"])
        except OSError:
            try:
                os.execvp(shell, [shell])
            except OSError:
                os._exit(127)
    _resize(master, rows, cols)

    def forward(signum, frame):
        _signal_session(pid, master, signum)
        raise SystemExit(128 + signum)

    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        try:
            signal.signal(sig, forward)
        except (OSError, ValueError):
            pass

    watch = [master, 0]
    try:
        os.fstat(3)
        watch.append(3)
    except OSError:
        pass

    pending = b""
    try:
        while True:
            try:
                readable, _, _ = select.select(watch, [], [])
            except (OSError, ValueError):
                break
            if master in readable:
                try:
                    chunk = os.read(master, 4096)
                except OSError:
                    break
                if not chunk:
                    break
                if not _write_all(1, chunk):
                    break
            if 0 in readable:
                try:
                    data = os.read(0, 4096)
                except OSError:
                    data = b""
                if not data:
                    _signal_session(pid, master, signal.SIGHUP)
                    break
                if not _write_all(master, data):
                    break
            if 3 in readable:
                try:
                    data = os.read(3, 4096)
                except OSError:
                    data = b""
                if not data:
                    watch.remove(3)
                    continue
                pending += data
                while b"\n" in pending:
                    line, pending = pending.split(b"\n", 1)
                    parts = line.split()
                    if len(parts) != 2:
                        continue
                    try:
                        new_cols, new_rows = int(parts[0]), int(parts[1])
                    except ValueError:
                        continue
                    _resize(master, new_rows, new_cols)
                    try:
                        os.kill(pid, signal.SIGWINCH)
                    except OSError:
                        pass
    finally:
        # Keep the master fd open until _reap finishes so SIGKILL escalation
        # can still resolve tcgetpgrp(master) and terminate the foreground group.
        _signal_session(pid, master, signal.SIGHUP)
        status = _reap(pid, master)
        try:
            os.close(master)
        except OSError:
            pass

    if os.WIFEXITED(status):
        sys.exit(os.WEXITSTATUS(status))
    if os.WIFSIGNALED(status):
        sys.exit(128 + os.WTERMSIG(status))
    sys.exit(0)

main()
`;

/** Probed once per process: a real PTY needs a Python 3 with its stdlib PTY modules. */
let pythonPtyAvailable: boolean | null = null;

function hasPythonPty(): boolean {
  if (pythonPtyAvailable !== null) return pythonPtyAvailable;
  const probe = spawnSync(
    "python3",
    ["-c", "import fcntl, os, pty, select, signal, struct, termios"],
    { stdio: "ignore", timeout: PYTHON_PROBE_TIMEOUT_MS },
  );
  pythonPtyAvailable = probe.status === 0;
  return pythonPtyAvailable;
}

interface TerminalSession {
  info: TerminalSessionInfo;
  child: ChildProcess;
  group: ProcessGroupController;
  /** The shell's (or bridge's) stdin. */
  stdin: Writable | null;
  /** FD 3 of a PTY bridge: resize requests only. `null` for piped stdio. */
  controlPipe: Writable | null;
  cols: number;
  rows: number;
  /** No more output is accepted (the terminal was closed or exited). */
  closed: boolean;
  /** `onExit` fires exactly once, whoever ended the shell. */
  exitNotified: boolean;
  /** Deferred SIGTERM for a PTY bridge that is still reaping its own shell. */
  shutdownTimer: NodeJS.Timeout | null;
}

export class TerminalService {
  private readonly sessions = new Map<string, TerminalSession>();
  private readonly shell: string;
  private readonly escalationMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly ptyMode: TerminalPtyMode;

  constructor(options: TerminalServiceOptions = {}) {
    this.env = options.env ?? process.env;
    // On Windows there is no `/bin/sh`: `COMSPEC` is the real default shell, and
    // `powershell.exe` is the fallback when the environment does not name one.
    this.shell =
      options.shell ??
      (process.platform === "win32"
        ? (this.env.COMSPEC ?? "powershell.exe")
        : (this.env.SHELL ?? "/bin/sh"));
    this.escalationMs = options.escalationMs ?? DEFAULT_ESCALATION_MS;
    this.ptyMode = options.ptyMode ?? "auto";
  }

  /**
   * Starts one interactive shell. Output is streamed as it arrives and `onExit`
   * fires exactly once, whether the shell exited on its own or was closed here.
   */
  open(input: OpenTerminalInput, callbacks: TerminalCallbacks): TerminalSessionInfo {
    const existing = this.sessions.get(input.terminalId);
    if (existing) this.close(input.terminalId);
    return this.start(input, callbacks, this.usePty());
  }

  /** A real PTY needs POSIX, a non-`pipe` preference, and a usable `python3`. */
  private usePty(): boolean {
    if (this.ptyMode === "pipe") return false;
    if (process.platform === "win32") return false;
    return hasPythonPty();
  }

  private start(
    input: OpenTerminalInput,
    callbacks: TerminalCallbacks,
    interactive: boolean,
  ): TerminalSessionInfo {
    const cols = Math.max(1, Math.trunc(input.cols) || 80);
    const rows = Math.max(1, Math.trunc(input.rows) || 24);
    const detached = process.platform !== "win32";
    const env: NodeJS.ProcessEnv = {
      ...this.env,
      COLUMNS: String(cols),
      LINES: String(rows),
      TERM: "xterm-256color",
      ...(interactive ? { COLORTERM: "truecolor" } : {}),
    };

    let child: ChildProcess;
    let controlPipe: Writable | null = null;
    if (interactive) {
      child = spawn(
        "python3",
        ["-u", "-c", PTY_BRIDGE_SCRIPT, this.shell, String(cols), String(rows)],
        {
          cwd: input.cwd,
          env,
          stdio: ["pipe", "pipe", "pipe", "pipe"],
          detached,
        },
      );
      const descriptor = child.stdio[3];
      controlPipe = descriptor === null || descriptor === undefined ? null : (descriptor as Writable);
      controlPipe?.on("error", () => undefined);
    } else {
      child = spawn(this.shell, [], {
        cwd: input.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached,
      });
    }
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    // A pipe broken by a dying bridge is an exit, never an uncaught error.
    child.stdin?.on("error", () => undefined);

    const info: TerminalSessionInfo = {
      terminalId: input.terminalId,
      threadId: input.threadId,
      cwd: input.cwd,
      shell: this.shell,
      pty: interactive,
    };
    const group = createProcessGroupController(child, {
      detached,
      escalationMs: this.escalationMs,
    });
    const session: TerminalSession = {
      info,
      child,
      group,
      stdin: child.stdin ?? null,
      controlPipe,
      cols,
      rows,
      closed: false,
      exitNotified: false,
      shutdownTimer: null,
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
    child.stdout?.on("data", emit);
    child.stderr?.on("data", emit);

    const settle = (exitCode: number | null): void => {
      if (session.exitNotified) return;
      session.exitNotified = true;
      session.closed = true;
      if (session.shutdownTimer !== null) {
        clearTimeout(session.shutdownTimer);
        session.shutdownTimer = null;
      }
      // Only reclaim THIS session: a reopened terminal id already owns the slot.
      if (this.sessions.get(input.terminalId) === session) {
        this.sessions.delete(input.terminalId);
      }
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
    if (!session || session.closed || session.stdin === null) return false;
    try {
      session.stdin.write(data);
      return true;
    } catch {
      return false;
    }
  }

  /** Whether this service still holds a live session under that id. */
  has(terminalId: string): boolean {
    const session = this.sessions.get(terminalId);
    return session !== undefined && !session.closed;
  }

  /**
   * Resizes one terminal. A PTY session forwards `<cols> <rows>` to the bridge,
   * which applies a real `TIOCSWINSZ` and raises `SIGWINCH`; a piped session has
   * no terminal size at all, so the Daemon-side value is recorded and the frame
   * is still accepted, because a client's resize must never fail.
   */
  resize(terminalId: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(terminalId);
    if (!session || session.closed) return false;
    const nextCols = Math.max(1, Math.trunc(cols) || session.cols);
    const nextRows = Math.max(1, Math.trunc(rows) || session.rows);
    session.cols = nextCols;
    session.rows = nextRows;
    if (session.controlPipe !== null) {
      try {
        session.controlPipe.write(`${nextCols} ${nextRows}\n`);
      } catch {
        return false;
      }
    }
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

    // Graceful first: closing the resize pipe and stdin makes the bridge hang up
    // on the shell, reap it, and exit on its own — so the shell's OWN session
    // (which no process-group signal can reach) is torn down by its parent.
    try {
      session.controlPipe?.end();
    } catch {
      // The bridge may already be gone.
    }
    try {
      session.stdin?.end();
    } catch {
      // The shell may already be gone.
    }

    if (session.controlPipe === null) {
      session.group.terminate();
      void session.group.reap().catch(() => undefined);
      return true;
    }
    // A bridge that is still alive after the grace period is escalated, and a
    // SIGKILLed bridge can no longer hang up on its shell, so it gets the full
    // signal first.
    session.shutdownTimer = setTimeout(() => {
      session.shutdownTimer = null;
      session.group.terminate();
      void session.group.reap().catch(() => undefined);
    }, PTY_SHUTDOWN_GRACE_MS);
    session.shutdownTimer.unref?.();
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
