import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Wifi, WifiOff, X } from "lucide-react";
import type { KuroApiClient } from "../lib/api";
import { cn } from "../lib/cn";
import { AcceptancePanel } from "./AcceptancePanel";
import { inspectPatch } from "./patchInspection";
import { MissionComposer } from "./MissionComposer";
import { MissionHeader } from "./MissionHeader";
import { MissionInspector, type InspectorMode } from "./MissionInspectors";
import { MissionStream } from "./MissionStreamView";
import {
  buildMissionStream,
  pendingPermissionRequests,
  squadRoster,
} from "./missionStream";
import { ControlTokenPrompt } from "./ControlTokenPrompt";
import { NewProjectDialog } from "./NewProjectDialog";
import { ProjectOverview } from "./ProjectOverview";
import { EmptyState, PrimaryButton, SecondaryButton } from "./ui";
import { pendingPlan, type WorkbenchController } from "./types";
import { WorkerDrawer } from "./WorkerDrawer";

/**
 * The live Desktop Workbench (Issue #8). Every value it renders comes from the
 * local Daemon: Projects, Missions, the Leader Session stream, the Squad progress
 * card, the Worker drawer, and the Acceptance Boundary. There are no seed
 * threads, no fake replies, and no optimistic derivation of Daemon state.
 */
