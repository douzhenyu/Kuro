import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentDefinition,
  DreamStatus,
  EvolutionRecord,
  HabitDocument,
} from "@kuro/core";
import { KuroApiError, type KuroApiClient } from "../lib/api";
import { describeEvolutionError } from "./evolutionState";

/** The calm, ignorable bottom pill the shell renders. */
export interface MicroNotice {
  id: string;
  text: string;
  tone: "info" | "success" | "warning";
  /** A dismissible "Inspect" action, when the notice points at a commit. */
  onInspect?: () => void;
  /** A dismissible "Undo" action, when the notice names a reversible change. */
  onUndo?: () => void;
}

export interface EvolutionShellState {
  habits: HabitDocument[];
  agents: AgentDefinition[];
  evolutions: EvolutionRecord[];
  loading: boolean;
  error: string | null;
  /** The commit a micro-notice's Inspect action asked the Timeline to open. */
  focusedEvolutionId: string | null;
  /** The Evolution whose rollback or lock toggle is in flight. */
  pendingEvolutionId: string | null;
  notice: MicroNotice | null;
  hasRecentEvolution: boolean;
  /**
   * True when a rollback was refused with `401 unauthorized`: the shell must
   * offer the in-session unlock right there and retry the SAME revert.
   */
  controlTokenRequired: boolean;
  /** True while the retried rollback is in flight after the unlock. */
  controlTokenSubmitting: boolean;
  /** Slow-cadence idle Dream status; null until the first read succeeds. */
  dream: DreamStatus | null;
  /** True while an explicit Dream pass is running. */
  dreamRunning: boolean;
}

export interface EvolutionShellActions {
  refresh(): Promise<void>;
  /** Timeline row → one-click `git revert` (a human control action). */
  revert(evolution: EvolutionRecord): Promise<void>;
  /** Lock or unlock the refined Habit/Agent against autonomous edits. */
  toggleTargetLock(evolution: EvolutionRecord): Promise<void>;
  /** Clear a notice the user dismissed. */
  dismissNotice(): void;
  /** Acknowledge the Timeline pulse once the page has been opened. */
  clearRecentEvolution(): void;
  /** Unlock the Daemon's control token in memory and retry the blocked revert. */
  unlockControlToken(token: string): Promise<void>;
  /** Close the unlock prompt without retrying. */
  dismissControlTokenPrompt(): void;
  /** Explicitly invoke one idle Dream consolidation pass. */
  runDream(): Promise<void>;
  /** Re-read the Dream status (the Timeline polls this while visible). */
  refreshDream(): Promise<void>;
}

export interface EvolutionController {
  state: EvolutionShellState;
  actions: EvolutionShellActions;
}

export interface UseEvolutionOptions {
  /** Called when an Inspect action should route the shell to the Timeline. */
  onOpenTimeline?: (evolutionId: string) => void;
}

const NOTICE_DURATION_MS = 5_500;
const APPLIED_NOTICE_DURATION_MS = 12_000;

/**
 * The autonomous-evolution slice of the app shell: the live Home Repo assets the
 * Timeline needs, the Evolution list, the rollback/lock actions, and the quiet
 * micro-notice driven by the Daemon's Evolution event stream.
 *
 * Kept out of `App.tsx` so the shell only routes between pages, exactly like
 * `useWorkbench` owns Mission state.
 */
