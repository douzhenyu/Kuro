import { useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Sparkles, X } from "lucide-react";
import {
  buildHandoffPacket,
  calculateContextBudget,
  detectPinCandidate,
  type Evolution,
  type Habit,
  type HarnessId,
  type Pin,
  type Skill,
  type Thread,
  type ThreadMessage,
} from "@kuro/core";
import {
  HARNESSES,
  INITIAL_EVOLUTIONS,
  INITIAL_HABITS,
  INITIAL_PROJECTS,
  INITIAL_SKILLS,
  INITIAL_THREADS,
} from "./data/seed";
import { Sidebar, type ActivePage } from "./components/Sidebar";
import { ThreadView } from "./components/ThreadView";
import { LiveBrainPanel } from "./components/LiveBrainPanel";
import { EvolutionTimelineView } from "./components/EvolutionTimelineView";
import { HomeRepoView } from "./components/HomeRepoView";
import { SquadStudioView } from "./components/SquadStudioView";
import { createKuroApiClient } from "./lib/api";

interface MicroNotice {
  id: string;
  text: string;
  onInspect?: () => void;
  onUndo?: () => void;
}

export function App() {
  const api = useMemo(() => createKuroApiClient(), []);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  // Calm UI by default: right brain inspector stays closed until the user chooses to inspect
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [activePage, setActivePage] = useState<ActivePage>("workbench");

  const [threads, setThreads] = useState<Thread[]>(INITIAL_THREADS);
  const [activeThreadId, setActiveThreadId] = useState<string>(INITIAL_THREADS[0]!.id);
  const [habits, setHabits] = useState<Habit[]>(INITIAL_HABITS);
  const [skills] = useState<Skill[]>(INITIAL_SKILLS);
  const [evolutions, setEvolutions] = useState<Evolution[]>(INITIAL_EVOLUTIONS);

  const [isThinking, setIsThinking] = useState(false);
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

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? threads[0]!,
    [threads, activeThreadId],
  );

  const budget = useMemo(
    () =>
      calculateContextBudget({
        habits,
        skills,
        pins: activeThread.pins,
        brief: activeThread.brief,
      }),
    [habits, skills, activeThread],
  );

  const appliedEvolutionsCount = evolutions.filter((e) => e.status === "applied").length;

  const updateActiveThread = (updater: (t: Thread) => Thread) => {
    setThreads((prev) => prev.map((t) => (t.id === activeThread.id ? updater(t) : t)));
  };

  const handleCreateThread = () => {
    const id = `thr-${Date.now()}`;
    const next: Thread = {
      id,
      projectId: INITIAL_PROJECTS[0]!.id,
      title: `新对话线程 #${threads.length + 1}`,
      activeHarness: "claude",
      updatedAt: "刚刚",
      turnCount: 0,
      brief: {
        goal: "等待输入第一条指令后自动生成 Living Thread Brief。",
        settledDecisions: [],
        workspaceState: {
          branch: "main",
          modifiedFiles: [],
          statusSummary: "工作区干净，Kuro 已自动路由当前上下文 Habits",
        },
      },
      pins: [],
      messages: [
        {
          id: `msg-welcome-${Date.now()}`,
          role: "assistant",
          harness: "claude",
          timestamp: nowTime(),
          content:
            "已自动装配你的 **Home Repo Habits**。直接开始写代码即可——无论何时切换 **Claude / Codex / OpenCode / Pi**，或在对话中纠正我，Kuro 都会在后台静默记忆与进化，不打扰你的心流。",
        },
      ],
    };
    setThreads((prev) => [next, ...prev]);
    setActiveThreadId(id);
    setActivePage("workbench");
  };

  const handleSwitchHarness = (nextHarness: HarnessId) => {
    if (nextHarness === activeThread.activeHarness) return;
    const fromHarness = activeThread.activeHarness;
    const packet = buildHandoffPacket({
      id: `hoff-${Date.now()}`,
      fromHarness,
      toHarness: nextHarness,
      brief: activeThread.brief,
      pins: activeThread.pins,
      habits,
      skills,
      recentTurnsIncluded: Math.min(4, activeThread.messages.length),
    });

    const handoffMessage: ThreadMessage = {
      id: `msg-hoff-${Date.now()}`,
      role: "handoff",
      timestamp: nowTime(),
      content: "",
      handoff: packet,
    };

    updateActiveThread((t) => ({
      ...t,
      activeHarness: nextHarness,
      updatedAt: "刚刚",
      messages: [...t.messages, handoffMessage],
    }));

    showNotice({
      text: `已静默交接至 ${HARNESSES[nextHarness].name}（${packet.totalTokens} tok）`,
    }, 3000);
  };

  const handleRevertEvolution = (evolutionId: string) => {
    const target = evolutions.find((e) => e.id === evolutionId);
    if (!target || target.status !== "applied") return;

    setEvolutions((prev) =>
      prev.map((e) =>
        e.id === evolutionId
          ? { ...e, status: "reverted", rollbackReason: "由你手动一键执行 git revert 撤销" }
          : e,
      ),
    );

    if (target.action === "prune" && target.prunedHabit) {
      setHabits((prev) =>
        prev.some((h) => h.id === target.prunedHabit!.id)
          ? prev
          : [...prev, { ...target.prunedHabit!, enabled: true }],
      );
    } else if (target.resultingHabit) {
      setHabits((prev) => prev.filter((h) => h.id !== target.resultingHabit!.id));
    }

    showNotice({
      text: `已 git revert ${target.commitHash}：${target.title}`,
    }, 3500);
  };

  const handleReapplyEvolution = (evolutionId: string) => {
    const target = evolutions.find((e) => e.id === evolutionId);
    if (!target || target.status === "applied") return;

    setEvolutions((prev) =>
      prev.map((e) =>
        e.id === evolutionId ? { ...e, status: "applied", rollbackReason: undefined } : e,
      ),
    );

    if (target.action === "prune" && target.prunedHabit) {
      setHabits((prev) => prev.filter((h) => h.id !== target.prunedHabit!.id));
    } else if (target.resultingHabit) {
      setHabits((prev) =>
        prev.some((h) => h.id === target.resultingHabit!.id)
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
      prev.map((h) => {
        if (h.id !== habitId) return h;
        const nextLocked = !h.locked;
        showNotice({
          text: nextLocked
            ? `已锁定「${h.title}」为铁律（自主 RSI 永不修改）`
            : `已解锁「${h.title}」，交回 Kuro 自动托管`,
        }, 3000);
        return { ...h, locked: nextLocked };
      }),
    );
  };

  const handleSendMessage = (text: string) => {
    const msgId = `msg-u-${Date.now()}`;
    const userMsg: ThreadMessage = {
      id: msgId,
      role: "user",
      timestamp: nowTime(),
      content: text,
    };

    // Autonomous-First: silently extract constraint & commit evolution without interrupting the user
    const candidate = detectPinCandidate(text);
    let nextPins = activeThread.pins;

    if (candidate) {
      const pinId = `pin-${Date.now()}`;
      const evoId = `evo-0${evolutions.length + 14}`;
      const habitId = `hab-auto-${Date.now().toString().slice(-4)}`;
      const commitHash = Math.random().toString(16).slice(2, 9);
      const shortTitle = candidate.length > 28 ? `${candidate.slice(0, 28)}…` : candidate;

      const autoPin: Pin = {
        id: pinId,
        text: candidate,
        createdAt: nowTime(),
        origin: "auto",
        sourceMessageId: msgId,
        evolutionId: evoId,
      };
      nextPins = [autoPin, ...activeThread.pins];

      const newHabit: Habit = {
        id: habitId,
        title: shortTitle,
        filePath: `~/kuro-home/habits/scoped/auto-${commitHash}.md`,
        scope: "scoped",
        tags: ["auto-rsi", "guardrail"],
        priority: "high",
        body: candidate,
        tokens: 46,
        enabled: true,
        locked: false,
        hits7d: 1,
        health: "new",
        source: evoId,
        lastModifiedBy: "kuro-rsi",
      };

      const newEvolution: Evolution = {
        id: evoId,
        title: `自主沉淀：${shortTitle}`,
        signal: "repeated-correction",
        signalLabel: "静默纠偏捕捉",
        targetPath: newHabit.filePath,
        action: "create",
        rationale:
          "Kuro 从你的最新对话指令中识别到明确的硬约束，已静默锚定为线程 Pin 并原子提交到 ~/kuro-home，无需手动确认。",
        commitHash,
        appliedAt: "刚刚",
        evidence: {
          threadTitle: activeThread.title,
          harness: activeThread.activeHarness,
          timestamp: "刚刚",
          quote: `“${text}”`,
          contextNote: "Autonomous-First 静默提取 · 若后续引发摩擦将自动 git revert",
        },
        diffLines: [
          { type: "add", text: "---" },
          { type: "add", text: "scope: scoped" },
          { type: "add", text: "priority: high" },
          { type: "add", text: `source: ${evoId}` },
          { type: "add", text: "---" },
          { type: "add", text: `# ${shortTitle}` },
          { type: "add", text: candidate },
        ],
        gate: {
          conflictStatus: "clean",
          conflictDetail: "未与现有 Habits 冲突，处于硬预算安全水位内",
          tokenDelta: 46,
          budgetAfterTokens: budget.totalTokens + 46,
          budgetCapTokens: budget.capTokens,
          matchedScope: "跨全部 4 个 Harness 自动生效",
          occurrences: 1,
        },
        frictionImpact: {
          status: "monitoring",
          summary: "刚自动提交，正在监测后续回合摩擦率",
        },
        resultingHabit: newHabit,
        status: "applied",
      };

      setHabits((prev) => [newHabit, ...prev]);
      setEvolutions((prev) => [newEvolution, ...prev]);
      setHasRecentEvolution(true);

      showNotice({
        text: `Kuro 已静默记住：${shortTitle}`,
        onInspect: () => {
          setActivePage("evolutions");
          setHasRecentEvolution(false);
        },
        onUndo: () => {
          updateActiveThread((t) => ({
            ...t,
            pins: t.pins.filter((p) => p.id !== pinId),
          }));
          setHabits((prev) => prev.filter((h) => h.id !== habitId));
          setEvolutions((prev) =>
            prev.map((e) =>
              e.id === evoId
                ? { ...e, status: "reverted", rollbackReason: "已通过底部微提示一键撤销" }
                : e,
            ),
          );
          setNotice(null);
        },
      });
    }

    const currentHarness = activeThread.activeHarness;
    const activeHabits = habits.filter((h) => h.enabled);

    updateActiveThread((t) => ({
      ...t,
      updatedAt: "刚刚",
      turnCount: t.turnCount + 1,
      pins: nextPins,
      messages: [...t.messages, userMsg],
    }));

    setIsThinking(true);
    window.setTimeout(() => {
      const harnessInfo = HARNESSES[currentHarness];
      const reply: ThreadMessage = {
        id: `msg-a-${Date.now()}`,
        role: "assistant",
        harness: currentHarness,
        timestamp: nowTime(),
        reanchoredPinsCount: nextPins.length,
        thinkingSteps: [
          `Kuro 自动装配 ${activeHabits.length} 条相关 Habits（硬预算 ${budget.percent}%）`,
          `静默重锚 ${nextPins.length} 条线程约束（零截断优先级）`,
          `通过 ${harnessInfo.protocol} 在工作区 main 分支执行`,
        ],
        tools: [
          {
            id: `tc-${Date.now()}`,
            tool: "context",
            label: "kuro-home (auto-routed)",
            status: "done",
            durationMs: 14,
          },
        ],
        content: `收到，我是 **${harnessInfo.name}**。\n\n- **静默接管**：已自动遵循你的 ${activeHabits.length} 条 Home Repo Habits 与本线程 **${nextPins.length} 条锚定约束**${
          candidate ? `（含刚静默记住的「${candidate.slice(0, 24)}…」）` : ""
        }。\n- **下一步**：针对你的要求「${text}」，我会直接按约定落地；进入 Sprint 1 接通 ` + "`apps/daemon`" + ` 后，这里会流式输出你本机真实 \`${currentHarness}\` CLI 的执行结果。`,
      };

      updateActiveThread((t) => ({
        ...t,
        messages: [...t.messages, reply],
      }));
      setIsThinking(false);
    }, 620);
  };

  const handleAddPin = (text: string) => {
    const newPin: Pin = {
      id: `pin-${Date.now()}`,
      text,
      createdAt: nowTime(),
      origin: "manual",
    };
    updateActiveThread((t) => ({
      ...t,
      pins: [newPin, ...t.pins],
    }));
  };

  const handleRemovePin = (pinId: string) => {
    updateActiveThread((t) => ({
      ...t,
      pins: t.pins.filter((p) => p.id !== pinId),
    }));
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
        threadTitle: activeThread.title,
        harness: activeThread.activeHarness,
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

  return (
    <div className="relative flex h-screen w-screen overflow-hidden bg-white text-[#1D1D1F]">
      <Sidebar
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
        activePage={activePage}
        onSelectPage={(page) => {
          setActivePage(page);
          if (page === "evolutions") setHasRecentEvolution(false);
        }}
        projects={INITIAL_PROJECTS}
        threads={threads}
        activeThreadId={activeThread.id}
        onSelectThread={setActiveThreadId}
        onCreateThread={handleCreateThread}
        appliedEvolutionsCount={appliedEvolutionsCount}
        hasRecentEvolution={hasRecentEvolution}
        habitsCount={habits.length}
      />

      {activePage === "workbench" && (
        <>
          <ThreadView
            thread={activeThread}
            habits={habits}
            skills={skills}
            budget={budget}
            rightPanelOpen={rightPanelOpen}
            onToggleRightPanel={() => setRightPanelOpen((v) => !v)}
            onSwitchHarness={handleSwitchHarness}
            onSendMessage={handleSendMessage}
            isThinking={isThinking}
          />
          <AnimatePresence initial={false}>
            {rightPanelOpen && (
              <LiveBrainPanel
                budget={budget}
                pins={activeThread.pins}
                habits={habits}
                skills={skills}
                brief={activeThread.brief}
                onClose={() => setRightPanelOpen(false)}
                onAddPin={handleAddPin}
                onRemovePin={handleRemovePin}
                onToggleHabitLock={handleToggleHabitLock}
                onOpenTimeline={() => {
                  setActivePage("evolutions");
                  setHasRecentEvolution(false);
                }}
              />
            )}
          </AnimatePresence>
        </>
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

      {/* Calm, Ignorable Autonomous Micro-Notice (with optional Inspect / Undo) */}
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

function nowTime() {
  return new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}
