/**
 * The drawer's per-tab PTY lifecycle, as pure data (B#11).
 *
 * A tab is only `ready` after the Daemon answered `terminal.opened`, is `exited`
 * whenever the shell is gone — even when it reported no exit code — and goes
 * back to `connecting` the moment its socket is replaced. Keeping the
 * transitions here (instead of scattered `setTabs` calls) is what makes them
 * testable without xterm or a browser.
 */
export type TerminalTabState = "connecting" | "ready" | "exited";

export interface TerminalTab {
  /** Stable identity for React keys and for the PTY's id prefix. */
  id: string;
  /** 1-based shell number shown in the strip (`Shell 1`, `Shell 2`, …). */
  index: number;
  /** Bumped on restart so a brand-new PTY (and xterm instance) is created. */
  generation: number;
  state: TerminalTabState;
  shell: string | null;
  exitCode: number | null;
  /** Why the tab is not usable (a lost connection), shown on hover. */
  error: string | null;
}

export const STATE_LABEL: Record<TerminalTabState, string> = {
  connecting: "connecting",
  ready: "ready",
  exited: "exited",
};

export function createTab(index: number): TerminalTab {
  return {
    id: `t${index}`,
    index,
    generation: 0,
    state: "connecting",
    shell: null,
    exitCode: null,
    error: null,
  };
}

/** Restart: a brand-new PTY, so the generation (and xterm instance) changes. */
export function restartTab(tab: TerminalTab): TerminalTab {
  return {
    ...tab,
    generation: tab.generation + 1,
    state: "connecting",
    shell: null,
    exitCode: null,
    error: null,
  };
}

/** A newly opened WebSocket: every PTY on the old one is gone. */
export function reconnectTab(tab: TerminalTab): TerminalTab {
  return restartTab(tab);
}

/** `null` keeps React from re-rendering tabs that were already connecting. */
export function disconnectTab(tab: TerminalTab): TerminalTab | null {
  if (tab.state === "connecting") return null;
  return { ...tab, state: "connecting", error: "connection lost" };
}

export function readyTab(tab: TerminalTab, shell: string | null): TerminalTab {
  return { ...tab, state: "ready", shell, error: null };
}

export function exitedTab(tab: TerminalTab, exitCode: number | null): TerminalTab {
  return { ...tab, state: "exited", exitCode };
}
