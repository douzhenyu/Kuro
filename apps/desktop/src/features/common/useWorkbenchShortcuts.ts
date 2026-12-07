import { useEffect, useRef } from "react";
import { shortcutIsBlocked } from "../../lib/ime";

/**
 * The Workbench's global keyboard map.
 *
 *   ⌘/Ctrl+K — toggle the command palette
 *   ⌘/Ctrl+B — toggle the Inspector
 *   ⌘/Ctrl+J — toggle the PTY drawer
 *   ⌘/Ctrl+, — open Settings
 *   ⌘/Ctrl+N — new Thread
 *   Escape   — interrupt the running Turn, but ONLY when no dialog or palette is
 *              in front of the Thread, so closing a dialog never also kills a Turn
 *
 * The current options live in a ref, so the listener is bound once and no
 * shortcut ever runs against a stale closure.
 */
export interface WorkbenchShortcutsOptions {
  /** A dialog or the palette is open: Escape must not reach the Thread. */
  overlayOpen: boolean;
  /** The selected Thread is `running`, so Escape has something to interrupt. */
  canInterrupt: boolean;
  onInterrupt(): void;
  onTogglePalette(): void;
  onToggleInspector(): void;
  onToggleTerminal(): void;
  onOpenSettings(): void;
  onNewThread(): void;
}

export function useWorkbenchShortcuts(options: WorkbenchShortcutsOptions): void {
  const latest = useRef(options);
  latest.current = options;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const current = latest.current;
      // B#9: an open IME candidate window (or an inner surface that already
      // handled this key) owns the keystroke — Escape must not kill a Turn
      // while someone is just confirming a Chinese/Japanese candidate.
      if (shortcutIsBlocked(event)) return;
      const mod = event.metaKey || event.ctrlKey;

      if (!mod) {
        if (event.key === "Escape" && !current.overlayOpen && current.canInterrupt) {
          event.preventDefault();
          current.onInterrupt();
        }
        return;
      }

      switch (event.key.toLowerCase()) {
        case "k":
          event.preventDefault();
          current.onTogglePalette();
          return;
        case "b":
          event.preventDefault();
          current.onToggleInspector();
          return;
        case "j":
          event.preventDefault();
          current.onToggleTerminal();
          return;
        case ",":
          event.preventDefault();
          current.onOpenSettings();
          return;
        case "n":
          event.preventDefault();
          current.onNewThread();
          return;
        default:
          return;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
