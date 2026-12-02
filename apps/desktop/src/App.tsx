import { useCallback, useMemo, useState } from "react";
import { Sidebar, type ActivePage } from "./components/Sidebar";
import { EvolutionTimelineView } from "./components/EvolutionTimelineView";
import { MicroNoticePill } from "./components/MicroNotice";
import { HomeRepoView } from "./components/HomeRepoView";
import { SquadStudioView } from "./components/SquadStudioView";
import { useEvolution } from "./components/useEvolution";
import { createKuroApiClient, type KuroApiClient } from "./lib/api";
import { WorkbenchView } from "./workbench/WorkbenchView";
import { useWorkbench } from "./workbench/useWorkbench";

/**
 * The app shell. Everything here is live against the local Daemon: the
 * Workbench, the Home Repo, and the Evolution Timeline all read persisted state.
 * Mission state lives in `useWorkbench` and autonomous-evolution state in
 * `useEvolution`, so this file only routes between pages and lays out the frame.
 */
export function App({ api: injectedApi }: { api?: KuroApiClient } = {}) {
  // A test mounts the shell against a live ephemeral Daemon; the app itself
  // always creates the real HTTP client.
  const api = useMemo(() => injectedApi ?? createKuroApiClient(), [injectedApi]);
  const workbench = useWorkbench(api);
  const { state: workbenchState, actions: workbenchActions } = workbench;

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [activePage, setActivePage] = useState<ActivePage>("workbench");

  // A stable callback keeps the live evolution subscription from re-opening on
  // every render of the shell.
  const openEvolutionTimeline = useCallback(() => {
    setActivePage("evolutions");
  }, []);
  const evolution = useEvolution(api, { onOpenTimeline: openEvolutionTimeline });
  const { state: evolutionState, actions: evolutionActions } = evolution;

  const openMission = (missionId: string, projectId: string) => {
    setActivePage("workbench");
    void (async () => {
      if (workbenchState.selectedProjectId !== projectId) {
        await workbenchActions.selectProject(projectId);
      }
      await workbenchActions.selectMission(missionId);
    })();
  };

  const appliedEvolutionsCount = evolutionState.evolutions.filter(
    (record) => record.status === "applied",
  ).length;

  return (
    <div className="relative flex h-screen w-screen overflow-hidden bg-white text-[#1D1D1F]">
      <Sidebar
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((value) => !value)}
        activePage={activePage}
        onSelectPage={(page) => {
          setActivePage(page);
          if (page === "evolutions") evolutionActions.clearRecentEvolution();
        }}
        projects={workbenchState.assets.projects}
        missions={workbenchState.assets.missions}
        selectedProjectId={workbenchState.selectedProjectId}
        selectedMissionId={workbenchState.selectedMissionId}
        onSelectProject={(projectId) => {
          setActivePage("workbench");
          void workbenchActions.selectProject(projectId);
        }}
        onSelectMission={openMission}
        onNewProject={() => {
          setActivePage("workbench");
          workbenchActions.openNewProject();
        }}
        appliedEvolutionsCount={appliedEvolutionsCount}
        hasRecentEvolution={evolutionState.hasRecentEvolution}
        habitsCount={evolutionState.habits.length}
        connected={workbenchState.assets.connected}
        homeRepoPath={workbenchState.assets.homeRepoPath}
      />

      {activePage === "workbench" && (
        <WorkbenchView controller={workbench} api={api} />
      )}

      {activePage === "evolutions" && (
        <EvolutionTimelineView
          api={api}
          evolutions={evolutionState.evolutions}
          habits={evolutionState.habits}
          agents={evolutionState.agents}
          loading={evolutionState.loading}
          error={evolutionState.error}
          focusedEvolutionId={evolutionState.focusedEvolutionId}
          pendingEvolutionId={evolutionState.pendingEvolutionId}
          onRefresh={() => void evolutionActions.refresh()}
          onRevert={(record) => void evolutionActions.revert(record)}
          onToggleLock={(record) => void evolutionActions.toggleTargetLock(record)}
        />
      )}

      {activePage === "squad-studio" && <SquadStudioView api={api} />}

      {activePage === "home-repo" && <HomeRepoView api={api} />}

      <MicroNoticePill
        notice={evolutionState.notice}
        onDismiss={evolutionActions.dismissNotice}
      />
    </div>
  );
}
