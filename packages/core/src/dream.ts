import type { HabitDocument } from "./workspace.ts";
import type { EvolutionRecord } from "./evolution.ts";
import { evaluateAuthorityGate } from "./evolution.ts";

/**
 * Idle `Dream` consolidation (CONTEXT.md, ADR-0005): a slow-cadence pass that
 * audits accumulated `Home Repo` knowledge and proposes merge / conflict /
 * archive actions from EVIDENCE, never from "this rule has not been used
 * lately".
 *
 * The module is pure and deterministic, exactly like `evolution.ts`: the
 * Daemon performs the Git write, but the policy that decides what may be merged,
 * resolved, or archived is shared by the Daemon, the Desktop UI, and the tests.
 *
 * The single most important invariant lives in `analyzeDreamPlan()`: a rule that
 * was merely filtered out by the runtime Context Budget is NEVER obsolescence.
 * Archiving requires an explicit deprecation marker in the rule itself.
 */

/** The three consolidation shapes idle Dream may perform. */
export const DREAM_ACTION_KINDS = ["merge", "resolve-conflict", "archive"] as const;

export type DreamActionKind = (typeof DREAM_ACTION_KINDS)[number];

/** The minimum number of characters a rule must have to be consolidated. */
export const MIN_DREAM_RULE_LENGTH = 6;

/** The most actions one Dream pass may commit, keeping a pass reviewable. */
export const MAX_DREAM_ACTIONS = 8;

/** Why a rule was not consolidated; surfaced so a pass explains itself. */
export interface DreamSkip {
  kind: DreamActionKind | "analysis";
  habitId: string | null;
  text: string | null;
  reason: string;
}

/** How an idle Dream pass was admitted (the timer, or an explicit user click). */
export type DreamTrigger = "idle" | "manual";

/** Everything one Dream pass did, or why it declined to act (HTTP contract). */
export interface DreamRunResult {
  id: string;
  triggeredBy: DreamTrigger;
  status: "completed" | "skipped";
  reason: string | null;
  startedAt: string;
  finishedAt: string;
  activeMissionCount: number;
  scannedRuleCount: number;
  budgetOnlyRuleCount: number;
  applied: EvolutionRecord[];
  skipped: DreamSkip[];
  failures: { key: string; reason: string }[];
}

/** The live status the Desktop Timeline renders (HTTP contract). */
export interface DreamStatus {
  enabled: boolean;
  running: boolean;
  cadence: "idle";
  intervalMs: number;
  activeMissionCount: number;
  idle: boolean;
  nextRunAt: string | null;
  lastRun: DreamRunResult | null;
}

/** The usage evidence one Home Repo rule carries (Context Snapshot provenance). */
export interface DreamRuleEvidence {
  /** How many compiled Context Snapshots actually admitted this Habit. */
  includedCount: number;
  /** How many snapshots filtered it out because of runtime budget pressure. */
  excludedByBudgetCount: number;
  /** Friction observed while the rule was in force. */
  frictionCount: number;
  /** The newest snapshot instant the rule was admitted at, if any. */
  lastIncludedAt: string | null;
}

/** One rule line as `Dream` sees it: text plus provenance, never a document. */
export interface DreamRule {
  habitId: string;
  habitTitle: string;
  relativePath: string;
  locked: boolean;
  /** The exact trimmed line, including its Markdown list marker. */
  text: string;
  /** Stable comparison form (list marker, case, whitespace, punctuation). */
  normalized: string;
  evidence: DreamRuleEvidence;
  /**
   * True when the line is a user-protective rule (approval, permissions,
   * safety, destructive actions). Such a line is NEVER a consolidation target.
   */
  protected: boolean;
}

/** One deterministic consolidation action the Daemon may commit atomically. */
export interface DreamAction {
  /** Stable identity within one plan; also used for the commit trailer. */
  key: string;
  kind: DreamActionKind;
  /** The document that loses the line (the only document the commit touches). */
  habitId: string;
  habitTitle: string;
  relativePath: string;
  /** The exact existing line the action removes. */
  targetText: string;
  /**
   * For `merge` and `resolve-conflict`: the rule that is kept instead. For
   * `archive` this is `null` (the full text stays in the commit and its record).
   */
  survivor: {
    habitId: string;
    habitTitle: string;
    relativePath: string;
    text: string;
  } | null;
  rationale: string;
  evidence: DreamRuleEvidence;
}

export interface DreamPlan {
  actions: DreamAction[];
  skipped: DreamSkip[];
  /** Rules inspected (unlocked, non-empty, non-code). */
  scannedRuleCount: number;
  /**
   * Rules that were only ever excluded by runtime Context Budget pressure. They
   * are reported, never acted on, so the "budget is not obsolescence" invariant
   * is observable in the plan itself.
   */
  budgetOnlyRuleCount: number;
}

