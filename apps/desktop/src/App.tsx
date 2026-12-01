import { useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Sparkles, X } from "lucide-react";
import {
  calculateContextBudget,
  type Evolution,
  type Habit,
  type Skill,
} from "@kuro/core";
import {
  INITIAL_EVOLUTIONS,
  INITIAL_HABITS,
  INITIAL_SKILLS,
} from "./data/seed";
import { Sidebar, type ActivePage } from "./components/Sidebar";
import { EvolutionTimelineView } from "./components/EvolutionTimelineView";
import { HomeRepoView } from "./components/HomeRepoView";
import { SquadStudioView } from "./components/SquadStudioView";
import { createKuroApiClient } from "./lib/api";
import { WorkbenchView } from "./workbench/WorkbenchView";
import { useWorkbench } from "./workbench/useWorkbench";

interface MicroNotice {
  id: string;
  text: string;
  onInspect?: () => void;
  onUndo?: () => void;
}

/**
 * The app shell. The Workbench is live against the local Daemon; the Evolution
 * timeline keeps its Home Repo evolution prototype, which is not part of the
 * Mission control plane.
 */
export function App() {
  const api = useMemo(() => createKuroApiClient(), []);
  const workbench = useWorkbench(api);
  const { state: workbenchState, actions: workbenchActions } = workbench;

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [activePage, setActivePage] = useState<ActivePage>("workbench");

  const [habits, setHabits] = useState<Habit[]>(INITIAL_HABITS);
  const [skills] = useState<Skill[]>(INITIAL_SKILLS);
  const [evolutions, setEvolutions] = useState<Evolution[]>(INITIAL_EVOLUTIONS);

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

  const budget = useMemo(
    () =>
      calculateContextBudget({
        habits,
        skills,
        pins: [],
        brief: {
          goal: "Home Repo evolution timeline prototype",
          settledDecisions: [],
          workspaceState: {
            branch: "main",
            modifiedFiles: [],
            statusSummary: "",
          },
        },
      }),
    [habits, skills],
  );

  const appliedEvolutionsCount = evolutions.filter(
    (evolution) => evolution.status === "applied",
  ).length;

  const handleRevertEvolution = (evolutionId: string) => {
    const target = evolutions.find((evolution) => evolution.id === evolutionId);
    if (!target || target.status !== "applied") return;

    setEvolutions((prev) =>
      prev.map((evolution) =>
        evolution.id === evolutionId
          ? {
              ...evolution,
              status: "reverted",
              rollbackReason: "由你手动一键执行 git revert 撤销",
            }
          : evolution,
      ),
    );

    if (target.action === "prune" && target.prunedHabit) {
      setHabits((prev) =>
        prev.some((habit) => habit.id === target.prunedHabit!.id)
          ? prev
          : [...prev, { ...target.prunedHabit!, enabled: true }],
      );
    } else if (target.resultingHabit) {
      setHabits((prev) =>
        prev.filter((habit) => habit.id !== target.resultingHabit!.id),
      );
    }

    showNotice({
      text: `已 git revert ${target.commitHash}：${target.title}`,
    }, 3500);
  };

  const handleReapplyEvolution = (evolutionId: string) => {
    const target = evolutions.find((evolution) => evolution.id === evolutionId);
    if (!target || target.status === "applied") return;

    setEvolutions((prev) =>
      prev.map((evolution) =>
        evolution.id === evolutionId
          ? { ...evolution, status: "applied", rollbackReason: undefined }
          : evolution,
      ),
    );

    if (target.action === "prune" && target.prunedHabit) {
      setHabits((prev) =>
        prev.filter((habit) => habit.id !== target.prunedHabit!.id),
      );
    } else if (target.resultingHabit) {
      setHabits((prev) =>
        prev.some((habit) => habit.id === target.resultingHabit!.id)
          ? prev
          : [target.resultingHabit!, ...prev],
      );
    }

    showNotice({
      text: `已重新应用进化：${target.title}`,
    }, 3200);
  };

  const handleToggleHabitLock = (habitId: string) => {
    setHabits((prev) =>
      prev.map((habit) => {
        if (habit.id !== habitId) return habit;
        const nextLocked = !habit.locked;
        showNotice({
          text: nextLocked
            ? `已锁定「${habit.title}」为铁律（自主 RSI 永不修改）`
            : `已解锁「${habit.title}」，交回 Kuro 自动托管`,
        }, 3000);
        return { ...habit, locked: nextLocked };
      }),
    );
  };

  const handleSimulateAutoRollback = () => {
    const commitHash = Math.random().toString(16).slice(2, 9);
    const simulated: Evolution = {
      id: `evo-0${evolutions.length + 14}`,
      title: "强制为每个内部工具函数生成 JSDoc 注释",
      signal: "mid-turn-interrupt",
      signalLabel: "自动回滚演练",
      targetPath: `~/kuro-home/habits/scoped/jsdoc-everywhere-${commitHash}.md`,
      action: "create",
      rationale:
        "后台曾尝试自动沉淀 JSDoc 规范，但上线后 2 个回合内监测到你连续手动删除冗余注释并打断输出，护栏判定为负收益并已自动执行 git revert。",
      commitHash,
      appliedAt: "刚刚",
      evidence: {
        threadTitle: "Home Repo 自主进化巡检",
        harness: "claude",
        timestamp: "刚刚",
        quote: "监测到上线后人工回改率上升 180%，触发 Auto-Rollback 保护机制",
        contextNote: "自主进化安全兜底：模型自己犯的错，系统自动回滚，不消耗人类精力",
      },
      diffLines: [
        { type: "del", text: "# 所有函数必须编写完整 JSDoc 参数注释" },
        { type: "del", text: "哪怕是一行辅助函数也要写 @param 与 @returns。" },
      ],
      gate: {
        conflictStatus: "warning",
        conflictDetail: "回归监测未通过，已自动回滚该原子提交",
        tokenDelta: 0,
        budgetAfterTokens: budget.totalTokens,
        budgetCapTokens: budget.capTokens,
        matchedScope: "已自动回滚，零残留污染",
        occurrences: 2,
      },
      frictionImpact: {
        status: "regressed",
        summary: `摩擦率上升触发自动保护，已 git revert ${commitHash}`,
      },
      rollbackReason: `自动回滚护栏已触发：已恢复 ~/kuro-home 至 commit ${commitHash} 之前状态`,
      status: "auto-reverted",
    };

    setEvolutions((prev) => [simulated, ...prev]);
    showNotice({
      text: `自动回滚护栏生效：已拦截负收益进化并 git revert ${commitHash}`,
    }, 4500);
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
          evolutions={evolutions}
          habits={habits}
          budget={budget}
          onRevertEvolution={handleRevertEvolution}
          onReapplyEvolution={handleReapplyEvolution}
          onToggleHabitLock={handleToggleHabitLock}
          onSimulateAutoRollback={handleSimulateAutoRollback}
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
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#34D399]" />
              <span className="max-w-[340px] truncate">{notice.text}</span>
              {notice.onInspect && (
                <button
                  type="button"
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
                  onClick={notice.onUndo}
                  className="rounded-full bg-white/12 px-2 py-0.5 text-[11px] font-medium text-[#FCA5A5] transition-colors hover:bg-white/22"
                >
                  撤销
                </button>
              )}
              <button
                type="button"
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
