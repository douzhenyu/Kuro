import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MissionEvent, ProjectBinding } from "@kuro/core";
import type { KuroApiClient } from "../lib/api";
import { describeWorkbenchError } from "./errors";
import { isSignificantEvent } from "./missionStream";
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
};

/**
 * The Workbench's only stateful module: it loads the live Daemon assets, keeps
 * one Mission's authoritative detail in sync with its SSE stream, and exposes
 * every human action as an awaitable call.
 *
 * The stream never edits authoritative state in place: it appends events, and a
 * significant event triggers one debounced re-read of the Mission. That keeps
 * the UI honest when the Daemon rejects an action or another client moves state.
 */
export function useWorkbench(api: KuroApiClient): WorkbenchController {
  const [state, setState] = useState<WorkbenchState>(EMPTY_STATE);
  const stateRef = useRef(state);
  stateRef.current = state;

  const liveRef = useRef<MissionEvent[]>([]);
  const streamRef = useRef<(() => void) | null>(null);
  const refreshTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const noticeIdRef = useRef(0);
  const mountedRef = useRef(true);
  const detailRequestRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      streamRef.current?.();
      streamRef.current = null;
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
      if (projectId === null) {
        setState((current) => ({ ...current, projectOverlaps: [] }));
        return;
      }
      try {
        const overlaps = await api.getProjectFileOverlaps(projectId);
        if (!mountedRef.current) return;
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
      detailRequestRef.current += 1;
      const request = detailRequestRef.current;
      try {
        const detail = await api.getMission(missionId);
        const acceptance = await api.getMissionAcceptance(missionId).catch(
          () => null,
        );
        const integrationDiff =
          acceptance !== null && acceptance.integrationState === "merged"
            ? await api.getMissionIntegrationDiff(missionId).catch(() => null)
            : null;
        if (!mountedRef.current || detailRequestRef.current !== request) return;
        setState((current) => ({
          ...current,
          mission: detail,
          acceptance,
          integrationDiff,
          status: "ready",
        }));
        await loadOverlaps(detail.mission.projectId);
      } catch (error) {
        if (!mountedRef.current || detailRequestRef.current !== request) return;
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
        void loadMission(missionId, { silent: true });
      }, 90);
    },
    [loadMission],
  );

  const subscribe = useCallback(
    (missionId: string) => {
      streamRef.current?.();
      streamRef.current = null;
      liveRef.current = [];
      setState((current) => ({ ...current, liveEvents: [] }));
      streamRef.current = api.streamMissionEvents(missionId, {
        onEvent: (event) => {
          if (!mountedRef.current) return;
          const duplicate = liveRef.current.some(
            (known) => known.id === event.id,
          );
          if (duplicate) return;
          liveRef.current = [...liveRef.current, event];
          setState((current) => ({
            ...current,
            liveEvents: liveRef.current,
          }));
          if (isSignificantEvent(event)) scheduleMissionRefresh(missionId);
        },
        onError: (error) => {
          if (!mountedRef.current) return;
          setState((current) => ({
            ...current,
            error: `Mission 事件流中断：${describeWorkbenchError(error)}`,
          }));
        },
      });
    },
    [api, scheduleMissionRefresh],
  );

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
      setState((current) => {
        const selectedProjectId =
          current.selectedProjectId !== null &&
          projects.some((project) => project.id === current.selectedProjectId)
            ? current.selectedProjectId
            : (projects[0]?.id ?? null);
        const selectedMissionId =
          current.selectedMissionId !== null &&
          missions.some((mission) => mission.id === current.selectedMissionId)
            ? current.selectedMissionId
            : null;
        return {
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
          selectedProjectId,
          selectedMissionId,
        };
      });
      const project = projects.find(
        (entry) => entry.id === stateRef.current.selectedProjectId,
      );
      await loadOverlaps(project?.id ?? projects[0]?.id ?? null);
      if (stateRef.current.selectedMissionId !== null) {
        await loadMission(stateRef.current.selectedMissionId, { silent: true });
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

  // A selected Mission owns exactly one live stream for its whole lifetime.
  useEffect(() => {
    const missionId = state.selectedMissionId;
    if (missionId === null) {
      streamRef.current?.();
      streamRef.current = null;
      liveRef.current = [];
      setState((current) => ({
        ...current,
        mission: null,
        liveEvents: [],
        acceptance: null,
        integrationDiff: null,
        tokenUsage: null,
        snapshots: [],
        brief: null,
      }));
      return;
    }
    void loadMission(missionId);
    subscribe(missionId);
    return () => {
      streamRef.current?.();
      streamRef.current = null;
    };
  }, [state.selectedMissionId, loadMission, subscribe]);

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
        const message = describeWorkbenchError(error);
        setState((current) => ({ ...current, pending: null, error: message }));
        notify("error", message);
      }
    },
    [notify],
  );

  const actions = useMemo<WorkbenchActions>(() => {
    const missionId = () => stateRef.current.selectedMissionId;

    return {
      refresh,
      openNewProject() {
        setState((current) => ({ ...current, newProjectOpen: true }));
      },
      closeNewProject() {
        setState((current) => ({ ...current, newProjectOpen: false }));
      },
      async selectProject(projectId) {
        setState((current) => ({
          ...current,
          selectedProjectId: projectId,
          selectedMissionId: null,
          mission: null,
          liveEvents: [],
          acceptance: null,
          integrationDiff: null,
          tokenUsage: null,
          snapshots: [],
        }));
        await loadOverlaps(projectId);
      },
      async selectMission(id) {
        setState((current) => ({ ...current, selectedMissionId: id }));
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
          setState((current) => ({
            ...current,
            selectedProjectId: project?.id ?? current.selectedProjectId,
            selectedMissionId: null,
          }));
          notify("success", `Project「${input.name}」已登记`);
        });
        return project;
      },
      async rebindProject(input) {
        const projectId = stateRef.current.selectedProjectId;
        if (projectId === null) return;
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
            input.mode === "squad" ? "Project 已切换到 Squad 模式" : "Project 已切换到 Solo 模式",
          );
        });
      },
      async startMission(objective) {
        const projectId = stateRef.current.selectedProjectId;
        if (projectId === null) return;
        await run("正在启动 Mission", async () => {
          const mission = await api.startMission({ projectId, objective });
          await refresh();
          setState((current) => ({
            ...current,
            selectedMissionId: mission.id,
          }));
        });
      },
      async approvePlan(note) {
        const id = missionId();
        if (id === null) return;
        await run("正在批准 Dispatch Plan", async () => {
          await api.approveMissionPlan(id, note ? { note } : {});
          await loadMission(id, { silent: true });
          notify("success", "Dispatch Plan 已批准，Worker Run 即将开始");
        });
      },
      async rejectPlan(reason) {
        const id = missionId();
        if (id === null) return;
        await run("正在拒绝 Dispatch Plan", async () => {
          await api.rejectMissionPlan(id, reason ? { reason } : {});
          await loadMission(id, { silent: true });
          notify("info", "已拒绝 Dispatch Plan，Leader 将重新规划");
        });
      },
      async decidePermission(requestId, decision, note) {
        const id = missionId();
        if (id === null) return;
        await run("正在提交权限决定", async () => {
          await api.decidePermission(id, requestId, {
            decision,
            ...(note ? { note } : {}),
          });
          await loadMission(id, { silent: true });
          notify(
            decision === "allow" ? "success" : "info",
            decision === "allow" ? "已授权该危险操作" : "已拒绝该危险操作",
          );
        });
      },
      async pauseWorkerRun(workerRunId) {
        const id = missionId();
        if (id === null) return;
        await run("正在暂停 Worker Run", async () => {
          const result = await api.controlWorkerRun(id, workerRunId, {
            action: "pause",
          });
          await loadMission(id, { silent: true });
          notify(
            result.applied ? "info" : "warning",
            result.applied
              ? `Worker Run 已在安全点暂停${result.checkpointCommit ? "且产出已保留在 checkpoint" : ""}，可让 Leader 继续该 Task 或直接取消`
              : "Worker Run 已结束，无需暂停",
          );
        });
      },
      async cancelWorkerRun(workerRunId) {
        const id = missionId();
        if (id === null) return;
        await run("正在取消 Worker Run", async () => {
          const result = await api.controlWorkerRun(id, workerRunId, {
            action: "cancel",
          });
          await loadMission(id, { silent: true });
          notify(
            result.applied ? "warning" : "info",
            result.applied ? "Worker Run 已取消" : "Worker Run 已结束",
          );
        });
      },
      async interjectWorkerRun(workerRunId, message) {
        const id = missionId();
        if (id === null) return;
        await run("正在插入指令", async () => {
          const result = await api.interjectWorkerRun(id, workerRunId, message);
          await loadMission(id, { silent: true });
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
      async loadTokenUsage() {
        const id = missionId();
        if (id === null) return;
        try {
          const usage = await api.getMissionTokenUsage(id);
          if (!mountedRef.current) return;
          setState((current) => ({ ...current, tokenUsage: usage }));
        } catch (error) {
          notify("error", describeWorkbenchError(error));
        }
      },
      async loadSnapshots() {
        const id = missionId();
        if (id === null) return;
        try {
          const [snapshots, brief] = await Promise.all([
            api.listContextSnapshots(id),
            api.getMissionBrief(id),
          ]);
          if (!mountedRef.current) return;
          setState((current) => ({ ...current, snapshots, brief }));
        } catch (error) {
          notify("error", describeWorkbenchError(error));
        }
      },
      async followUp(message) {
        const id = missionId();
        if (id === null) return;
        await run("正在发送后续指令", async () => {
          await api.followUpMission(id, { message });
          await loadMission(id, { silent: true });
          notify("success", "后续指令已送达 Leader Session");
        });
      },
      async polish(message) {
        const id = missionId();
        if (id === null) return;
        await run("正在请求继续打磨", async () => {
          await api.polishMission(id, { message });
          await loadMission(id, { silent: true });
          notify("success", "已请求在 Mission 内继续打磨");
        });
      },
      async accept(strategy) {
        const id = missionId();
        if (id === null) return;
        const label =
          strategy === "merge"
            ? "正在合并 Integration Branch"
            : strategy === "keep_branch"
              ? "正在保留分支"
              : "正在准备 PR 交接";
        await run(label, async () => {
          const result =
            strategy === "merge"
              ? await api.mergeMission(id)
              : strategy === "keep_branch"
                ? await api.keepMissionBranch(id)
                : await api.handoffMissionPullRequest(id);
          await refresh();
          await loadMission(id, { silent: true });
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
      async openExternally(target) {
        const id = missionId();
        if (id === null) return;
        await run("正在打开 Integration worktree", async () => {
          const result = await api.openMissionExternally(id, target);
          notify(
            "success",
            `已在${target === "editor" ? "编辑器" : "终端"}打开 ${result.path}`,
          );
        });
      },
    };
  }, [api, loadMission, loadOverlaps, notify, refresh, run]);

  return { state, actions };
}
