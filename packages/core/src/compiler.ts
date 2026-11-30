import type { ContextBudget, Habit, HandoffPacket, HarnessId, Pin, Skill, ThreadBrief } from "./domain.ts";

export const DEFAULT_CONTEXT_CAP_TOKENS = 4000;

export function estimateTokens(text: string): number {
  if (!text.trim()) return 0;
  // Rough mixed CJK/ASCII estimate suitable for live budget feedback
  return Math.max(8, Math.ceil(text.length * 0.65));
}

export function calculateContextBudget(params: {
  habits: Habit[];
  skills: Skill[];
  pins: Pin[];
  brief: ThreadBrief;
  capTokens?: number;
}): ContextBudget {
  const habitsTokens = params.habits
    .filter((h) => h.enabled)
    .reduce((sum, h) => sum + h.tokens, 0);

  const skillsTokens = params.skills
    .filter((s) => s.enabled)
    .reduce((sum, s) => sum + s.tokens, 0);

  const pinsTokens = params.pins.reduce((sum, p) => sum + estimateTokens(p.text), 0);

  const briefText = [
    params.brief.goal,
    ...params.brief.settledDecisions,
    params.brief.workspaceState.statusSummary,
  ].join(" ");
  const briefTokens = estimateTokens(briefText);

  const totalTokens = habitsTokens + skillsTokens + pinsTokens + briefTokens;
  const capTokens = params.capTokens ?? DEFAULT_CONTEXT_CAP_TOKENS;
  const percent = Math.min(100, Math.round((totalTokens / capTokens) * 100));

  return {
    habitsTokens,
    skillsTokens,
    pinsTokens,
    briefTokens,
    totalTokens,
    capTokens,
    percent,
  };
}

export function buildHandoffPacket(params: {
  id: string;
  fromHarness: HarnessId;
  toHarness: HarnessId;
  brief: ThreadBrief;
  pins: Pin[];
  habits: Habit[];
  skills: Skill[];
  recentTurnsIncluded?: number;
}): HandoffPacket {
  const activeHabits = params.habits.filter((h) => h.enabled);
  const activeSkills = params.skills.filter((s) => s.enabled);
  const budget = calculateContextBudget({
    habits: activeHabits,
    skills: activeSkills,
    pins: params.pins,
    brief: params.brief,
  });

  return {
    id: params.id,
    fromHarness: params.fromHarness,
    toHarness: params.toHarness,
    createdAt: new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }),
    brief: params.brief,
    includedPinIds: params.pins.map((p) => p.id),
    includedHabitIds: activeHabits.map((h) => h.id),
    includedSkillIds: activeSkills.map((s) => s.id),
    recentTurnsIncluded: params.recentTurnsIncluded ?? 4,
    totalTokens: budget.totalTokens + 320,
  };
}

const CORRECTION_PATTERNS = [
  /不要|别用|别动|别改|禁止|切记|记住|以后都|必须|一定不要|先.+再/,
  /\b(don't|do not|never|always|must|make sure|stop using)\b/i,
];

/**
 * Lightweight friction/correction detector used by Kuro's autonomous engine
 * to silently extract and re-anchor hard thread constraints without nagging the user.
 */
export function detectPinCandidate(message: string): string | null {
  const trimmed = message.trim();
  if (trimmed.length < 4) return null;
  const matched = CORRECTION_PATTERNS.some((re) => re.test(trimmed));
  if (!matched) return null;
  return trimmed.length > 72 ? `${trimmed.slice(0, 72)}…` : trimmed;
}

/**
 * Selects the lowest-utility unlocked Habit for autonomous pruning when
 * the context budget approaches its hard cap.
 */
export function findEvictableHabit(habits: Habit[]): Habit | null {
  const candidates = habits
    .filter((h) => !h.locked)
    .sort((a, b) => a.hits7d - b.hits7d || b.tokens - a.tokens);
  return candidates[0] ?? null;
}
