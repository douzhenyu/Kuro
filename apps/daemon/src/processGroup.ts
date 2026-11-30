import type { ChildProcess } from "node:child_process";

const DEFAULT_REAP_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_MS = 20;

export class ProcessGroupReapError extends Error {
  readonly pid: number;

  constructor(pid: number) {
    super(
      `Process group -${pid} did not reach ESRCH after repeated SIGKILL escalation`,
    );
    this.name = "ProcessGroupReapError";
    this.pid = pid;
  }
}

export interface ProcessGroupControllerOptions {
  /** Whether the child was spawned with `detached: true` on POSIX. */
  detached: boolean;
  /** Delay between `SIGTERM` and repeated `SIGKILL` escalation. */
  escalationMs: number;
  /** Maximum time `reap()` waits for `ESRCH` before failing loudly. */
  reapTimeoutMs?: number;
  /** Interval between `SIGKILL` / liveness probes while reaping. */
  pollMs?: number;
}

export interface ProcessGroupController {
  readonly terminated: boolean;
  isGroupAlive(): boolean;
  terminate(): void;
  /**
   * Ensures no process in the child's detached group outlives the run —
   * whether the run was explicitly terminated or the direct child exited on
   * its own while leaving descendants behind.
   */
  reap(): Promise<void>;
}

/**
 * Shared POSIX process-group termination policy for Harness CLIs and worktree
 * setup hooks. Both paths spawn detached children so descendants can be
 * signaled together (`-pid`) and verified gone (`ESRCH`) before a run or hook
 * reports itself settled.
 */
export function createProcessGroupController(
  child: ChildProcess,
  options: ProcessGroupControllerOptions,
): ProcessGroupController {
  const reapTimeoutMs = options.reapTimeoutMs ?? DEFAULT_REAP_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  let terminated = false;
  let escalation: NodeJS.Timeout | null = null;

  const isGroupAlive = (): boolean => {
    if (!options.detached || child.pid === undefined) return false;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };

  const killGroup = (sig: NodeJS.Signals): void => {
    if (options.detached && child.pid !== undefined) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      }
    }
    try {
      child.kill(sig);
    } catch {
      // The direct child may already have exited.
    }
  };

  const escalate = (): void => {
    escalation = null;
    killGroup("SIGKILL");
    if (!isGroupAlive()) return;
    escalation = setTimeout(escalate, options.escalationMs);
    escalation.unref?.();
  };

  const terminate = (): void => {
    terminated = true;
    killGroup("SIGTERM");
    escalation ??= setTimeout(escalate, options.escalationMs);
    escalation.unref?.();
  };

  const reap = async (): Promise<void> => {
    if (!options.detached || child.pid === undefined) {
      if (escalation !== null) {
        clearTimeout(escalation);
        escalation = null;
      }
      return;
    }

    if (!isGroupAlive()) {
      if (escalation !== null) {
        clearTimeout(escalation);
        escalation = null;
      }
      return;
    }

    // Even when the direct child exited voluntarily (for example after an
    // error), stray descendants in its detached group must not outlive it.
    // Give cooperative descendants a brief SIGTERM beat, then escalate to
    // SIGKILL until the group reaches ESRCH.
    if (!terminated) {
      terminated = true;
      killGroup("SIGTERM");
      const graceDeadline = Date.now() + Math.min(options.escalationMs, 50);
      while (Date.now() < graceDeadline) {
        if (!isGroupAlive()) {
          if (escalation !== null) {
            clearTimeout(escalation);
            escalation = null;
          }
          return;
        }
        await delay(pollMs);
      }
    }

    const deadline = Date.now() + reapTimeoutMs;
    while (Date.now() < deadline) {
      if (!isGroupAlive()) {
        if (escalation !== null) {
          clearTimeout(escalation);
          escalation = null;
        }
        return;
      }
      killGroup("SIGKILL");
      await delay(pollMs);
    }

    if (!isGroupAlive()) {
      if (escalation !== null) {
        clearTimeout(escalation);
        escalation = null;
      }
      return;
    }

    // Never silently stop escalation while the group is still alive: keep an
    // unref'd reaper armed and surface the failure to the caller.
    escalation ??= setTimeout(escalate, options.escalationMs);
    escalation.unref?.();
    throw new ProcessGroupReapError(child.pid);
  };

  return {
    get terminated(): boolean {
      return terminated;
    },
    isGroupAlive,
    terminate,
    reap,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