export interface DreamAnalysisInput {
  habits: readonly Pick<
    HabitDocument,
    "id" | "title" | "body" | "locked"
  >[];
  /** Home-Repo-relative path per habit id; defaults to `habits/<id>.md`. */
  relativePaths?: Readonly<Record<string, string>>;
  usage: readonly {
    habitId: string;
    evidence: DreamRuleEvidence;
  }[];
  maxActions?: number;
}

const EMPTY_EVIDENCE: DreamRuleEvidence = {
  includedCount: 0,
  excludedByBudgetCount: 0,
  frictionCount: 0,
  lastIncludedAt: null,
};

const MARKDOWN_HEADING = /^#{1,6}\s+/;
const FENCE = /^(```|~~~)/;
const LIST_MARKER = /^(?:[-*+]|\d+[.)])\s+/;

/** A user-protective rule Dream may never merge away, resolve, or archive. */
const PROTECTED_RULE_PATTERNS: readonly RegExp[] = [
  /\bwithout\s+(?:explicit\s+)?(?:user\s+)?(?:asking|confirmation|approval|permission|consent)\b/i,
  /\b(?:approval|confirmation|permission|consent|sign-?off)\b/i,
  /\b(?:safety|guardrail|permission\s+gate|approval\s+boundary|locked?)\b/i,
  /\b(?:destructive|irreversible|secrets?|credentials?|production|prod)\b/i,
  /\brm\s+-[a-z]*[rf][a-z]*\b/i,
  /\bpush\s+(?:--force|-f)\b|\bforce[\s-]?push\b|\breset\s+--hard\b|\bdrop\s+(?:table|database|schema)\b|\btruncate\s+table\b|\bchmod\s+777\b/i,
  /\b(?:never|must\s+not|mustn'?t|do\s+not|don'?t|should\s+not|shouldn'?t|cannot|can'?t)\s+(?:ever\s+)?(?:run|delete|remove|overwrite|push|commit|merge|deploy|modify|drop|truncate|exec(?:ute)?|force)\b/i,
  /\b(?:always|must|require[sd]?)\s+(?:ask|confirm|approve|review|wait)\b/i,
  /(?:确认|批准|授权|权限|安全|护栏|破坏性|禁止|不得|未经)/,
];

/**
 * The explicit deprecation marker that is the ONLY trigger for `archive`.
 * A marker must open the rule itself (`[obsolete] …`, `deprecated: …`,
 * `已废弃：…`); an ordinary rule that merely mentions the word "deprecated"
 * ("never use deprecated APIs") is not itself obsolete.
 */
const OBSOLETE_MARKER =
  /^(?:\[(?:obsolete|deprecated|superseded)\]|(?:obsolete|deprecated|superseded|retired)\s*[:：]|已废弃\s*[:：]?|已过时\s*[:：]?|不再适用\s*[:：]?)/i;

/** Leading polarity tokens that make two rules contradict each other. */
const POLARITY_PREFIX =
  /^(?:always|never|do\s+not|don't|must\s+not|mustn't|should\s+not|shouldn't|avoid|禁止|不要|不得|别再|总是|始终)\s+/i;

/** True when the line protects the user and therefore may never be touched. */
export function isDreamProtectedRule(text: string): boolean {
  if (PROTECTED_RULE_PATTERNS.some((pattern) => pattern.test(text))) return true;
  const gate = evaluateAuthorityGate(text);
  return gate.permissionEscalation || gate.safetyGuardrail;
}

/** The comparison form of one rule line. */
export function normalizeDreamRule(text: string): string {
  return text
    .trim()
    .replace(LIST_MARKER, "")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[.;,，。；：:]+$/u, "")
    .trim()
    .toLowerCase();
}

/** True when the rule was ONLY ever filtered out by runtime budget pressure. */
export function isBudgetOnlyExclusion(evidence: DreamRuleEvidence): boolean {
  return (
    evidence.includedCount === 0 &&
    evidence.excludedByBudgetCount > 0 &&
    evidence.frictionCount === 0
  );
}

/** True when the rule opens with an explicit deprecation marker. */
export function isExplicitlyObsolete(text: string): boolean {
  return OBSOLETE_MARKER.test(text.trim().replace(LIST_MARKER, "").trim());
}

/** The polarity and core predicate of a rule line. */
function polarityOf(text: string): { negative: boolean; core: string } {
  const normalized = normalizeDreamRule(text);
  const negative =
    /^(?:never|do\s+not|don't|must\s+not|mustn't|should\s+not|shouldn't|avoid)\b/i.test(
      normalized,
    ) || /^(?:禁止|不要|不得|别再)/.test(normalized);
  const core = normalized.replace(POLARITY_PREFIX, "").trim();
  return { negative, core };
}

/** Deterministic "is the same rule already here?" key. */
function ruleKey(rule: Pick<DreamRule, "habitId" | "normalized">): string {
  return `${rule.habitId}::${rule.normalized}`;
}

/** Survivor order: usage evidence first, then a stable document order. */
function compareSurvivors(left: DreamRule, right: DreamRule): number {
  if (left.evidence.includedCount !== right.evidence.includedCount) {
    return right.evidence.includedCount - left.evidence.includedCount;
  }
  if (left.evidence.excludedByBudgetCount !== right.evidence.excludedByBudgetCount) {
    return left.evidence.excludedByBudgetCount - right.evidence.excludedByBudgetCount;
  }
  const leftAt = left.evidence.lastIncludedAt ?? "";
  const rightAt = right.evidence.lastIncludedAt ?? "";
  if (leftAt !== rightAt) return rightAt.localeCompare(leftAt);
  if (left.habitId !== right.habitId) return left.habitId.localeCompare(right.habitId);
  return 0;
}

/** Extract the rules of every habit body, skipping headings and code fences. */
function rulesOf(
  habits: DreamAnalysisInput["habits"],
  relativePaths: Readonly<Record<string, string>>,
  usage: ReadonlyMap<string, DreamRuleEvidence>,
): DreamRule[] {
  const rules: DreamRule[] = [];
  for (const habit of habits) {
    if (habit.locked) continue;
    const relativePath =
      relativePaths[habit.id] ??
      `habits/${habit.id}.md`;
    let inFence = false;
    for (const rawLine of habit.body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (FENCE.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence || line.length === 0) continue;
      if (MARKDOWN_HEADING.test(line)) continue;
      const text = line;
      const normalized = normalizeDreamRule(text);
      if (normalized.length < MIN_DREAM_RULE_LENGTH) continue;
      rules.push({
        habitId: habit.id,
        habitTitle: habit.title,
        relativePath,
        locked: false,
        text,
        normalized,
        evidence: usage.get(habit.id) ?? EMPTY_EVIDENCE,
        protected: isDreamProtectedRule(text),
      });
    }
  }
  return rules;
}

/**
 * Plans ONE slow-cadence consolidation pass. Deterministic: the same Home Repo
 * and the same Context Snapshot usage evidence always produce the same actions
 * and the same skips.
 */
export function analyzeDreamPlan(input: DreamAnalysisInput): DreamPlan {
  const usage = new Map(
    input.usage.map((entry) => [entry.habitId, entry.evidence] as const),
  );
  const rules = rulesOf(input.habits, input.relativePaths ?? {}, usage);
  const skipped: DreamSkip[] = [];
  const actions: DreamAction[] = [];
  const maxActions = input.maxActions ?? MAX_DREAM_ACTIONS;

  // A rule that only the runtime budget ever excluded is explicitly remembered
  // as budget-only. It may still be a DUPLICATE or CONTRADICTION target (that is
  // independent evidence), but frequency alone never archives it.
  const budgetOnlyRuleCount = rules.filter(
    (rule) => isBudgetOnlyExclusion(rule.evidence),
  ).length;

  const protectedRules = rules.filter((rule) => rule.protected);
  for (const rule of protectedRules) {
    skipped.push({
      kind: "analysis",
      habitId: rule.habitId,
      text: rule.text,
      reason:
        "the rule protects approval, permissions, safety, or the user's boundary and is never a consolidation target",
    });
  }
  const candidates = rules.filter((rule) => !rule.protected);

  const sorted = [...candidates].sort(
    (left, right) =>
      left.normalized.localeCompare(right.normalized) ||
      left.habitId.localeCompare(right.habitId),
  );

  const addAction = (action: DreamAction): void => {
    if (actions.length >= maxActions) {
      skipped.push({
        kind: action.kind,
        habitId: action.habitId,
        text: action.targetText,
        reason: `the pass already reached its ${maxActions}-action reviewability cap`,
      });
      return;
    }
    actions.push(action);
  };

  // ---- 1. Duplicate rules ------------------------------------------------
  const byNormalized = new Map<string, DreamRule[]>();
  for (const rule of sorted) {
    const group = byNormalized.get(rule.normalized) ?? [];
    group.push(rule);
    byNormalized.set(rule.normalized, group);
  }
  const consumedForContradiction = new Set<string>();
  for (const group of byNormalized.values()) {
    if (group.length < 2) continue;
    const [survivor, ...losers] = [...group].sort(compareSurvivors);
    if (survivor === undefined) continue;
    for (const loser of losers) {
      // The exact line must be uniquely addressable in its own document.
      const sameDocCount = group.filter(
        (rule) => rule.habitId === loser.habitId && rule.text === loser.text,
      ).length;
      if (sameDocCount > 1) {
        skipped.push({
          kind: "merge",
          habitId: loser.habitId,
          text: loser.text,
          reason:
            "the exact line appears more than once in this document, so a one-line delta cannot address it safely",
        });
        continue;
      }
      consumedForContradiction.add(ruleKey(loser));
      addAction({
        key: `merge:${loser.habitId}:${loser.normalized}`,
        kind: "merge",
        habitId: loser.habitId,
        habitTitle: loser.habitTitle,
        relativePath: loser.relativePath,
        targetText: loser.text,
        survivor: {
          habitId: survivor.habitId,
          habitTitle: survivor.habitTitle,
          relativePath: survivor.relativePath,
          text: survivor.text,
        },
        rationale: `Duplicate rule already carried by ${survivor.habitId}; keep the copy with the stronger usage evidence and remove this one.`,
        evidence: loser.evidence,
      });
    }
  }

  // ---- 2. Contradictions -------------------------------------------------
  const byCore = new Map<string, DreamRule[]>();
  for (const rule of candidates) {
    if (consumedForContradiction.has(ruleKey(rule))) continue;
    // A rule removed by an earlier merge action is no longer a live pair.
    if (actions.some((action) => action.targetText === rule.text && action.habitId === rule.habitId)) {
      continue;
    }
    const polarity = polarityOf(rule.text);
    if (polarity.core.length < MIN_DREAM_RULE_LENGTH) continue;
    const key = `${polarity.core}`;
    const group = byCore.get(key) ?? [];
    group.push(rule);
    byCore.set(key, group);
  }
  const contradicted = new Set<string>();
  for (const group of byCore.values()) {
    if (group.length < 2) continue;
    const negative = group.filter((rule) => polarityOf(rule.text).negative);
    const positive = group.filter((rule) => !polarityOf(rule.text).negative);
    if (negative.length === 0 || positive.length === 0) continue;
    const [survivor, ...losers] = [...group]
      .filter((rule) => !contradicted.has(ruleKey(rule)))
      .sort(compareSurvivors);
    if (survivor === undefined) continue;
    for (const loser of losers) {
      if (polarityOf(loser.text).negative === polarityOf(survivor.text).negative) {
        continue;
      }
      const sameDocCount = candidates.filter(
        (rule) => rule.habitId === loser.habitId && rule.text === loser.text,
      ).length;
      if (sameDocCount > 1) continue;
      contradicted.add(ruleKey(loser));
      addAction({
        key: `resolve-conflict:${loser.habitId}:${loser.normalized}`,
        kind: "resolve-conflict",
        habitId: loser.habitId,
        habitTitle: loser.habitTitle,
        relativePath: loser.relativePath,
        targetText: loser.text,
        survivor: {
          habitId: survivor.habitId,
          habitTitle: survivor.habitTitle,
          relativePath: survivor.relativePath,
          text: survivor.text,
        },
        rationale: `This rule contradicts "${survivor.text}" in ${survivor.habitId}; keep the side with the stronger usage evidence and remove the contradictory line.`,
        evidence: loser.evidence,
      });
    }
  }

  // ---- 3. Explicitly obsolete entries ------------------------------------
  for (const rule of sorted) {
    if (!isExplicitlyObsolete(rule.text)) continue;
    if (actions.some((action) => action.habitId === rule.habitId && action.targetText === rule.text)) {
      continue;
    }
    const sameDocCount = candidates.filter(
      (candidate) => candidate.habitId === rule.habitId && candidate.text === rule.text,
    ).length;
    if (sameDocCount > 1) continue;
    addAction({
      key: `archive:${rule.habitId}:${rule.normalized}`,
      kind: "archive",
      habitId: rule.habitId,
      habitTitle: rule.habitTitle,
      relativePath: rule.relativePath,
      targetText: rule.text,
      survivor: null,
      rationale:
        "The rule carries an explicit deprecation marker, so it is genuinely obsolete; its full text stays in the reversible Dream commit and Evolution record.",
      evidence: rule.evidence,
    });
  }

  // Deterministic presentation order: action kind, then document, then line.
  const kindOrder: Record<DreamActionKind, number> = {
    merge: 0,
    "resolve-conflict": 1,
    archive: 2,
  };
  actions.sort(
    (left, right) =>
      kindOrder[left.kind] - kindOrder[right.kind] ||
      left.habitId.localeCompare(right.habitId) ||
      left.targetText.localeCompare(right.targetText),
  );

  return {
    actions,
    skipped,
    scannedRuleCount: rules.length,
    budgetOnlyRuleCount,
  };
}
