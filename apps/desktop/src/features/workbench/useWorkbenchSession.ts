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
  createInitialWorkbenchState,
  hydrateProjectsAndThreads,
  hydrateThreadDetail,
  type WorkbenchState,
} from "../../client/store";
import type {
  KuroWsClient,
  RealtimeConnectionStatus,
} from "../../client/wsClient";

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
  loadSnapshot(): Promise<void>;
  loadDetail(threadId: string): Promise<void>;
  loadPermissions(): Promise<void>;
  selectThread(threadId: string): void;
  clearSelection(): void;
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
  // Read by realtime callbacks so switching Threads never reopens `/ws`.
  const selectedThreadRef = useRef<string | null>(null);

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
      try {
        const detail = await api.getThreadDetail(threadId);
        setState((current) => hydrateThreadDetail(current, detail));
      } catch (error) {
        setLoadError(describe(error));
      }
    },
    [api],
  );

  const selectThread = useCallback(
    (threadId: string) => {
      selectedThreadRef.current = threadId;
      setSelectedThreadId(threadId);
      void loadDetail(threadId);
    },
    [loadDetail],
  );

  const clearSelection = useCallback(() => {
    selectedThreadRef.current = null;
    setSelectedThreadId(null);
  }, []);

  useEffect(() => {
    void loadSnapshot();
    void loadPermissions();
  }, [loadSnapshot, loadPermissions]);

  useEffect(() => {
    const offEvent = ws.onEvent((frame) => {
      setState((current) => applyRealtimeEvent(current, frame));
      if (frame.eventType.startsWith("permission.")) void loadPermissions();
      if (frame.eventType === "thread.created" || frame.eventType === "thread.deleted") {
        void loadSnapshot();
      }
    });
    const offGap = ws.onReplayGap(() => {
      // The cursor was too old: take one HTTP snapshot and resume.
      void loadSnapshot();
      const openThread = selectedThreadRef.current;
      if (openThread !== null) void loadDetail(openThread);
    });
    const offStatus = ws.onStatusChange(setStatus);
    ws.connect();
    return () => {
      offEvent();
      offGap();
      offStatus();
      ws.disconnect();
    };
  }, [ws, loadSnapshot, loadPermissions, loadDetail]);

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
    loadSnapshot,
    loadDetail,
    loadPermissions,
    selectThread,
    clearSelection,
    setLoadError,
  };
}
