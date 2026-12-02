import type {
  ContextBudget,
  Habit,
  HandoffPacket,
  HarnessId,
  Pin,
  Skill,
  ThreadBrief,
} from "./domain.ts";
import type {
  ContextRule,
  ContextSkill,
  ContextTurn,
  HandoffReason,
  MissionResumeMode,
} from "./continuity.ts";

export const DEFAULT_CONTEXT_CAP_TOKENS = 4000;

/**
 * Share of the runtime budget reserved for the static prefix (Agent role +
 * Habits + Skills). Resolving the prefix against a fixed share rather than the
 * per-turn total is what makes it byte-stable while volatile layers grow.
 */
export const STATIC_CONTEXT_SHARE = 0.6;

/** Canonical turns injected as continuity context (most recent last). */
export const MAX_RECENT_CONTEXT_TURNS = 6;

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
 * Full text of an explicit user constraint, or `null` when the message holds
 * no correction signal. Pins keep the whole statement: a truncated guardrail
 * is no guardrail once it crosses a Harness handoff.
 */
export function extractPinText(message: string): string | null {
  const trimmed = message.trim();
  if (trimmed.length < 4) return null;
  return CORRECTION_PATTERNS.some((re) => re.test(trimmed)) ? trimmed : null;
}

/**
 * Lightweight friction/correction detector used by Kuro's autonomous engine
 * to silently extract and re-anchor hard thread constraints without nagging the user.
 */
