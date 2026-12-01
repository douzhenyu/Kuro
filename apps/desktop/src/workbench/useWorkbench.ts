import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  MissionAcceptanceResult,
  MissionIntegrationRecord,
  ProjectBinding,
} from "@kuro/core";
import { KuroApiError, type KuroApiClient } from "../lib/api";
import { describeWorkbenchError } from "./errors";
import { createMissionEventStream } from "./missionEventStream";
import { inspectPatch } from "./patchInspection";
import { useProjectPolling } from "./useProjectPolling";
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
  integrationDiffError: null,
  pending: null,
  notice: null,
  newProjectOpen: false,
  controlTokenRequired: false,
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
  integrationDiffError: null,
} as const;

/** How often project-level overlap advisories refresh while siblings are active. */
const OVERLAP_POLL_MS = 4_000;

/** The Daemon call and label for one acceptance strategy. */
function acceptanceRequest(
  api: KuroApiClient,
  missionId: string,
  strategy: "merge" | "keep_branch" | "pr_handoff",
  integration: MissionIntegrationRecord | null,
): [label: string, request: () => Promise<MissionAcceptanceResult>] {
  const pinned =
    integration !== null
      ? { expectedHeadCommit: integration.headCommit }
      : {};
  if (strategy === "merge") {
    return [
      "正在合并 Integration Branch",
      () => api.mergeMission(missionId, pinned),
    ];
  }
  if (strategy === "keep_branch") {
    return [
      "正在保留分支",
      () => api.keepMissionBranch(missionId, pinned),
    ];
  }
  return [
    "正在准备 PR 交接",
    () => api.handoffMissionPullRequest(missionId, pinned),
  ];
}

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
  /**
   * Increments whenever what the Workbench displays could change identity.
   * An asynchronous 401 from a previous selection must never open an unlock
   * prompt (or retry an action) for a Mission the human has since left.
   */
  const selectionEpochRef = useRef(0);
  const missionEpochRef = useRef(0);
  const missionAbortRef = useRef<AbortController | null>(null);
  const overlapsEpochRef = useRef(0);
  const overlapsAbortRef = useRef<AbortController | null>(null);
  const refreshTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const noticeIdRef = useRef(0);
  const turnInFlightRef = useRef(false);
  const retryRef = useRef<{
    label: string;
    work: () => Promise<void>;
    missionId: string | null;
    selectionEpoch: number;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      streamController.close();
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
        let integrationDiff = null;
        let integrationDiffError: string | null = null;
        if (acceptance !== null && acceptance.integrationState === "merged") {
          try {
            integrationDiff = await api.getMissionIntegrationDiff(
              missionId,
              controller.signal,
            );
          } catch (error) {
            if (!isCurrent()) return;
            integrationDiffError = describeWorkbenchError(error);
          }
        }
        if (!isCurrent()) return;
        setState((current) => ({
          ...current,
          mission: detail,
          acceptance,
          integrationDiff,
          integrationDiffError,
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
  // Mission event stream: live deltas, bounded reconnect, clean-close handling.
  // ---------------------------------------------------------------------------
  const streamController = useMemo(
    () =>
      createMissionEventStream({
        api,
        isMissionActive: (missionId) =>
          activeMissionIdRef.current === missionId,
        isTurnInFlight: () => turnInFlightRef.current,
        onEvent: (event) => {
          setState((current) => {
            if (current.liveEvents.some((known) => known.id === event.id)) {
              return current;
            }
            return { ...current, liveEvents: [...current.liveEvents, event] };
          });
        },
        onSignificantEvent: (missionId) => scheduleMissionRefresh(missionId),
        onError: (message) =>
          setState((current) => ({ ...current, error: message })),
        onRecovered: () =>
          setState((current) =>
            current.error !== null &&
            current.error.startsWith("Mission 事件流")
              ? { ...current, error: null }
              : current,
          ),
      }),
    [api, scheduleMissionRefresh],
  );

  // A selected Mission owns exactly one live stream for its whole lifetime.
  useEffect(() => {
    const missionId = state.selectedMissionId;
    streamController.close();
    if (missionId === null) return;
    void loadMission(missionId);
    streamController.open(missionId, 0);
    return () => streamController.close();
  }, [state.selectedMissionId, loadMission, streamController]);

  useEffect(() => () => streamController.close(), [streamController]);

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
        streamController.ensure(missionId);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setState((current) => ({
        ...current,
        status: current.assets.projects.length > 0 ? "ready" : "error",
        error: describeWorkbenchError(error),
      }));
    }
  }, [api, loadMission, loadOverlaps, streamController]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // A Project's Mission list and overlap advisories must stay fresh even when a
  // concurrent Mission is created from another tab/CLI, so poll both while a
  // Project is open instead of trusting the mount-time cache.
  const pollProject = useCallback(
    async (projectId: string) => {
      if (activeProjectIdRef.current !== projectId) return;
      const missions = await api
        .listMissions(projectId)
        .catch(() => null);
      if (
        !mountedRef.current ||
        activeProjectIdRef.current !== projectId ||
        missions === null
      ) {
        return;
      }
      setState((current) => {
        const others = current.assets.missions.filter(
          (mission) => mission.projectId !== projectId,
        );
        return {
          ...current,
          assets: {
            ...current.assets,
            missions: [...missions, ...others].sort((left, right) =>
              right.updatedAt.localeCompare(left.updatedAt),
            ),
          },
        };
      });
      await loadOverlaps(projectId);
    },
    [api, loadOverlaps],
  );

  useProjectPolling(state.selectedProjectId, pollProject, OVERLAP_POLL_MS);

  const run = useCallback(
    async (label: string, work: () => Promise<void>) => {
      const missionId = activeMissionIdRef.current;
      const selectionEpoch = selectionEpochRef.current;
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
          // A LATE 401 for a Mission the human already left is ignored: it must
          // neither open the unlock prompt nor ever retry that action.
          if (
            activeMissionIdRef.current !== missionId ||
            selectionEpochRef.current !== selectionEpoch
          ) {
            setState((current) => ({ ...current, pending: null }));
            return;
          }
          retryRef.current = { label, work, missionId, selectionEpoch };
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
        selectionEpochRef.current += 1;
        activeProjectIdRef.current = projectId;
        activeMissionIdRef.current = null;
        streamController.close();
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
        selectionEpochRef.current += 1;
        activeMissionIdRef.current = missionId;
        streamController.close();
        missionAbortRef.current?.abort();
        if (refreshTimerRef.current !== null) {
          window.clearTimeout(refreshTimerRef.current);
          refreshTimerRef.current = null;
        }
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
        const retry = retryRef.current;
        retryRef.current = null;
        setState((current) => ({
          ...current,
          controlTokenRequired: false,
        }));
        if (retry === null) return;
        // The stored action belongs to the selection that produced the 401. If
        // the human moved on, keep the token but never replay it elsewhere.
        if (
          activeMissionIdRef.current !== retry.missionId ||
          selectionEpochRef.current !== retry.selectionEpoch
        ) {
          return;
        }
        await run(retry.label, retry.work);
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
            selectionEpochRef.current += 1;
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
          selectionEpochRef.current += 1;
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
        streamController.ensure(missionId);
        await run("正在批准 Dispatch Plan", async () => {
          await api.approveMissionPlan(missionId, note ? { note } : {});
          if (activeMissionIdRef.current !== missionId) return;
          await loadMission(missionId, { silent: true });
          streamController.ensure(missionId);
          notify("success", "Dispatch Plan 已批准，Worker Run 即将开始");
        });
      },
      async rejectPlan(missionId, reason) {
        if (!isDisplayedMission(missionId)) return;
        streamController.ensure(missionId);
        await run("正在拒绝 Dispatch Plan", async () => {
          await api.rejectMissionPlan(missionId, reason ? { reason } : {});
          if (activeMissionIdRef.current !== missionId) return;
          await loadMission(missionId, { silent: true });
          streamController.ensure(missionId);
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
        streamController.ensure(missionId);
        await run("正在发送后续指令", async () => {
          try {
            await api.followUpMission(missionId, { message });
          } finally {
            turnInFlightRef.current = false;
          }
          if (activeMissionIdRef.current !== missionId) return;
          await loadMission(missionId, { silent: true });
          streamController.ensure(missionId);
          notify("success", "后续指令已送达 Leader Session");
        });
      },
      async polish(missionId, message) {
        if (!isDisplayedMission(missionId)) return;
        turnInFlightRef.current = true;
        streamController.ensure(missionId);
        await run("正在请求继续打磨", async () => {
          try {
            await api.polishMission(missionId, { message });
          } finally {
            turnInFlightRef.current = false;
          }
          if (activeMissionIdRef.current !== missionId) return;
          await loadMission(missionId, { silent: true });
          streamController.ensure(missionId);
          notify("success", "已请求在 Mission 内继续打磨");
        });
      },
      async accept(missionId, strategy) {
        if (!isDisplayedMission(missionId)) return;
        const integration = stateRef.current.mission?.integration ?? null;
        const diff = stateRef.current.integrationDiff;
        const diffError = stateRef.current.integrationDiffError;
        if (integration === null || integration.state !== "merged") return;
        // Acceptance is only offered against a COMPLETE diff the human actually
        // loaded and that matches the recorded Integration HEAD.
        const inspection =
          diff !== null
            ? inspectPatch(diff.patch, integration.changedFiles)
            : null;
        if (
          diff === null ||
          diffError !== null ||
          diff.headCommit !== integration.headCommit ||
          inspection === null ||
          !inspection.ok
        ) {
          notify(
            "error",
            diffError !== null
              ? `整合 Diff 加载失败，无法验收：${diffError}`
              : inspection !== null && !inspection.ok
                ? `整合 Diff 无法完整审阅，已拒绝验收：${inspection.error}`
                : "尚未加载与当前 Integration HEAD 匹配的整合 Diff，无法验收。",
          );
          return;
        }
        const [label, request] = acceptanceRequest(
          api,
          missionId,
          strategy,
          integration,
        );
        await run(label, async () => {
          const result = await request();
          if (activeMissionIdRef.current !== missionId) return;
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
