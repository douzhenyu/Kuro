import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type {
  HarnessDescriptor,
  PermissionRequestView,
  ThreadDetail,
  ThreadRecord,
} from "@kuro/core";
import type { KuroApiClient } from "../../client/api";
import type { KuroHostBridge } from "../../client/hostBridge";
import {
  applyRealtimeEvent,
  bumpDiffRevision,
  createInitialWorkbenchState,
  hydrateProjectsAndThreads,
  hydrateThreadDetail,
  type WorkbenchState,
} from "../../client/store";
import type {
  KuroWsClient,
  RealtimeConnectionStatus,
} from "../../client/wsClient";
import { createLatestRequestGuard } from "../../lib/latestRequest";

/**
 * The Workbench's read path (`control-plane.md` §6.2, §8.2).
 *
 * Owns the deterministic store, the HTTP snapshots, and the ONE `/ws`
 * subscription. Every mutation lives in `useWorkbenchActions`; this hook only
 * answers "what is true right now".
 */
export interface WorkbenchSession {
  state: WorkbenchState;
  setState: Dispatch<SetStateAction<WorkbenchState>>;
  harnesses: HarnessDescriptor[];
  pendingByThread: Record<string, number>;
  selectedThreadId: string | null;
  selectedThread: ThreadRecord | null;
  selectedDetail: ThreadDetail | null;
  status: RealtimeConnectionStatus;
  loadError: string | null;
  /** A failed detail refresh, retried against the OPEN Thread (B#1). */
  detailError: string | null;
  loadSnapshot(): Promise<void>;
  loadDetail(threadId: string): Promise<void>;
  /** Retries whatever failed: the open Thread's detail, or the snapshot. */
  retryDetail(): Promise<void>;
  loadPermissions(): Promise<void>;
  selectThread(threadId: string): void;
  /** Clears the selection only when it still matches, read from live state. */
  clearSelectionIf(predicate: (selectedId: string | null) => boolean): void;
  setLoadError(message: string | null): void;
}

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function useWorkbenchSession(
  api: KuroApiClient,
  ws: KuroWsClient,
): WorkbenchSession {
  const [state, setState] = useState<WorkbenchState>(createInitialWorkbenchState);
  const [harnesses, setHarnesses] = useState<HarnessDescriptor[]>([]);
  const [pendingPermissions, setPendingPermissions] = useState<PermissionRequestView[]>([]);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [status, setStatus] = useState<RealtimeConnectionStatus>("disconnected");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  // Read by realtime callbacks so switching Threads never reopens `/ws`.
  const selectedThreadRef = useRef<string | null>(null);
  // B#1: a detail answer is only current while it is the newest one AND its
  // Thread is still open, so a slow Thread A response never lands on Thread B.
  const detailGuardRef = useRef(
    createLatestRequestGuard(() => selectedThreadRef.current),
  );

  const loadSnapshot = useCallback(async () => {
    try {
      const [projects, threads, descriptors] = await Promise.all([
        api.listProjects(),
        api.listThreads(),
        api.listHarnesses(),
      ]);
      setState((current) => hydrateProjectsAndThreads(current, projects, threads));
      setHarnesses(descriptors);
      setLoadError(null);
    } catch (error) {
      setLoadError(describe(error));
    }
  }, [api]);

  const loadPermissions = useCallback(async () => {
    try {
      const { pending } = await api.listPermissions();
      setPendingPermissions(pending);
    } catch {
      // A failed permission poll must not break the timeline.
    }
  }, [api]);

  const loadDetail = useCallback(
    async (threadId: string) => {
      const isCurrent = detailGuardRef.current.begin(threadId);
      try {
        const detail = await api.getThreadDetail(threadId);
        if (!isCurrent()) return;
        setDetailError(null);
        setState((current) => hydrateThreadDetail(current, detail));
      } catch (error) {
        if (!isCurrent()) return;
        setDetailError(describe(error));
      }
    },
    [api],
  );

  const selectThread = useCallback(
    (threadId: string) => {
      selectedThreadRef.current = threadId;
      setDetailError(null);
      setSelectedThreadId(threadId);
      void loadDetail(threadId);
    },
    [loadDetail],
  );

  const clearSelection = useCallback(() => {
    selectedThreadRef.current = null;
    setDetailError(null);
    setSelectedThreadId(null);
  }, []);

  /**
   * B#P2-2: the predicate runs against the CURRENT selection, never against the
   * one captured when a DELETE started, so deleting A cannot clear B.
   */
  const clearSelectionIf = useCallback(
    (predicate: (selectedId: string | null) => boolean) => {
      if (predicate(selectedThreadRef.current)) clearSelection();
    },
    [clearSelection],
  );

  const retryDetail = useCallback(async () => {
    const open = selectedThreadRef.current;
    if (open !== null) {
      await loadDetail(open);
      return;
    }
    await loadSnapshot();
    await loadPermissions();
  }, [loadDetail, loadPermissions, loadSnapshot]);

  useEffect(() => {
    void loadSnapshot();
    void loadPermissions();
  }, [loadSnapshot, loadPermissions]);

  useEffect(() => {
    const offEvent = ws.onEvent((frame) => {
      setState((current) => applyRealtimeEvent(current, frame));
      if (frame.eventType.startsWith("permission.")) void loadPermissions();
      if (frame.eventType === "thread.deleted") {
        // A definitive deletion event (never a possibly-stale snapshot) is what
        // may drop a selection — and only if it is still the open Thread.
        const deleted =
          typeof frame.payload["threadId"] === "string"
            ? frame.payload["threadId"]
            : frame.threadId;
        if (deleted !== null) clearSelectionIf((current) => current === deleted);
        void loadSnapshot();
      }
      if (frame.eventType === "thread.created") void loadSnapshot();
    });
    const offGap = ws.onReplayGap(() => {
      // The cursor was too old: refetch everything the panes are showing, and
      // bump the open Thread's diff revision so the Inspector refetches too
      // (B#1).
      void loadSnapshot();
      void loadPermissions();
      const openThread = selectedThreadRef.current;
      if (openThread === null) return;
      void loadDetail(openThread);
      setState((current) => bumpDiffRevision(current, openThread));
    });
    const offStatus = ws.onStatusChange(setStatus);
    ws.connect();
    return () => {
      offEvent();
      offGap();
      offStatus();
      ws.disconnect();
    };
  }, [ws, loadSnapshot, loadPermissions, loadDetail, clearSelectionIf]);

  const pendingByThread = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const request of pendingPermissions) {
      counts[request.threadId] = (counts[request.threadId] ?? 0) + 1;
    }
    return counts;
  }, [pendingPermissions]);

  return {
    state,
    setState,
    harnesses,
    pendingByThread,
    selectedThreadId,
    selectedThread:
      selectedThreadId === null ? null : (state.threads[selectedThreadId] ?? null),
    selectedDetail:
      selectedThreadId === null ? null : (state.details[selectedThreadId] ?? null),
    status,
    loadError,
    detailError,
    loadSnapshot,
    loadDetail,
    retryDetail,
    loadPermissions,
    selectThread,
    clearSelectionIf,
    setLoadError,
  };
}