export function useEvolution(
  api: KuroApiClient,
  options: UseEvolutionOptions = {},
): EvolutionController {
  const [habits, setHabits] = useState<HabitDocument[]>([]);
  const [agents, setAgents] = useState<AgentDefinition[]>([]);
  const [evolutions, setEvolutions] = useState<EvolutionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [focusedEvolutionId, setFocusedEvolutionId] = useState<string | null>(
    null,
  );
  const [pendingEvolutionId, setPendingEvolutionId] = useState<string | null>(
    null,
  );
  const [notice, setNotice] = useState<MicroNotice | null>(null);
  const [hasRecentEvolution, setHasRecentEvolution] = useState(false);
  const [controlTokenRequired, setControlTokenRequired] = useState(false);
  const [controlTokenSubmitting, setControlTokenSubmitting] = useState(false);
  const [dream, setDream] = useState<DreamStatus | null>(null);
  const [dreamRunning, setDreamRunning] = useState(false);
  const noticeTimerRef = useRef<number | null>(null);
  /** The rollback a 401 interrupted, retried once the token is unlocked. */
  const pendingRevertRef = useRef<EvolutionRecord | null>(null);
  /** True when a 401 interrupted an explicit Dream pass. */
  const pendingDreamRef = useRef(false);
  /** The latest `runDream`, so the unlock flow can retry it without a cycle. */
  const runDreamRef = useRef<() => Promise<void>>(async () => undefined);

  const showNotice = useCallback(
    (next: Omit<MicroNotice, "id">, durationMs = NOTICE_DURATION_MS) => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
      const id = `notice-${Date.now()}`;
      setNotice({ id, ...next });
      noticeTimerRef.current = window.setTimeout(() => {
        setNotice((current) => (current?.id === id ? null : current));
      }, durationMs);
    },
    [],
  );

  useEffect(
    () => () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    },
    [],
  );

  const refresh = useCallback(async () => {
    try {
      const [snapshot, evolutions, dreamStatus] = await Promise.all([
        api.getHomeRepo(),
        api.listEvolutions(),
        api.getDreamStatus().catch(() => null),
      ]);
      setHabits(snapshot.habits);
      setAgents(snapshot.agents);
      setEvolutions(evolutions);
      if (dreamStatus !== null) setDream(dreamStatus);
      setError(null);
    } catch (cause) {
      setError(describeEvolutionError(cause));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const revert = useCallback(
    async (evolution: EvolutionRecord) => {
      setPendingEvolutionId(evolution.id);
      try {
        const reverted = await api.revertEvolution(
          evolution.id,
          "你在 Kuro 里一键撤销了该进化",
        );
        pendingRevertRef.current = null;
        await refresh();
        showNotice(
          {
            text: `已 git revert ${reverted.commitHash.slice(0, 7)}：${reverted.title}`,
            tone: "success",
          },
          4_000,
        );
      } catch (cause) {
        // A fresh session holds no control token yet: open the in-context unlock
        // and retry this exact revert after the token is set, instead of leaving
        // the user with guidance text and no way to act.
        if (cause instanceof KuroApiError && cause.code === "unauthorized") {
          pendingRevertRef.current = evolution;
          setControlTokenRequired(true);
          return;
        }
        // A definitive refusal (conflict, dirty document, …) ends the unlock
        // flow instead of leaving the prompt waiting for a retry.
        pendingRevertRef.current = null;
        showNotice(
          { text: describeEvolutionError(cause), tone: "warning" },
          8_000,
        );
      } finally {
        setPendingEvolutionId(null);
      }
    },
    [api, refresh, showNotice],
  );

  const unlockControlToken = useCallback(
    async (token: string) => {
      api.setControlToken(token);
      const pending = pendingRevertRef.current;
      if (pending === null) {
        if (pendingDreamRef.current) {
          pendingDreamRef.current = false;
          setControlTokenRequired(false);
          await runDreamRef.current();
          return;
        }
        setControlTokenRequired(false);
        return;
      }
      // The prompt stays MOUNTED while the retried rollback is in flight, so its
      // pending state is genuinely observable; it closes only once the retry
      // settled, and a second 401 keeps it open for another attempt.
      setControlTokenSubmitting(true);
      try {
        await revert(pending);
      } finally {
        setControlTokenSubmitting(false);
        setControlTokenRequired(pendingRevertRef.current !== null);
      }
    },
    [api, revert],
  );

  const dismissControlTokenPrompt = useCallback(() => {
    const cancelled = pendingRevertRef.current !== null || pendingDreamRef.current;
    pendingRevertRef.current = null;
    pendingDreamRef.current = false;
    setControlTokenRequired(false);
    if (cancelled) {
      showNotice(
        {
          text: "已取消回滚：该操作需要 control token，进化仍然生效。",
          tone: "warning",
        },
        5_000,
      );
    }
  }, [showNotice]);

  const toggleTargetLock = useCallback(
    async (evolution: EvolutionRecord) => {
      setPendingEvolutionId(evolution.id);
      try {
        if (evolution.targetKind === "habit") {
          const habit = habits.find(
            (candidate) => candidate.id === evolution.targetId,
          );
          if (!habit) return;
          await api.setHabitLocked(habit.id, !habit.locked, habit.revision);
          showNotice(
            {
              text: habit.locked
                ? `已解锁「${habit.title}」，交回 Kuro 自动托管`
                : `已锁定「${habit.title}」为铁律（自主 RSI 永不修改）`,
              tone: "success",
            },
            3_500,
          );
        } else {
          const agent = agents.find(
            (candidate) => candidate.id === evolution.targetId,
          );
          if (!agent) return;
          await api.setAgentLocked(agent.id, !agent.locked, agent.revision);
          showNotice(
            {
              text: agent.locked
                ? `已解锁 Agent「${agent.name}」，交回 Kuro 自动托管`
                : `已锁定 Agent「${agent.name}」，自主 RSI 永不修改`,
              tone: "success",
            },
            3_500,
          );
        }
        await refresh();
      } catch (cause) {
        showNotice(
          { text: describeEvolutionError(cause), tone: "warning" },
          8_000,
        );
      } finally {
        setPendingEvolutionId(null);
      }
    },
    [agents, api, habits, refresh, showNotice],
  );

  const refreshDream = useCallback(async () => {
    try {
      setDream(await api.getDreamStatus());
    } catch {
      // A status read is advisory; a transient failure must never blank the
      // Timeline or raise a notification.
    }
  }, [api]);

  const runDream = useCallback(async () => {
    if (dream?.enabled === false) return;
    pendingDreamRef.current = false;
    setDreamRunning(true);
    try {
      const { dream: next, result } = await api.runDream();
      setDream(next);
      if (result.status === "skipped") {
        showNotice(
          {
            text: `Dream 暂缓：${result.reason ?? "当前不适合整合"}`,
            tone: "warning",
          },
          7_000,
        );
        return;
      }
      if (result.deferred) {
        await refresh();
        showNotice(
          {
            text:
              result.applied.length > 0
                ? `Dream 已暂缓剩余整理，先提交了 ${result.applied.length} 条。`
                : "Dream 已暂缓：任务在整合过程中开始运行。",
            tone: "warning",
          },
          7_000,
        );
        return;
      }
      if (result.status === "failed") {
        showNotice(
          {
            text: `Dream 失败：${result.reason ?? "Home Repo 读取/写入失败"}`,
            tone: "warning",
          },
          9_000,
        );
        return;
      }
      if (result.applied.length === 0) {
        showNotice(
          {
            text: "Dream 完成：Home Repo 里没有需要合并、消解或归档的知识。",
            tone: "info",
          },
          6_000,
        );
        return;
      }
      await refresh();
      showNotice(
        {
          text: `Dream 整合了 ${result.applied.length} 条知识，已写入 Home Repo。`,
          tone: "success",
        },
        8_000,
      );
    } catch (cause) {
      if (cause instanceof KuroApiError && cause.code === "unauthorized") {
        pendingDreamRef.current = true;
        setControlTokenRequired(true);
        return;
      }
      showNotice(
        { text: describeEvolutionError(cause), tone: "warning" },
        9_000,
      );
    } finally {
      setDreamRunning(false);
    }
  }, [api, dream?.enabled, refresh, showNotice]);
  runDreamRef.current = runDream;

  const onOpenTimeline = options.onOpenTimeline;

  /**
   * Live Evolution events. Applying an Evolution is intentionally quiet: one
   * dismissible notice, no modal, and no badge that demands attention.
   */
  useEffect(() => {
    return api.streamEvolutionEvents({
      onEvent: (event) => {
        void refresh();
        if (event.evolution === null) return;
        const evolution = event.evolution;
        if (event.type === "evolution.applied") {
          setHasRecentEvolution(true);
          const isDream = evolution.origin === "dream";
          const isOnboarding = evolution.origin === "onboarding";
          showNotice(
            {
              text: isDream
                ? `Kuro 空闲整合：${evolution.title}`
                : isOnboarding
                  ? `已从本地历史导入：${evolution.title}`
                  : `Kuro 自主沉淀：${evolution.title}`,
              tone: "info",
              onInspect: () => {
                setFocusedEvolutionId(evolution.id);
                setHasRecentEvolution(false);
                onOpenTimeline?.(evolution.id);
              },
              onUndo: () => {
                void revert(evolution);
              },
            },
            APPLIED_NOTICE_DURATION_MS,
          );
          return;
        }
        if (event.type === "evolution.auto-reverted") {
          showNotice(
            {
              text: `检测到退化，已自动 git revert：${evolution.title}`,
              tone: "warning",
            },
            7_000,
          );
          return;
        }
        if (event.type === "evolution.revert-failed") {
          showNotice(
            {
              text: `回滚失败，进化仍然生效：${event.reason ?? "未知原因"}`,
              tone: "warning",
            },
            9_000,
          );
        }
      },
    });
  }, [api, onOpenTimeline, refresh, revert, showNotice]);

  const actions = useMemo<EvolutionShellActions>(
    () => ({
      refresh,
      revert,
      toggleTargetLock,
      dismissNotice: () => setNotice(null),
      clearRecentEvolution: () => setHasRecentEvolution(false),
      unlockControlToken,
      dismissControlTokenPrompt,
      runDream,
      refreshDream,
    }),
    [
      dismissControlTokenPrompt,
      refresh,
      refreshDream,
      revert,
      runDream,
      toggleTargetLock,
      unlockControlToken,
    ],
  );

  return {
    state: {
      habits,
      agents,
      evolutions,
      loading,
      error,
      focusedEvolutionId,
      pendingEvolutionId,
      notice,
      hasRecentEvolution,
      controlTokenRequired,
      controlTokenSubmitting,
      dream,
      dreamRunning,
    },
    actions,
  };
}
