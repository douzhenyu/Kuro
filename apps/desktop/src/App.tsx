import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { AlertCircle, CheckCircle2, Sparkles, X } from "lucide-react";
import type {
  AgentDefinition,
  EvolutionRecord,
  HabitDocument,
} from "@kuro/core";
import { Sidebar, type ActivePage } from "./components/Sidebar";
import { EvolutionTimelineView } from "./components/EvolutionTimelineView";
import { describeEvolutionError } from "./components/evolutionState";
import { HomeRepoView } from "./components/HomeRepoView";
import { SquadStudioView } from "./components/SquadStudioView";
import { createKuroApiClient, type KuroApiClient } from "./lib/api";
import { WorkbenchView } from "./workbench/WorkbenchView";
import { useWorkbench } from "./workbench/useWorkbench";

interface MicroNotice {
  id: string;
  text: string;
  tone?: "info" | "success" | "warning";
  onInspect?: () => void;
  onUndo?: () => void;
}

/**
 * The app shell. Everything here is live against the local Daemon: the
 * Workbench, the Home Repo, and the Evolution Timeline all read persisted
 * state, and a completed Mission that produced an `Evolution` raises the calm,
 * ignorable bottom micro-notice with `[Inspect]` / `[Undo]`.
 */
export function App({ api: injectedApi }: { api?: KuroApiClient } = {}) {
  // A test mounts the shell against a live ephemeral Daemon; the app shell
  // itself always creates the real HTTP client.
  const api = useMemo(() => injectedApi ?? createKuroApiClient(), [injectedApi]);
  const workbench = useWorkbench(api);
  const { state: workbenchState, actions: workbenchActions } = workbench;

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [activePage, setActivePage] = useState<ActivePage>("workbench");

  const [habits, setHabits] = useState<HabitDocument[]>([]);
  const [agents, setAgents] = useState<AgentDefinition[]>([]);
  const [evolutions, setEvolutions] = useState<EvolutionRecord[]>([]);
  const [evolutionsLoading, setEvolutionsLoading] = useState(true);
  const [evolutionsError, setEvolutionsError] = useState<string | null>(null);
  const [focusedEvolutionId, setFocusedEvolutionId] = useState<string | null>(
    null,
  );
  const [pendingEvolutionId, setPendingEvolutionId] = useState<string | null>(
    null,
  );
  const [hasRecentEvolution, setHasRecentEvolution] = useState(false);
  const [notice, setNotice] = useState<MicroNotice | null>(null);
  const noticeTimerRef = useRef<number | null>(null);

  const showNotice = (next: Omit<MicroNotice, "id">, durationMs = 5500) => {
    if (noticeTimerRef.current) {
      window.clearTimeout(noticeTimerRef.current);
    }
    const id = `notice-${Date.now()}`;
    setNotice({ id, ...next });
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice((curr) => (curr?.id === id ? null : curr));
    }, durationMs);
  };

  const loadEvolutionState = useCallback(async () => {
    try {
      const snapshot = await api.getHomeRepo();
      setHabits(snapshot.habits);
      setAgents(snapshot.agents);
      setEvolutions(await api.listEvolutions());
      setEvolutionsError(null);
    } catch (cause) {
      setEvolutionsError(describeEvolutionError(cause));
    } finally {
      setEvolutionsLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void loadEvolutionState();
  }, [loadEvolutionState]);

  const undoEvolution = useCallback(
    async (evolution: EvolutionRecord, auto = false) => {
      setPendingEvolutionId(evolution.id);
      try {
        const reverted = await api.revertEvolution(
          evolution.id,
          auto ? undefined : "你在 Kuro 里一键撤销了该进化",
        );
        await loadEvolutionState();
        showNotice(
          {
            text: `已 git revert ${reverted.commitHash.slice(0, 7)}：${reverted.title}`,
            tone: "success",
          },
          4000,
        );
      } catch (cause) {
        showNotice(
          { text: describeEvolutionError(cause), tone: "warning" },
          8000,
        );
      } finally {
        setPendingEvolutionId(null);
      }
    },
    [api, loadEvolutionState],
  );

  /**
   * Live Evolution events. Applying an Evolution is intentionally quiet: one
   * dismissible notice, no modal, no badge that demands attention.
   */
  useEffect(() => {
    return api.streamEvolutionEvents({
      onEvent: (event) => {
        void loadEvolutionState();
        if (event.evolution === null) return;
        if (event.type === "evolution.applied") {
          const evolution = event.evolution;
          setHasRecentEvolution(true);
          showNotice(
            {
              text: `Kuro 自主沉淀：${evolution.title}`,
              tone: "info",
              onInspect: () => {
                setFocusedEvolutionId(evolution.id);
                setActivePage("evolutions");
                setHasRecentEvolution(false);
              },
              onUndo: () => {
                void undoEvolution(evolution);
              },
            },
            12_000,
          );
          return;
        }
        if (event.type === "evolution.auto-reverted") {
          showNotice(
            {
              text: `检测到退化，已自动 git revert：${event.evolution.title}`,
              tone: "warning",
            },
            7_000,
          );
        }
      },
    });
  }, [api, loadEvolutionState, undoEvolution]);

  const handleRevertEvolution = (evolution: EvolutionRecord) => {
    void undoEvolution(evolution);
  };

  const handleToggleEvolutionTargetLock = async (evolution: EvolutionRecord) => {
    setPendingEvolutionId(evolution.id);
    try {
      if (evolution.targetKind === "habit") {
        const habit = habits.find((candidate) => candidate.id === evolution.targetId);
        if (!habit) return;
        await api.setHabitLocked(habit.id, !habit.locked, habit.revision);
        showNotice(
          {
            text: habit.locked
              ? `已解锁「${habit.title}」，交回 Kuro 自动托管`
              : `已锁定「${habit.title}」为铁律（自主 RSI 永不修改）`,
            tone: "success",
          },
          3500,
        );
      } else {
        const agent = agents.find((candidate) => candidate.id === evolution.targetId);
        if (!agent) return;
        await api.setAgentLocked(agent.id, !agent.locked, agent.revision);
        showNotice(
          {
            text: agent.locked
              ? `已解锁 Agent「${agent.name}」，交回 Kuro 自动托管`
              : `已锁定 Agent「${agent.name}」，自主 RSI 永不修改`,
            tone: "success",
          },
          3500,
        );
      }
      await loadEvolutionState();
    } catch (cause) {
      showNotice(
        { text: describeEvolutionError(cause), tone: "warning" },
        8000,
      );
    } finally {
      setPendingEvolutionId(null);
    }
  };

  const openMission = (missionId: string, projectId: string) => {
    setActivePage("workbench");
    void (async () => {
      if (workbenchState.selectedProjectId !== projectId) {
        await workbenchActions.selectProject(projectId);
      }
      await workbenchActions.selectMission(missionId);
    })();
  };

  const appliedEvolutionsCount = evolutions.filter(
    (evolution) => evolution.status === "applied",
  ).length;

  return (
    <div className="relative flex h-screen w-screen overflow-hidden bg-white text-[#1D1D1F]">
      <Sidebar
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((value) => !value)}
        activePage={activePage}
        onSelectPage={(page) => {
          setActivePage(page);
          if (page === "evolutions") setHasRecentEvolution(false);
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
        hasRecentEvolution={hasRecentEvolution}
        habitsCount={habits.length}
        connected={workbenchState.assets.connected}
        homeRepoPath={workbenchState.assets.homeRepoPath}
      />

      {activePage === "workbench" && (
        <WorkbenchView controller={workbench} api={api} />
      )}

      {activePage === "evolutions" && (
        <EvolutionTimelineView
          api={api}
          evolutions={evolutions}
          habits={habits}
          agents={agents}
          loading={evolutionsLoading}
          error={evolutionsError}
          focusedEvolutionId={focusedEvolutionId}
          pendingEvolutionId={pendingEvolutionId}
          onRefresh={() => void loadEvolutionState()}
          onRevert={handleRevertEvolution}
          onToggleLock={(evolution) => {
            void handleToggleEvolutionTargetLock(evolution);
          }}
        />
      )}

      {activePage === "squad-studio" && <SquadStudioView api={api} />}

      {activePage === "home-repo" && <HomeRepoView api={api} />}

      <AnimatePresence>
        {notice && (
          <motion.div
            key={notice.id}
            initial={{ opacity: 0, y: 14, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.97 }}
            className="pointer-events-none fixed bottom-5 left-1/2 z-50 -translate-x-1/2"
          >
            <div className="pointer-events-auto inline-flex items-center gap-2.5 rounded-full border border-[#2C2C2E] bg-[#1D1D1F]/95 py-1.5 pr-2 pl-3.5 text-[12px] text-white shadow-lg backdrop-blur-md">
              {notice.tone === "warning" ? (
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#FBBF24]" />
              ) : notice.tone === "success" ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#34D399]" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#34D399]" />
              )}
              <span className="max-w-[340px] truncate">{notice.text}</span>
              {notice.onInspect && (
                <button
                  type="button"
                  title="Inspect"
                  onClick={() => {
                    notice.onInspect?.();
                    setNotice(null);
                  }}
                  className="rounded-full bg-white/12 px-2 py-0.5 text-[11px] font-medium text-white transition-colors hover:bg-white/22"
                >
                  查看
                </button>
              )}
              {notice.onUndo && (
                <button
                  type="button"
                  title="Undo"
                  onClick={() => {
                    notice.onUndo?.();
                    setNotice(null);
                  }}
                  className="rounded-full bg-white/12 px-2 py-0.5 text-[11px] font-medium text-[#FCA5A5] transition-colors hover:bg-white/22"
                >
                  撤销
                </button>
              )}
              <button
                type="button"
                title="Dismiss"
                onClick={() => setNotice(null)}
                className="rounded-full p-0.5 text-white/50 transition-colors hover:text-white"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
