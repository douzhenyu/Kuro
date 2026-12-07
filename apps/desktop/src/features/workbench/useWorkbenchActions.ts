import { useCallback, useMemo } from "react";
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
  createThread(input: CreateThreadInput): Promise<void>;
  deleteThread(threadId: string): Promise<void>;
  send(input: ComposerSendInput): Promise<void>;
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
    clearSelection,
    setLoadError,
    setState,
  } = session;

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
    async (input: CreateThreadInput) => {
      try {
        const thread = await api.createThread(input);
        setState((current) =>
          hydrateProjectsAndThreads(current, current.projects, [
            ...Object.values(current.threads),
            thread,
          ]),
        );
        selectThread(thread.id);
      } catch (error) {
        setLoadError(describe(error));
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
      try {
        await api.deleteProject(projectId);
        const remaining = Object.values(session.state.threads).filter(
          (thread) => thread.projectId === projectId,
        );
        if (
          selectedThreadId !== null &&
          remaining.some((thread) => thread.id === selectedThreadId)
        ) {
          clearSelection();
        }
        setState((current) =>
          hydrateProjectsAndThreads(
            current,
            current.projects.filter((project) => project.id !== projectId),
            Object.values(current.threads).filter(
              (thread) => thread.projectId !== projectId,
            ),
          ),
        );
        await loadSnapshot();
      } catch (error) {
        setLoadError(describe(error));
      }
    },
    [
      api,
      clearSelection,
      loadSnapshot,
      selectedThreadId,
      session.state.threads,
      setLoadError,
      setState,
    ],
  );

  const deleteThread = useCallback(
    async (threadId: string) => {
      try {
        await api.deleteThread(threadId);
        if (selectedThreadId === threadId) clearSelection();
        await loadSnapshot();
      } catch (error) {
        setLoadError(describe(error));
      }
    },
    [api, clearSelection, loadSnapshot, selectedThreadId, setLoadError],
  );

  const send = useCallback(
    async (input: ComposerSendInput) => {
      if (selectedThread === null) return;
      try {
        const changed =
          input.harnessId !== selectedThread.harnessId ||
          input.model !== selectedThread.model ||
          input.permissionMode !== selectedThread.permissionMode;
        if (changed) {
          await api.updateThreadConfig(selectedThread.id, {
            harnessId: input.harnessId,
            model: input.model,
            permissionMode: input.permissionMode,
          });
        }
        await api.sendMessage(selectedThread.id, {
          message: input.message,
          mode: input.mode,
        });
        await loadDetail(selectedThread.id);
      } catch (error) {
        setLoadError(describe(error));
      }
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
