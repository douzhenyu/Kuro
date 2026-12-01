import { useEffect } from "react";

/**
 * Polls one selected Project while the Workbench is open on it, so a concurrent
 * Mission created from another tab/CLI (and its overlap advisory) appears
 * without a manual refresh.
 */
export function useProjectPolling(
  projectId: string | null,
  tick: (projectId: string) => void | Promise<void>,
  intervalMs = 4_000,
): void {
  useEffect(() => {
    if (projectId === null) return;
    void tick(projectId);
    const timer = window.setInterval(() => {
      void tick(projectId);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [projectId, tick, intervalMs]);
}
