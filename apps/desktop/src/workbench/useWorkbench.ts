import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MissionEvent, ProjectBinding } from "@kuro/core";
import { isTerminalMissionState } from "@kuro/core";
import { KuroApiError, type KuroApiClient } from "../lib/api";
import { describeWorkbenchError } from "./errors";
import {
  isSignificantEvent,
  reconnectDelay,
  STREAM_MAX_RECONNECT_ATTEMPTS,
} from "./missionStream";
import type {
  WorkbenchActions,
  WorkbenchController,
  WorkbenchNoticeTone,
  WorkbenchState,
} from "./types";

const EMPTY_STATE: WorkbenchState = {
  status: "loading",
  error: null,
  assets: {
    agents: [],
    squads: [],
    harnesses: [],
    projects: [],
    missions: [],
    homeRepoPath: null,
    connected: false,
  },
  selectedProjectId: null,
  selectedMissionId: null,
  loadedMissionId: null,
  mission: null,
  liveEvents: [],
  projectOverlaps: [],
  tokenUsage: null,
  snapshots: [],
  brief: null,
  acceptance: null,
  integrationDiff: null,
  pending: null,
  notice: null,
  newProjectOpen: false,
  controlTokenRequired: false,
  lastAcceptance: null,
};

const MISSION_SCOPED_RESET = {
  loadedMissionId: null,
  mission: null,
  liveEvents: [],
  tokenUsage: null,
  snapshots: [],
  brief: null,
  acceptance: null,
  integrationDiff: null,
  lastAcceptance: null,
} as const;

interface StreamHandle {
  missionId: string;
  lastSequence: number;
  closed: boolean;
  terminal: boolean;
  close: () => void;
}

interface StreamControl {
  open(missionId: string, after: number): void;
  ensure(missionId: string): void;
  close(): void;
}

/** How often project-level overlap advisories refresh while siblings are active. */
const OVERLAP_POLL_MS = 4_000;

/**
 * The Workbench's only stateful module: it loads live Daemon assets, keeps the
 * ONE selected Mission in sync with its SSE stream, and exposes every human
 * action as an awaitable call bound to an explicit Mission id.
 *
 * Mission state is never mutated across a switch: the selection change clears
 * every Mission-scoped field synchronously, in-flight reads are aborted and
 * epoch-guarded, and a pending refresh timer for the previous Mission is
 * cancelled. A dropped SSE stream reconnects with bounded backoff from the last
 * sequence it saw.
 */