export function detectPinCandidate(message: string): string | null {
  const full = extractPinText(message);
  if (!full) return null;
  return full.length > 72 ? `${full.slice(0, 72)}…` : full;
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

export interface CompileMissionContextInput {
  missionId: string;
  agent: {
    id: string;
    role: string;
    instructions: string;
  };
  /** The current user request; volatile and therefore always last. */
  objective: string;
  habits: ContextRule[];
  skills: ContextSkill[];
  pins: Array<{ id: string; text: string; locked?: boolean }>;
  brief: ThreadBrief;
  recentTurns: ContextTurn[];
  /** Continuity delivery mode; `native_resume` keeps the volatile suffix lean. */
  mode?: MissionResumeMode;
  /**
   * Undelivered Leader synchronization notices. They are rendered in the
   * VOLATILE suffix of a `native_resume` turn only: that turn sends neither the
   * Mission Brief nor the whole transcript, so this is its only view of a notice.
   * A `fresh`/`handoff` turn already rebuilds the Brief and canonical turns,
   * which carry the notice, so rendering it again would duplicate it.
   */
  syncNotices?: readonly string[];
  handoff: {
    fromHarness: HarnessId;
    toHarness: HarnessId;
    reason: HandoffReason;
  } | null;
  capTokens?: number;
}

/**
 * The auditable output of the Context Compiler. `staticPrefix` depends only on
 * the Agent role and included Habits/Skills, so identical inputs are byte-for-byte
 * identical across consecutive turns regardless of volatile Mission state.
 */
export interface CompiledMissionContext {
  missionId: string;
  staticPrefix: string;
  volatileSuffix: string;
  prompt: string;
  staticPrefixHash: string;
  contentHash: string;
  tokenEstimate: number;
  capTokens: number;
  includedRuleIds: string[];
  excludedRuleIds: string[];
  includedSkillIds: string[];
}

/**
 * Compiles a Mission turn's context in strict prefix-first order (ADR-0008):
 * Agent role, Global Habits, Project Habits, and attached Skills are static;
 * the Mission Brief, every Pin, handoff bundle, recent turns, and the current
 * request are volatile. Low-priority Habits are filtered from the static prefix
 * under the runtime budget but stay untouched in the Home Repo.
 */
export function compileMissionContext(
  input: CompileMissionContextInput,
): CompiledMissionContext {
  const capTokens = input.capTokens ?? DEFAULT_CONTEXT_CAP_TOKENS;
  const agentText = renderAgent(input.agent);
  const skillsText = renderSkills(input.skills);
  const staticBudget = Math.max(
    0,
    Math.floor(capTokens * STATIC_CONTEXT_SHARE),
  );
  let remaining =
    staticBudget - estimateTokens(agentText) - estimateTokens(skillsText);

  // Budget selection is independent of volatile layers, so the chosen Habit set
  // (and therefore the prefix bytes) cannot change merely because a Mission
  // accumulated more turns or Pins between two consecutive compiles.
  // Priority tiers are strictly monotonic: once a higher-priority Habit cannot
  // fit, no lower-priority Habit is admitted ahead of it.
  const candidates = [...input.habits].sort(compareRulesForBudget);
  const included: ContextRule[] = [];
  const excluded: ContextRule[] = [];
  let lowestFailedPriorityRank = Number.POSITIVE_INFINITY;
  for (const rule of candidates) {
    const rank = priorityRank(rule);
    if (rank > lowestFailedPriorityRank) {
      excluded.push(rule);
      continue;
    }
    const cost = estimateTokens(renderRule(rule));
    if (cost <= remaining) {
      included.push(rule);
      remaining -= cost;
    } else {
      excluded.push(rule);
      lowestFailedPriorityRank = Math.min(lowestFailedPriorityRank, rank);
    }
  }

  const includedGlobal = included
    .filter((rule) => rule.scope === "global")
    .sort(compareRulesForEmission);
  const includedProject = included
    .filter((rule) => rule.scope === "project")
    .sort(compareRulesForEmission);

  const staticPrefix = [
    agentText,
    renderHabitGroup("Global habits", includedGlobal),
    renderHabitGroup("Project habits", includedProject),
    skillsText,
  ]
    .filter((section) => section.length > 0)
    .join("\n\n");

  const mode: MissionResumeMode =
    input.mode ?? (input.handoff ? "handoff" : "fresh");
  const volatileSections: string[] = [];
  if (mode === "handoff" && input.handoff) {
    volatileSections.push(renderHandoff(input, included, input.skills));
    volatileSections.push(renderTurns(input.recentTurns));
  } else if (mode === "native_resume") {
    // Native resume already holds the prior session history; keep the static
    // prefix cache-hot and send only active Pins plus the new turn request.
    volatileSections.push(renderPins(input.pins));
  } else {
    volatileSections.push(renderBrief(input.brief));
    volatileSections.push(renderPins(input.pins));
    volatileSections.push(renderTurns(input.recentTurns));
  }
  // Only a `native_resume` turn needs the dedicated synchronization section: a
  // `fresh`/`handoff` turn already renders the durable Mission Brief and the
  // canonical transcript turns, which contain the very same notice. Rendering it
  // here as well would print one notice twice in one prompt.
  if (mode === "native_resume") {
    volatileSections.push(renderSyncNotices(input.syncNotices));
  }
  volatileSections.push(renderObjective(input.objective));

  const volatileSuffix = volatileSections
    .filter((section) => section.length > 0)
    .join("\n\n");
  const prompt = [staticPrefix, volatileSuffix]
    .filter((section) => section.length > 0)
    .join("\n\n");

  return {
    missionId: input.missionId,
    staticPrefix,
    volatileSuffix,
    prompt,
    staticPrefixHash: stableHash(staticPrefix),
    contentHash: stableHash(prompt),
    tokenEstimate: estimateTokens(prompt),
    capTokens,
    includedRuleIds: included.map((rule) => rule.id).sort(),
    excludedRuleIds: excluded.map((rule) => rule.id).sort(),
    includedSkillIds: input.skills.map((skill) => skill.id).sort(),
  };
}

/** Deterministic 64-bit FNV-1a hash as 16 lowercase hex characters. */
export function stableHash(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

function compareRulesForBudget(a: ContextRule, b: ContextRule): number {
  // High priority survives first regardless of scope; locked rules win ties so
  // a user's ironclad guardrail is the last thing a budget can displace.
  return (
    priorityRank(a) - priorityRank(b) ||
    Number(b.locked) - Number(a.locked) ||
    scopeRank(a) - scopeRank(b) ||
    a.id.localeCompare(b.id)
  );
}

function compareRulesForEmission(a: ContextRule, b: ContextRule): number {
  return a.id.localeCompare(b.id);
}

function priorityRank(rule: ContextRule): number {
  return rule.priority === "high" ? 0 : 1;
}

function scopeRank(rule: ContextRule): number {
  return rule.scope === "global" ? 0 : 1;
}

function renderAgent(agent: CompileMissionContextInput["agent"]): string {
  const lines = [`# Agent role: ${agent.role.trim()}`];
  const instructions = agent.instructions.trim();
  if (instructions) lines.push("", instructions);
  return lines.join("\n");
}

function renderHabitGroup(label: string, rules: ContextRule[]): string {
  if (rules.length === 0) return "";
  return [`## ${label}`, "", rules.map(renderRule).join("\n\n")].join("\n");
}

function renderRule(rule: ContextRule): string {
  return [`### Habit [${rule.id}] ${rule.title}`, "", rule.body.trim()].join("\n");
}

function renderSkills(skills: ContextSkill[]): string {
  if (skills.length === 0) return "";
  const sorted = skills.slice().sort((a, b) => a.id.localeCompare(b.id));
  const rendered = sorted.map((skill) => {
    const body = skill.content?.trim();
    if (body) {
      return [`### Skill [${skill.id}] ${skill.name}`, "", body].join("\n");
    }
    return `- ${skill.name} (${skill.id})`;
  });
  return ["## Attached skills", "", rendered.join("\n\n")].join("\n");
}

function renderBrief(brief: ThreadBrief): string {
  const decisions = brief.settledDecisions.filter(
    (decision) => decision.trim().length > 0,
  );
  return [
    "## Mission brief",
    "",
    `Goal: ${brief.goal.trim()}`,
    "",
    "Settled decisions:",
    decisions.length > 0 ? decisions.map((item) => `- ${item}`).join("\n") : "- none",
    "",
    `Workspace state: ${brief.workspaceState.statusSummary.trim() || "unknown"}`,
    `Branch: ${brief.workspaceState.branch.trim() || "unknown"}`,
    `Modified files: ${
      brief.workspaceState.modifiedFiles.length > 0
        ? brief.workspaceState.modifiedFiles.join(", ")
        : "none"
    }`,
  ].join("\n");
}

function formatPinLine(pin: { text: string; locked?: boolean }): string {
  const trimmed = pin.text.trim();
  return pin.locked ? `- [locked] ${trimmed}` : `- ${trimmed}`;
}

function renderPins(pins: Array<{ id: string; text: string; locked?: boolean }>): string {
  if (pins.length === 0) return "";
  // No truncation and no budgeting: a Pin is a hard constraint.
  return [
    "## Mission pins (all hard constraints)",
    "",
    ...pins.map(formatPinLine),
  ].join("\n");
}

function renderHandoff(
  input: CompileMissionContextInput,
  activeHabits: ContextRule[],
  skills: ContextSkill[],
): string {
  const handoff = input.handoff;
  if (!handoff) return "";
  const brief = renderBrief(input.brief).replace(/^## Mission brief\n\n/, "");
  return [
    "## Handoff Packet",
    "",
    `Reason: ${handoff.reason}`,
    `From Harness: ${handoff.fromHarness}`,
    `To Harness: ${handoff.toHarness}`,
    "",
    "### Mission brief",
    "",
    brief,
    "",
    "### Pins (all hard constraints)",
    "",
    ...(input.pins.length > 0 ? input.pins.map(formatPinLine) : ["- none"]),
    "",
    "### Active habits",
    "",
    // Full Habit bodies are already emitted once in the static prefix above;
    // list the included IDs + titles here to avoid doubling static tokens.
    ...(activeHabits.length > 0
      ? activeHabits
          .slice()
          .sort(compareRulesForEmission)
          .map((rule) => `- [${rule.id}] ${rule.title}`)
      : ["- none"]),
    "",
    "### Attached skills",
    "",
    ...(skills.length > 0
      ? skills
          .slice()
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((skill) => `- ${skill.id} (${skill.name})`)
      : ["- none"]),
  ].join("\n");
}

function renderTurns(turns: ContextTurn[]): string {
  if (turns.length === 0) return "";
  const recent = turns.slice(-MAX_RECENT_CONTEXT_TURNS);
  return [
    "## Recent canonical turns",
    "",
    ...recent.map(
      (turn) => `### ${turn.role}\n\n${turn.content.trim() || "(empty)"}`,
    ),
  ].join("\n\n");
}

function renderObjective(objective: string): string {
  const trimmed = objective.trim();
  if (!trimmed) return "";
  return ["## Current request", "", trimmed].join("\n");
}

function renderSyncNotices(notices: readonly string[] | undefined): string {
  const delivered = (notices ?? [])
    .map((notice) => notice.trim())
    .filter((notice) => notice.length > 0);
  if (delivered.length === 0) return "";
  return [
    "## Leader synchronization notices (delivered since the last Leader turn)",
    "",
    ...delivered.map((notice) => `- ${notice.replace(/\n/g, "\n  ")}`),
  ].join("\n");
}