export function WorkbenchView({
  controller,
  api,
}: {
  controller: WorkbenchController;
  api: KuroApiClient;
}) {
  const { state, actions } = controller;
  const [inspector, setInspector] = useState<InspectorMode | null>(null);
  const [drawerWorkerRunId, setDrawerWorkerRunId] = useState<string | null>(
    null,
  );
  const streamRef = useRef<HTMLDivElement>(null);

  const project =
    state.assets.projects.find(
      (entry) => entry.id === state.selectedProjectId,
    ) ?? null;
  const missions = useMemo(
    () =>
      state.assets.missions.filter(
        (mission) => mission.projectId === state.selectedProjectId,
      ),
    [state.assets.missions, state.selectedProjectId],
  );
  const entries = useMemo(
    () => buildMissionStream(state.mission, state.liveEvents),
    [state.mission, state.liveEvents],
  );
  const runs = useMemo(
    () =>
      squadRoster(
        state.mission,
        state.assets.agents,
        state.assets.harnesses,
        state.liveEvents,
      ),
    [state.mission, state.assets.agents, state.assets.harnesses, state.liveEvents],
  );
  const missionReady =
    state.mission !== null &&
    state.selectedMissionId !== null &&
    state.loadedMissionId === state.selectedMissionId &&
    state.mission.mission.id === state.selectedMissionId;
  const displayedMissionId = missionReady ? state.mission!.mission.id : null;
  const plan = pendingPlan(state.mission);
  const permissions = pendingPermissionRequests(state.mission);
  const integrationHead = state.mission?.integration?.headCommit ?? null;
  const diffInspection = useMemo(
    () =>
      state.integrationDiff !== null
        ? inspectPatch(
            state.integrationDiff.patch,
            state.mission?.integration?.changedFiles,
          )
        : null,
    [state.integrationDiff],
  );
  const acceptanceBlockedReason =
    state.integrationDiffError !== null
      ? `整合 Diff 加载失败：${state.integrationDiffError}`
      : state.integrationDiff === null
        ? "尚未加载整合 Diff，无法验收。"
        : integrationHead === null
          ? "Integration HEAD 未知，无法验收。"
          : state.integrationDiff.headCommit !== integrationHead
            ? "整合 Diff 与当前 Integration HEAD 不一致，请重新集成并审阅。"
            : diffInspection !== null && !diffInspection.ok
              ? "整合 Diff 解析失败，无法完整审阅，验收已禁用。"
              : null;

  useEffect(() => {
    const element = streamRef.current;
    if (element !== null) {
      element.scrollTop = element.scrollHeight;
    }
  }, [entries.length, state.liveEvents.length]);

  useEffect(() => {
    // Mission-scoped panels belong to exactly one Mission; switching Missions
    // (including back to the Project overview) closes them.
    setInspector(null);
    setDrawerWorkerRunId(null);
  }, [state.selectedMissionId]);

  useEffect(() => {
    // A closed Mission cannot host an open drawer for a run it no longer shows.
    if (
      drawerWorkerRunId !== null &&
      state.mission !== null &&
      !state.mission.workerRuns.some((run) => run.id === drawerWorkerRunId)
    ) {
      setDrawerWorkerRunId(null);
    }
  }, [state.mission, drawerWorkerRunId]);

  const openInspector = (mode: InspectorMode | null): void => {
    setInspector(mode);
    if (displayedMissionId === null) return;
    if (mode === "usage") void actions.loadTokenUsage(displayedMissionId);
    if (mode === "snapshots") void actions.loadSnapshots(displayedMissionId);
  };

  const selectMission = async (missionId: string): Promise<void> => {
    setInspector(null);
    setDrawerWorkerRunId(null);
    await actions.selectMission(missionId);
  };

  const rebind = async (input: {
    mode: "solo" | "squad";
    agentId?: string;
    squadId?: string;
    setupHook?: string | null;
  }): Promise<void> => {
    if (project === null) return;
    await actions.rebindProject(project.id, input);
  };

  const topBar = (
    <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[#ECECE9] bg-white/85 px-4 backdrop-blur-md">
      <div className="flex min-w-0 items-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center rounded-[7px] bg-[#1D1D1F] text-[11px] font-semibold text-white">
          K
        </span>
        <span className="truncate text-[13px] font-semibold tracking-[-0.01em] text-[#1D1D1F]">
          Workbench
        </span>
        <span className="truncate text-[11px] text-[#86868B]">
          {project !== null ? `· ${project.name}` : ""}
        </span>
        <span
          className={cn(
            "inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
            state.assets.connected
              ? "border-[#CDEBDF] bg-[#EFFAF5] text-[#047857]"
              : "border-[#F5C6C6] bg-[#FDF2F2] text-[#B91C1C]",
          )}
        >
          {state.assets.connected ? (
            <Wifi className="h-2.5 w-2.5" />
          ) : (
            <WifiOff className="h-2.5 w-2.5" />
          )}
          {state.assets.connected ? "Daemon live" : "Daemon offline"}
        </span>
      </div>
      <div className="flex items-center gap-1.5">
        <SecondaryButton
          testId="refresh-workbench"
          onClick={() => void actions.refresh()}
        >
          刷新
        </SecondaryButton>
        <PrimaryButton
          testId="new-project"
          onClick={actions.openNewProject}
        >
          <Plus className="h-3.5 w-3.5" />
          新 Project
        </PrimaryButton>
      </div>
    </div>
  );

  return (
    <div className="relative flex h-full min-w-0 flex-1 flex-col bg-white">
      {topBar}

      {state.error !== null && (
        <div className="border-b border-[#F5C6C6] bg-[#FDF2F2] px-4 py-1.5 text-[11.5px] text-[#B91C1C]">
          {state.error}
        </div>
      )}

      {project === null ? (
        state.status === "loading" ? (
          <div className="flex h-full items-center justify-center text-[12px] text-[#9A9AA0]">
            正在连接本地 Daemon 并读取 Projects…
          </div>
        ) : (
          <EmptyState
            title="还没有登记 Project"
            hint="登记一个本地 Git 仓库，选择可复用的 Squad 或 Solo Agent，然后启动第一条 Mission。"
            action={
              <PrimaryButton onClick={actions.openNewProject}>
                登记第一个 Project
              </PrimaryButton>
            }
          />
        )
      ) : state.selectedMissionId !== null && !missionReady ? (
        <div
          data-testid="mission-loading"
          className="flex h-full items-center justify-center text-[12px] text-[#9A9AA0]"
        >
          正在载入 Mission…
        </div>
      ) : state.mission === null ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <ProjectOverview
            project={project}
            missions={missions}
            agents={state.assets.agents}
            squads={state.assets.squads}
            overlaps={state.projectOverlaps}
            pending={state.pending !== null}
            onStartMission={(objective) =>
              actions.startMission(project.id, objective)
            }
            onSelectMission={selectMission}
            onRebind={rebind}
            onNewProject={actions.openNewProject}
          />
        </div>
      ) : (
        <>
          <MissionHeader
            mission={state.mission}
            project={project}
            agents={state.assets.agents}
            harnesses={state.assets.harnesses}
            integrationBranch={
              state.acceptance?.integrationBranch ??
              state.mission.integration?.branch ??
              null
            }
            inspector={inspector}
            onSelectInspector={openInspector}
            onBackToProject={() => {
              setDrawerWorkerRunId(null);
              setInspector(null);
              void actions.selectProject(project.id);
            }}
          />
          <div
            ref={streamRef}
            data-testid="mission-scroll"
            className="min-h-0 flex-1 overflow-y-auto px-5 py-5"
          >
            <div className="mx-auto w-full max-w-[760px] space-y-4">
              {state.projectOverlaps.length > 0 && (
                <div
                  data-testid="overlap-warning"
                  className="rounded-xl border border-[#F6E3C4] bg-[#FDF7EC] px-3.5 py-2.5 text-[11.5px] text-[#8A5A12]"
                >
                  <p className="font-medium text-[#B45309]">
                    同一 Project 的并发 Mission 正在改动相同文件
                  </p>
                  <ul className="mt-1 space-y-0.5 font-mono text-[10.5px]">
                    {state.projectOverlaps.map((overlap) => (
                      <li key={overlap.path}>
                        {overlap.path} ·{" "}
                        {overlap.missionIds
                          .map(
                            (missionId) =>
                              missions.find((mission) => mission.id === missionId)
                                ?.objective ?? missionId,
                          )
                          .join(" / ")}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <MissionStream
                entries={entries}
                detail={state.mission}
                agents={state.assets.agents}
                runs={runs}
                pending={state.pending !== null}
                onOpenWorker={setDrawerWorkerRunId}
                onApprovePlan={(note) =>
                  void actions.approvePlan(displayedMissionId!, note)
                }
                onRejectPlan={(reason) =>
                  void actions.rejectPlan(displayedMissionId!, reason)
                }
                onDecidePermission={(requestId, decision, note) =>
                  void actions.decidePermission(
                    displayedMissionId!,
                    requestId,
                    decision,
                    note,
                  )
                }
              />
              {state.acceptance !== null &&
                // A finished Mission keeps its acceptance RESULT visible, while
                // an unfinished one only shows the boundary once integrated.
                (state.acceptance.acceptance !== null ||
                  !["completed", "failed", "interrupted"].includes(
                    state.mission.mission.state,
                  )) &&
                (state.acceptance.integrationState !== null ||
                  state.acceptance.missionState === "awaiting_acceptance" ||
                  state.acceptance.acceptance !== null) && (
                  <AcceptancePanel
                    acceptance={state.acceptance}
                    diff={state.integrationDiff}
                    reviews={state.mission.reviews}
                    acceptanceBlockedReason={acceptanceBlockedReason}
                    pending={state.pending !== null}
                    onAccept={(strategy) =>
                      void actions.accept(displayedMissionId!, strategy)
                    }
                    onPolish={(message) =>
                      void actions.polish(displayedMissionId!, message)
                    }
                    onOpenExternally={(target) =>
                      void actions.openExternally(displayedMissionId!, target)
                    }
                  />
                )}
            </div>
          </div>
          <div className="shrink-0 border-t border-[#F0F0ED] bg-white px-5 pt-2.5 pb-4">
            <MissionComposer
              state={state.mission.mission.state}
              pending={state.pending !== null}
              pendingPermissions={permissions.length}
              onSend={(message) =>
                void actions.followUp(displayedMissionId!, message)
              }
            />
            <div className="mx-auto mt-1 flex w-full max-w-[760px] items-center gap-2 text-[10.5px] text-[#9A9AA0]">
              <span>{plan !== null ? "Dispatch Plan 等待批准" : ""}</span>
              <span>{permissions.length > 0 ? `${permissions.length} 个待决权限请求` : ""}</span>
            </div>
          </div>
        </>
      )}

      {state.controlTokenRequired && (
        <ControlTokenPrompt
          pending={state.pending !== null}
          onSubmit={(token) => actions.unlockControlToken(token)}
          onClose={actions.dismissControlTokenPrompt}
        />
      )}

      {state.newProjectOpen && (
        <NewProjectDialog
          agents={state.assets.agents}
          squads={state.assets.squads}
          pending={state.pending !== null}
          error={state.notice?.tone === "error" ? state.notice.text : null}
          onClose={actions.closeNewProject}
          onSubmit={actions.registerProject}
        />
      )}

      {inspector !== null && (
        <MissionInspector
          mode={inspector}
          usage={state.tokenUsage}
          snapshots={state.snapshots}
          brief={state.brief}
          onClose={() => setInspector(null)}
        />
      )}

      {drawerWorkerRunId !== null && state.mission !== null && (
        <WorkerDrawer
          api={api}
          detail={state.mission}
          liveEvents={state.liveEvents}
          workerRunId={drawerWorkerRunId}
          harnesses={state.assets.harnesses}
          pending={state.pending !== null}
          onClose={() => setDrawerWorkerRunId(null)}
          onPause={(workerRunId) =>
            actions.pauseWorkerRun(displayedMissionId!, workerRunId)
          }
          onCancel={(workerRunId) =>
            actions.cancelWorkerRun(displayedMissionId!, workerRunId)
          }
          onInterject={(workerRunId, message) =>
            actions.interjectWorkerRun(displayedMissionId!, workerRunId, message)
          }
        />
      )}

      {state.notice !== null && (
        <div className="pointer-events-none fixed bottom-5 left-1/2 z-50 -translate-x-1/2">
          <div
            className={cn(
              "pointer-events-auto inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-[12px] shadow-lg backdrop-blur-md",
              state.notice.tone === "error"
                ? "border-[#F5C6C6] bg-[#FDF2F2]/95 text-[#B91C1C]"
                : state.notice.tone === "warning"
                  ? "border-[#F6E3C4] bg-[#FDF7EC]/95 text-[#8A5A12]"
                  : "border-[#2C2C2E] bg-[#1D1D1F]/95 text-white",
            )}
          >
            <span className="max-w-[420px] truncate">{state.notice.text}</span>
            <button
              type="button"
              onClick={actions.clearNotice}
              aria-label="关闭提示"
              className="rounded-full p-0.5 opacity-60 transition-opacity hover:opacity-100"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