export function useWorkbench(api: KuroApiClient): WorkbenchController {
  const [state, setState] = useState<WorkbenchState>(EMPTY_STATE);
  const stateRef = useRef(state);
  stateRef.current = state;

  const mountedRef = useRef(true);
  const activeMissionIdRef = useRef<string | null>(null);
  const activeProjectIdRef = useRef<string | null>(null);
  const missionEpochRef = useRef(0);
  const missionAbortRef = useRef<AbortController | null>(null);
  const overlapsEpochRef = useRef(0);
  const overlapsAbortRef = useRef<AbortController | null>(null);
  const refreshTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const noticeIdRef = useRef(0);
  const lastSequenceRef = useRef(0);
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const streamEpochRef = useRef(0);
  const streamRef = useRef<StreamHandle | null>(null);
  const turnInFlightRef = useRef(false);
  const retryRef = useRef<{
    label: string;
    work: () => Promise<void>;
  } | null>(null);
  const streamControlRef = useRef<StreamControl>({
    open() {},
    ensure() {},
    close() {},
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      streamControlRef.current.close();
      missionAbortRef.current?.abort();
      overlapsAbortRef.current?.abort();
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
      }
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const notify = useCallback((tone: WorkbenchNoticeTone, text: string) => {
    noticeIdRef.current += 1;
    const id = noticeIdRef.current;
    setState((current) => ({ ...current, notice: { id, tone, text } }));
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setState((current) =>
        current.notice?.id === id ? { ...current, notice: null } : current,
      );
    }, 5_500);
  }, []);

  const loadOverlaps = useCallback(
    async (projectId: string | null) => {
      overlapsAbortRef.current?.abort();
      if (projectId === null || activeProjectIdRef.current !== projectId) {
        setState((current) => ({ ...current, projectOverlaps: [] }));
        return;
      }
      const epoch = ++overlapsEpochRef.current;
      const controller = new AbortController();
      overlapsAbortRef.current = controller;
      try {
        const overlaps = await api.getProjectFileOverlaps(
          projectId,
          controller.signal,
        );
        if (
          !mountedRef.current ||
          epoch !== overlapsEpochRef.current ||
          activeProjectIdRef.current !== projectId
        ) {
          return;
        }
        setState((current) => ({
          ...current,
          projectOverlaps: overlaps.overlaps,
        }));
      } catch {
        // An overlap advisory is best-effort: never blank the Workbench for it.
      }
    },
    [api],
  );

  const loadMission = useCallback(
    async (missionId: string, options: { silent?: boolean } = {}) => {
      if (activeMissionIdRef.current !== missionId) return;
      missionAbortRef.current?.abort();
      const controller = new AbortController();
      missionAbortRef.current = controller;
      const epoch = ++missionEpochRef.current;
      const isCurrent = (): boolean =>
        mountedRef.current &&
        !controller.signal.aborted &&
        activeMissionIdRef.current === missionId &&
        missionEpochRef.current === epoch;
      try {
        const detail = await api.getMission(missionId, controller.signal);
        if (!isCurrent()) return;
        const acceptance = await api
          .getMissionAcceptance(missionId, controller.signal)
          .catch(() => null);
        if (!isCurrent()) return;
        const integrationDiff =
          acceptance !== null && acceptance.integrationState === "merged"
            ? await api
                .getMissionIntegrationDiff(missionId, controller.signal)
                .catch(() => null)
            : null;
        if (!isCurrent()) return;
        setState((current) => ({
          ...current,
          mission: detail,
          acceptance,
          integrationDiff,
          loadedMissionId: missionId,
          error: null,
        }));
        await loadOverlaps(detail.mission.projectId);
      } catch (error) {
        if (!isCurrent()) return;
        if (!options.silent) {
          setState((current) => ({
            ...current,
            error: describeWorkbenchError(error),
          }));
        }
      }
    },
    [api, loadOverlaps],
  );

  const scheduleMissionRefresh = useCallback(
    (missionId: string) => {
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
      }
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null;
        if (activeMissionIdRef.current !== missionId) return;
        void loadMission(missionId, { silent: true });
      }, 90);
    },
    [loadMission],
  );

  // ---------------------------------------------------------------------------
  // Mission event stream: live deltas, bounded reconnect, explicit epochs.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const closeTimer = (): void => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };

    const closeStream = (): void => {
      streamEpochRef.current += 1;
      streamRef.current?.close();
      streamRef.current = null;
      closeTimer();
    };

    const openStream = (missionId: string, after: number): void => {
      if (activeMissionIdRef.current !== missionId) return;
      streamRef.current?.close();
      streamRef.current = null;
      closeTimer();
      const epoch = ++streamEpochRef.current;
      const handle: StreamHandle = {
        missionId,
        lastSequence: after,
        closed: false,
        terminal: false,
        close: () => {},
      };
      streamRef.current = handle;
      lastSequenceRef.current = after;
      const isCurrent = (): boolean =>
        streamEpochRef.current === epoch &&
        streamRef.current === handle &&
        activeMissionIdRef.current === missionId;

      const scheduleReconnect = (): void => {
        if (!isCurrent() || activeMissionIdRef.current !== missionId) return;
        const attempt = reconnectAttemptsRef.current;
        if (attempt >= STREAM_MAX_RECONNECT_ATTEMPTS) {
          setState((current) => ({
            ...current,
            error: "Mission 事件流已断开，请手动刷新重试。",
          }));
          return;
        }
        reconnectAttemptsRef.current = attempt + 1;
        closeTimer();
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null;
          openStream(missionId, lastSequenceRef.current);
        }, reconnectDelay(attempt));
      };

      handle.close = api.streamMissionEvents(missionId, {
        after,
        onEvent: (event: MissionEvent) => {
          if (!isCurrent()) return;
          reconnectAttemptsRef.current = 0;
          if (event.sequence > lastSequenceRef.current) {
            lastSequenceRef.current = event.sequence;
            handle.lastSequence = event.sequence;
          }
          setState((current) => {
            if (current.liveEvents.some((known) => known.id === event.id)) {
              return current;
            }
            return { ...current, liveEvents: [...current.liveEvents, event] };
          });
          if (isSignificantEvent(event)) scheduleMissionRefresh(missionId);
        },
        onError: (error) => {
          if (!isCurrent()) return;
          handle.closed = true;
          setState((current) => ({
            ...current,
            error: `Mission 事件流中断：${describeWorkbenchError(error)}`,
          }));
          scheduleReconnect();
        },
        onClose: (reason) => {
          if (!isCurrent()) return;
          handle.closed = true;
          if (reason === "terminal") {
            handle.terminal = true;
            // A follow-up turn on a finished Mission re-opens the stream; a
            // normal terminal close must not reconnect forever.
            if (turnInFlightRef.current) scheduleReconnect();
            return;
          }
          scheduleReconnect();
        },
      });
    };

    const ensure = (missionId: string): void => {
      if (activeMissionIdRef.current !== missionId) return;
      const current = streamRef.current;
      if (current?.missionId === missionId && !current.closed) return;
      reconnectAttemptsRef.current = 0;
      openStream(missionId, lastSequenceRef.current);
    };

    streamControlRef.current = { open: openStream, ensure, close: closeStream };
    return () => {
      closeStream();
      streamControlRef.current = { open() {}, ensure() {}, close() {} };
    };
  }, [api, scheduleMissionRefresh]);

  // A selected Mission owns exactly one live stream for its whole lifetime.
  useEffect(() => {
    const missionId = state.selectedMissionId;
    streamControlRef.current.close();
    lastSequenceRef.current = 0;
    reconnectAttemptsRef.current = 0;
    if (missionId === null) return;
    void loadMission(missionId);
    streamControlRef.current.open(missionId, 0);
    return () => streamControlRef.current.close();
  }, [state.selectedMissionId, loadMission]);

  const refresh = useCallback(async () => {
    try {
      const [health, agents, squads, harnesses, projects, missions] =
        await Promise.all([
          api.getHealth().catch(() => null),
          api.listAgents(),
          api.listSquads(),
          api.listHarnesses(),
          api.listProjects(),
          api.listMissions(),
        ]);
      if (!mountedRef.current) return;
      const projectId =
        stateRef.current.selectedProjectId !== null &&
        projects.some(
          (project) => project.id === stateRef.current.selectedProjectId,
        )
          ? stateRef.current.selectedProjectId
          : (projects[0]?.id ?? null);
      const missionId =
        stateRef.current.selectedMissionId !== null &&
        missions.some(
          (mission) => mission.id === stateRef.current.selectedMissionId,
        )
          ? stateRef.current.selectedMissionId
          : null;
      activeProjectIdRef.current = projectId;
      if (missionId !== stateRef.current.selectedMissionId) {
        activeMissionIdRef.current = missionId;
      }
      setState((current) => ({
        ...current,
        status: "ready",
        error: null,
        assets: {
          agents,
          squads,
          harnesses,
          projects,
          missions,
          homeRepoPath: health?.homeRepoPath ?? null,
          connected: health !== null,
        },
        selectedProjectId: projectId,
        selectedMissionId: missionId,
        ...(missionId === null ? MISSION_SCOPED_RESET : {}),
      }));
      await loadOverlaps(projectId);
      if (missionId !== null) {
        await loadMission(missionId, { silent: true });
        streamControlRef.current.ensure(missionId);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setState((current) => ({
        ...current,
        status: current.assets.projects.length > 0 ? "ready" : "error",
        error: describeWorkbenchError(error),
      }));
    }
  }, [api, loadMission, loadOverlaps]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Project-level overlap advisories must stay fresh when a SIBLING Mission in
  // the same Project moves, so poll them while concurrent Missions are active.
  useEffect(() => {
    const projectId = state.selectedProjectId;
    if (projectId === null) return;
    const activeMissions = state.assets.missions.filter(
      (mission) =>
        mission.projectId === projectId && !isTerminalMissionState(mission.state),
    );
    if (activeMissions.length < 2) return;
    const timer = window.setInterval(() => {
      if (activeProjectIdRef.current !== projectId) return;
      void loadOverlaps(projectId);
    }, OVERLAP_POLL_MS);
    return () => window.clearInterval(timer);
  }, [state.selectedProjectId, state.assets.missions, loadOverlaps]);

  const run = useCallback(
    async (label: string, work: () => Promise<void>) => {
      setState((current) => ({ ...current, pending: label, error: null }));
      try {
        await work();
        if (mountedRef.current) {
          setState((current) => ({ ...current, pending: null }));
        }
      } catch (error) {
        if (!mountedRef.current) return;
        // A control call without a session token asks the human to unlock it
        // in memory; the failed action is retried once the token is present.
        if (error instanceof KuroApiError && error.code === "unauthorized") {
          retryRef.current = { label, work };
          setState((current) => ({
            ...current,
            pending: null,
            controlTokenRequired: true,
          }));
          return;
        }
        const message = describeWorkbenchError(error);
        setState((current) => ({
          ...current,
          pending: null,
          error: message,
        }));
        notify("error", message);
      }
    },
    [notify],
  );

  const isDisplayedMission = useCallback(
    (missionId: string): boolean =>
      activeMissionIdRef.current === missionId &&
      stateRef.current.loadedMissionId === missionId,
    [],
  );

  const actions = useMemo<WorkbenchActions>(() => {
    return {
      refresh,
      openNewProject() {
        setState((current) => ({ ...current, newProjectOpen: true }));
      },
      closeNewProject() {
        setState((current) => ({ ...current, newProjectOpen: false }));
      },
      async selectProject(projectId) {
        activeProjectIdRef.current = projectId;
        activeMissionIdRef.current = null;
        streamControlRef.current.close();
        missionAbortRef.current?.abort();
        if (refreshTimerRef.current !== null) {
          window.clearTimeout(refreshTimerRef.current);
          refreshTimerRef.current = null;
        }
        retryRef.current = null;
        setState((current) => ({
          ...current,
          selectedProjectId: projectId,
          selectedMissionId: null,
          ...MISSION_SCOPED_RESET,
          controlTokenRequired: false,
          error: null,
        }));
        await loadOverlaps(projectId);
      },
      async selectMission(missionId) {
        if (activeMissionIdRef.current === missionId) return;
        activeMissionIdRef.current = missionId;
        streamControlRef.current.close();
        missionAbortRef.current?.abort();
        if (refreshTimerRef.current !== null) {
          window.clearTimeout(refreshTimerRef.current);
          refreshTimerRef.current = null;
        }
        lastSequenceRef.current = 0;
        reconnectAttemptsRef.current = 0;
        retryRef.current = null;
        setState((current) => ({
          ...current,
          selectedMissionId: missionId,
          ...MISSION_SCOPED_RESET,
          controlTokenRequired: false,
          error: null,
        }));
      },
      async unlockControlToken(token) {
        api.setControlToken(token);
        setState((current) => ({
          ...current,
          controlTokenRequired: false,
        }));
        const retry = retryRef.current;
        retryRef.current = null;
        if (retry !== null) await run(retry.label, retry.work);
      },
      dismissControlTokenPrompt() {
        retryRef.current = null;
        setState((current) => ({
          ...current,
          controlTokenRequired: false,
        }));
      },
      clearNotice() {
        setState((current) => ({ ...current, notice: null }));
      },
      async registerProject(input) {
        let project: ProjectBinding | null = null;
        await run("正在登记 Project", async () => {
          project = await api.registerProject({
            name: input.name,
            path: input.path,
            ...(input.mode === "squad"
              ? { squadId: input.squadId }
              : { agentId: input.agentId }),
            ...(input.setupHook !== undefined && input.setupHook !== ""
              ? { setupHook: input.setupHook }
              : {}),
          });
          await refresh();
          if (project !== null) {
            activeProjectIdRef.current = project.id;
            activeMissionIdRef.current = null;
            setState((current) => ({
              ...current,
              selectedProjectId: project?.id ?? current.selectedProjectId,
              selectedMissionId: null,
              ...MISSION_SCOPED_RESET,
            }));
          }
          notify("success", `Project「${input.name}」已登记`);
        });
        return project;
      },
      async rebindProject(projectId, input) {
        await run("正在切换绑定", async () => {
          await api.updateProjectBinding(projectId, {
            ...(input.mode === "squad"
              ? { squadId: input.squadId }
              : { agentId: input.agentId }),
            ...(input.setupHook !== undefined
              ? { setupHook: input.setupHook === "" ? null : input.setupHook }
              : {}),
          });
          await refresh();
          notify(
            "success",
            input.mode === "squad"
              ? "Project 已切换到 Squad 模式"
              : "Project 已切换到 Solo 模式",
          );
        });
      },
      async startMission(projectId, objective) {
        await run("正在启动 Mission", async () => {
          const mission = await api.startMission({ projectId, objective });
          await refresh();
          activeProjectIdRef.current = projectId;
          activeMissionIdRef.current = mission.id;
          setState((current) => ({
            ...current,
            selectedProjectId: projectId,
            selectedMissionId: mission.id,
            ...MISSION_SCOPED_RESET,
          }));
        });
      },
      async approvePlan(missionId, note) {
        if (!isDisplayedMission(missionId)) return;
        streamControlRef.current.ensure(missionId);
        await run("正在批准 Dispatch Plan", async () => {
          await api.approveMissionPlan(missionId, note ? { note } : {});
          if (activeMissionIdRef.current !== missionId) return;
          await loadMission(missionId, { silent: true });
          streamControlRef.current.ensure(missionId);
          notify("success", "Dispatch Plan 已批准，Worker Run 即将开始");
        });
      },
      async rejectPlan(missionId, reason) {
        if (!isDisplayedMission(missionId)) return;
        streamControlRef.current.ensure(missionId);
        await run("正在拒绝 Dispatch Plan", async () => {
          await api.rejectMissionPlan(missionId, reason ? { reason } : {});
          if (activeMissionIdRef.current !== missionId) return;
          await loadMission(missionId, { silent: true });
          streamControlRef.current.ensure(missionId);
          notify("info", "已拒绝 Dispatch Plan，Leader 将重新规划");
        });
      },
      async decidePermission(missionId, requestId, decision, note) {
        if (!isDisplayedMission(missionId)) return;
        await run("正在提交权限决定", async () => {
          await api.decidePermission(missionId, requestId, {
            decision,
            ...(note ? { note } : {}),
          });
          if (activeMissionIdRef.current !== missionId) return;
          await loadMission(missionId, { silent: true });
          notify(
            decision === "allow" ? "success" : "info",
            decision === "allow" ? "已授权该危险操作" : "已拒绝该危险操作",
          );
        });
      },
      async pauseWorkerRun(missionId, workerRunId) {
        if (!isDisplayedMission(missionId)) return;
        await run("正在暂停 Worker Run", async () => {
          const result = await api.controlWorkerRun(missionId, workerRunId, {
            action: "pause",
          });
          if (activeMissionIdRef.current !== missionId) return;
          await loadMission(missionId, { silent: true });
          notify(
            result.applied ? "info" : "warning",
            result.applied
              ? `Worker Run 已在安全点暂停${result.checkpointCommit ? "且产出已保留在 checkpoint" : ""}，可让 Leader 继续该 Task 或直接取消`
              : "Worker Run 已结束，无需暂停",
          );
        });
      },
      async cancelWorkerRun(missionId, workerRunId) {
        if (!isDisplayedMission(missionId)) return;
        await run("正在取消 Worker Run", async () => {
          const result = await api.controlWorkerRun(missionId, workerRunId, {
            action: "cancel",
          });
          if (activeMissionIdRef.current !== missionId) return;
          await loadMission(missionId, { silent: true });
          notify(
            result.applied ? "warning" : "info",
            result.applied ? "Worker Run 已取消" : "Worker Run 已结束",
          );
        });
      },
      async interjectWorkerRun(missionId, workerRunId, message) {
        if (!isDisplayedMission(missionId)) return;
        await run("正在插入指令", async () => {
          const result = await api.interjectWorkerRun(
            missionId,
            workerRunId,
            message,
          );
          if (activeMissionIdRef.current !== missionId) return;
          await loadMission(missionId, { silent: true });
          notify(
            "success",
            result.deliveredLive
              ? "指令已实时送达 Worker Run"
              : result.followUpWorkerRunId !== null
                ? "该 Harness 不支持实时插话，已按能力降级为后续 Worker Run"
                : "指令已记录并同步给 Leader Session",
          );
        });
      },
      async loadTokenUsage(missionId) {
        if (!isDisplayedMission(missionId)) return;
        try {
          const usage = await api.getMissionTokenUsage(missionId);
          if (
            !mountedRef.current ||
            activeMissionIdRef.current !== missionId
          ) {
            return;
          }
          setState((current) => ({ ...current, tokenUsage: usage }));
        } catch (error) {
          notify("error", describeWorkbenchError(error));
        }
      },
      async loadSnapshots(missionId) {
        if (!isDisplayedMission(missionId)) return;
        try {
          const [snapshots, brief] = await Promise.all([
            api.listContextSnapshots(missionId),
            api.getMissionBrief(missionId),
          ]);
          if (
            !mountedRef.current ||
            activeMissionIdRef.current !== missionId
          ) {
            return;
          }
          setState((current) => ({ ...current, snapshots, brief }));
        } catch (error) {
          notify("error", describeWorkbenchError(error));
        }
      },
      async followUp(missionId, message) {
        if (!isDisplayedMission(missionId)) return;
        // Attach the stream BEFORE the turn starts so its deltas arrive live,
        // including on a Mission whose previous stream had already closed.
        turnInFlightRef.current = true;
        streamControlRef.current.ensure(missionId);
        await run("正在发送后续指令", async () => {
          try {
            await api.followUpMission(missionId, { message });
          } finally {
            turnInFlightRef.current = false;
          }
          if (activeMissionIdRef.current !== missionId) return;
          await loadMission(missionId, { silent: true });
          streamControlRef.current.ensure(missionId);
          notify("success", "后续指令已送达 Leader Session");
        });
      },
      async polish(missionId, message) {
        if (!isDisplayedMission(missionId)) return;
        turnInFlightRef.current = true;
        streamControlRef.current.ensure(missionId);
        await run("正在请求继续打磨", async () => {
          try {
            await api.polishMission(missionId, { message });
          } finally {
            turnInFlightRef.current = false;
          }
          if (activeMissionIdRef.current !== missionId) return;
          await loadMission(missionId, { silent: true });
          streamControlRef.current.ensure(missionId);
          notify("success", "已请求在 Mission 内继续打磨");
        });
      },
      async accept(missionId, strategy) {
        if (!isDisplayedMission(missionId)) return;
        const label =
          strategy === "merge"
            ? "正在合并 Integration Branch"
            : strategy === "keep_branch"
              ? "正在保留分支"
              : "正在准备 PR 交接";
        await run(label, async () => {
          const result =
            strategy === "merge"
              ? await api.mergeMission(missionId)
              : strategy === "keep_branch"
                ? await api.keepMissionBranch(missionId)
                : await api.handoffMissionPullRequest(missionId);
          if (activeMissionIdRef.current !== missionId) return;
          setState((current) => ({ ...current, lastAcceptance: result }));
          await refresh();
          if (activeMissionIdRef.current !== missionId) return;
          await loadMission(missionId, { silent: true });
          notify(
            "success",
            strategy === "merge"
              ? `已合并到 ${result.acceptance.primaryBranch ?? "主分支"}`
              : strategy === "keep_branch"
                ? `已保留分支 ${result.acceptance.branch}`
                : result.pullRequest === null
                  ? "PR 交接已准备完成"
                  : `PR 交接：${result.pullRequest.headBranch} → ${result.pullRequest.baseBranch}${
                      result.pullRequest.manual
                        ? "（无远端推送，请在托管平台手动创建 PR）"
                        : ""
                    }`,
          );
        });
      },
      async openExternally(missionId, target) {
        if (!isDisplayedMission(missionId)) return;
        await run("正在打开 Integration worktree", async () => {
          const result = await api.openMissionExternally(missionId, target);
          notify(
            "success",
            `已在${target === "editor" ? "编辑器" : "终端"}打开 ${result.path}`,
          );
        });
      },
    };
  }, [
    api,
    isDisplayedMission,
    loadMission,
    loadOverlaps,
    notify,
    refresh,
    run,
  ]);

  return { state, actions };
}
