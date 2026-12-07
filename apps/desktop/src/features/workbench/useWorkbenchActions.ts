import { useCallback, useMemo, useRef } from "react";
import type {
  CreateThreadInput,
  DeliveryStrategy,
  UpdateProjectInput,
} from "@kuro/core";
import type { KuroApiClient } from "../../client/api";
import type { KuroHostBridge } from "../../client/hostBridge";
import { hydrateProjectsAndThreads } from "../../client/store";
import type { KuroWsClient } from "../../client/wsClient";
import type { ComposerSendInput } from "../thread/Composer";
import type { WorkbenchSession } from "./useWorkbenchSession";

/**
 * The Workbench's write path (`control-plane.md` §6.1, §8.2).
 *
 * Every mutation goes through the HTTP client and then re-reads the affected
 * Thread, so the UI never guesses at what the Daemon decided. Realtime events
 * arriving in parallel are idempotent (`seq` + dedupe), so this is safe.
 */
export interface WorkbenchActions {
  addProject(chosenPath: string | null): Promise<void>;
  updateProject(projectId: string, input: UpdateProjectInput): Promise<void>;
  deleteProject(projectId: string): Promise<void>;
  /** `true` once the Daemon created the Thread (the dialog closes only then). */
  createThread(input: CreateThreadInput): Promise<boolean>;
  deleteThread(threadId: string): Promise<void>;
  /**
   * `true` only when the Daemon accepted the message: a failed config update or
   * `sendMessage` reports `false`, a failed detail refresh after acceptance does
   * not (B#8).
   */
  send(input: ComposerSendInput): Promise<boolean>;
  interrupt(): Promise<void>;
  cancelSubtask(subtaskId: string): Promise<void>;
  accept(strategy: DeliveryStrategy): Promise<void>;
  decidePermission(
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
  ): Promise<void>;
  restoreCheckpoint(checkpointId: string): Promise<void>;
  unlockToken(token: string): void;
}

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function useWorkbenchActions(
  session: WorkbenchSession,
  api: KuroApiClient,
  ws: KuroWsClient,
  bridge: KuroHostBridge,
): WorkbenchActions {
  const {
    selectedThread,
    selectedThreadId,
    loadDetail,
    loadSnapshot,
    loadPermissions,
    selectThread,
    clearSelectionIf,
    setLoadError,
    setState,
  } = session;

  // Always the LATEST store, so a DELETE that resolves later reasons about the
  // world as it is now, not as it was when the request started (B#P2-2).
  const stateRef = useRef(session.state);
  stateRef.current = session.state;

  const addProject = useCallback(
    async (chosenPath: string | null) => {
      try {
        const target = chosenPath ?? (await bridge.selectDirectory());
        if (target === null || target.trim().length === 0) return;
        const name = target.split(/[\\/]/).filter(Boolean).at(-1) ?? "project";
        const project = await api.createProject({ name, path: target });
        setState((current) =>
          hydrateProjectsAndThreads(
            current,
            [...current.projects, project],
            Object.values(current.threads),
          ),
        );
        setLoadError(null);
      } catch (error) {
        setLoadError(describe(error));
      }
    },
    [api, bridge, setLoadError, setState],
  );

  const createThread = useCallback(
    async (input: CreateThreadInput): Promise<boolean> => {
      try {
        const thread = await api.createThread(input);
        setState((current) =>
          hydrateProjectsAndThreads(current, current.projects, [
            ...Object.values(current.threads),
            thread,
          ]),
        );
        selectThread(thread.id);
        return true;
      } catch (error) {
        setLoadError(describe(error));
        return false;
      }
    },
    [api, selectThread, setLoadError, setState],
  );

  const updateProject = useCallback(
    async (projectId: string, input: UpdateProjectInput) => {
      try {
        const project = await api.updateProject(projectId, input);
        setState((current) =>
          hydrateProjectsAndThreads(
            current,
            current.projects.map((entry) =>
              entry.id === project.id ? project : entry,
            ),
            Object.values(current.threads),
          ),
        );
        setLoadError(null);
      } catch (error) {
        setLoadError(describe(error));
      }
    },
    [api, setLoadError, setState],
  );

  const deleteProject = useCallback(
    async (projectId: string) => {
      // Captured at click time: the Threads this Project owned. The predicate
      // below then runs against the selection as it is when the DELETE resolves,
      // so deleting Project A can never clear a newer Thread B (B#P2-2).
      const doomed = new Set(
        Object.values(stateRef.current.threads)
          .filter((thread) => thread.projectId === projectId)
          .map((thread) => thread.id),
      );
      try {
        await api.deleteProject(projectId);
        clearSelectionIf((current) => current !== null && doomed.has(current));
        setState((current) => {
          const remaining = Object.values(current.threads).filter(
            (thread) => thread.projectId !== projectId,
          );
          return hydrateProjectsAndThreads(
            current,
            current.projects.filter((project) => project.id !== projectId),
            remaining,
          );
        });
        await loadSnapshot();
      } catch (error) {
        setLoadError(describe(error));
      }
    },
    [api, clearSelectionIf, loadSnapshot, setLoadError, setState],
  );

  const deleteThread = useCallback(
    async (threadId: string) => {
      try {
        await api.deleteThread(threadId);
        clearSelectionIf((current) => current === threadId);
        await loadSnapshot();
      } catch (error) {
        setLoadError(describe(error));
      }
    },
    [api, clearSelectionIf, loadSnapshot, setLoadError],
  );

  const send = useCallback(
    async (input: ComposerSendInput): Promise<boolean> => {
      if (selectedThread === null) return false;
      const threadId = selectedThread.id;
      try {
        const changed =
          input.harnessId !== selectedThread.harnessId ||
          input.model !== selectedThread.model ||
          input.permissionMode !== selectedThread.permissionMode;
        if (changed) {
          await api.updateThreadConfig(threadId, {
            harnessId: input.harnessId,
            model: input.model,
            permissionMode: input.permissionMode,
          });
        }
        await api.sendMessage(threadId, {
          message: input.message,
          mode: input.mode,
        });
      } catch (error) {
        setLoadError(describe(error));
        return false;
      }

      // The message is accepted from here on. A failed refresh is a display
      // problem, never a reason to tell the human the send did not happen.
      try {
        await loadDetail(threadId);
      } catch (error) {
        setLoadError(describe(error));
      }
      return true;
    },
    [api, loadDetail, selectedThread, setLoadError],
  );

  const interrupt = useCallback(async () => {
    if (selectedThreadId === null) return;
    try {
      await api.interruptThread(selectedThreadId);
      await loadDetail(selectedThreadId);
    } catch (error) {
      setLoadError(describe(error));
    }
  }, [api, loadDetail, selectedThreadId, setLoadError]);

  const accept = useCallback(
    async (strategy: DeliveryStrategy) => {
      if (selectedThreadId === null) return;
      try {
        await api.acceptThread(selectedThreadId, { strategy });
        await loadDetail(selectedThreadId);
      } catch (error) {
        setLoadError(describe(error));
      }
    },
    [api, loadDetail, selectedThreadId, setLoadError],
  );

  /** Stops ONE `delegate` sub-task; its batch keeps running. */
  const cancelSubtask = useCallback(
    async (subtaskId: string) => {
      if (selectedThreadId === null) return;
      try {
        await api.cancelSubtask(selectedThreadId, subtaskId);
        await loadDetail(selectedThreadId);
      } catch (error) {
        setLoadError(describe(error));
      }
    },
    [api, loadDetail, selectedThreadId, setLoadError],
  );

  const decidePermission = useCallback(
    async (requestId: string, decision: "allow" | "deny", note?: string) => {
      try {
        await api.decidePermission(requestId, {
          decision,
          ...(note === undefined ? {} : { note }),
        });
        if (selectedThreadId !== null) await loadDetail(selectedThreadId);
        await loadPermissions();
      } catch (error) {
        setLoadError(describe(error));
      }
    },
    [api, loadDetail, loadPermissions, selectedThreadId, setLoadError],
  );

  const restoreCheckpoint = useCallback(
    async (checkpointId: string) => {
      if (selectedThreadId === null) return;
      try {
        await api.restoreCheckpoint(selectedThreadId, checkpointId);
        await loadDetail(selectedThreadId);
      } catch (error) {
        setLoadError(describe(error));
      }
    },
    [api, loadDetail, selectedThreadId, setLoadError],
  );

  const unlockToken = useCallback(
    (token: string) => {
      api.setControlToken(token);
      ws.updateToken(token);
    },
    [api, ws],
  );

  return useMemo(
    () => ({
      addProject,
      updateProject,
      deleteProject,
      createThread,
      deleteThread,
      send,
      interrupt,
      cancelSubtask,
      accept,
      decidePermission,
      restoreCheckpoint,
      unlockToken,
    }),
    [
      addProject,
      updateProject,
      deleteProject,
      createThread,
      deleteThread,
      send,
      interrupt,
      cancelSubtask,
      accept,
      decidePermission,
      restoreCheckpoint,
      unlockToken,
    ],
  );
}
