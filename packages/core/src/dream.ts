import type { HabitDocument } from "./workspace.ts";
import type { EvolutionRecord } from "./evolution.ts";
import {
  analyzeMarkdownDocument,
  evaluateAuthorityGate,
  isUserProtectiveRuleLine,
  normalizeRuleLineForMatch,
} from "./evolution.ts";

/**
 * Idle `Dream` consolidation (CONTEXT.md, ADR-0005, ADR-0013): a slow-cadence
 * pass that audits accumulated `Home Repo` knowledge and proposes merge /
 * conflict / archive actions from EVIDENCE, never from "this rule has not been
 * used lately".
 *
 * The module is pure and deterministic, exactly like `evolution.ts`: the Daemon
 * performs the Git write, but the policy that decides what may be merged,
 * resolved, or archived is shared by the Daemon, the Desktop UI, and the tests.
 *
 * Invariants enforced here:
 * - `locked` documents are never read;
 * - user-protective rules come from the ONE classifier in `evolution.ts`;
 * - runtime Context Budget exclusion is visibility only and never ranks rules;
 * - a global rule is never removed in favour of a project-scoped rule;
 * - archiving requires an explicit deprecation marker (or a duplicate/conflict
 *   that is independently evidenced), never low frequency.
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
  status: "completed" | "skipped" | "failed";
  reason: string | null;
  startedAt: string;
  finishedAt: string;
  activeMissionCount: number;
  scannedRuleCount: number;
  budgetOnlyRuleCount: number;
  /** True when a Mission became active mid-pass and remaining actions stopped. */
  deferred: boolean;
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
  /** The last unexpected Home Repo/store failure, if the pass could not run. */
  lastError: string | null;
}

/**
 * The usage evidence one Home Repo rule carries. `includedCount` and
 * `excludedByBudgetCount` are REPORTING ONLY: they must never rank a survivor
 * or decide a deletion. Outcome quality and an explicit marker do that.
 */
export interface DreamRuleEvidence {
  /** Visibility only: how many snapshots admitted the Habit. */
  includedCount: number;
  /** Visibility only: runtime budget pressure, never obsolescence. */
  excludedByBudgetCount: number;
  /** Missions that completed with a human acceptance and no harmful friction. */
  cleanOutcomeCount: number;
  /** Friction events observed while the rule was in force. */
  frictionCount: number;
  /** Failed / interrupted / rework-exhausted / blocked outcomes. */
  failureCount: number;
  /** Evolutions on the same target that a human or guardrail withdrew. */
  revertedCount: number;
  /** Newest snapshot instant the rule was admitted at, if any. */
  lastIncludedAt: string | null;
  /** Real attribution ids for the Timeline (never synthetic). */
  frictionIds: string[];
  contextSnapshotIds: string[];
}

/** One rule line as `Dream` sees it: text plus provenance, never a document. */
export interface DreamRule {
  habitId: string;
  habitTitle: string;
  relativePath: string;
  scope: "global" | "project";
  priority: "high" | "normal";
  locked: boolean;
  /** The exact trimmed line, including its Markdown list marker. */
  text: string;
  /** Stable comparison form (list marker, case, whitespace, punctuation). */
  normalized: string;
  evidence: DreamRuleEvidence;
  /** True when the line is a user-protective rule (never a target). */
  protected: boolean;
  /** Every non-empty body line, including notes, headings, and code fences. */
  documentLineCount: number;
}

/** One deterministic consolidation action the Daemon may commit atomically. */
export interface DreamAction {
  key: string;
  kind: DreamActionKind;
  /** The document that loses the line or is archived. */
  habitId: string;
  habitTitle: string;
  relativePath: string;
  scope: "global" | "project";
  priority: "high" | "normal";
  /** The exact existing line the action removes (also the archived body line). */
  targetText: string;
  /** 1-based occurrence for an in-document duplicate (null = unique line). */
  occurrence: number | null;
  /**
   * True when the losing Habit has exactly ONE rule line: it is archived
   * (`archived: true`) instead of leaving an empty body.
   */
  wholeDocument: boolean;
  /**
   * For `merge` and `resolve-conflict`: the rule that is kept instead. For
   * `archive` this is `null` (the full text stays in the commit and record).
   */
  survivor: {
    habitId: string;
    habitTitle: string;
    relativePath: string;
    text: string;
    scope: "global" | "project";
  } | null;
  rationale: string;
  evidence: DreamRuleEvidence;
  /** Internal execution order: in-document dedup before cross-document merge. */
  sequence: number;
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
    "id" | "title" | "body" | "locked" | "scope" | "priority" | "archived"
  >[];
  /** Home-Repo-relative path per habit id; defaults to `habits/<id>.md`. */
  relativePaths?: Readonly<Record<string, string>>;
  usage?: readonly {
    habitId: string;
    /** Per-rule evidence; omitted means a Habit-level fallback. */
    ruleText?: string | null;
    evidence: DreamRuleEvidence;
  }[];
  /**
   * Dream actions a user already reverted. The next pass must not immediately
   * re-delete the restored rule, so these are skipped in code.
   */
  revertedActions?: readonly {
    habitId: string;
    targetText: string;
  }[];
  maxActions?: number;
}

const EMPTY_EVIDENCE: DreamRuleEvidence = {
  includedCount: 0,
  excludedByBudgetCount: 0,
  cleanOutcomeCount: 0,
  frictionCount: 0,
  failureCount: 0,
  revertedCount: 0,
  lastIncludedAt: null,
  frictionIds: [],
  contextSnapshotIds: [],
};

const LIST_MARKER = /^(?:[-*+]|\d+[.)])\s+/;

/**
 * The explicit deprecation marker that is the ONLY frequency-independent trigger
 * for `archive`. A marker must open the rule itself (`[obsolete] …`,
 * `deprecated: …`, `已废弃：…`); a rule that merely mentions the word
 * "deprecated" ("never use deprecated APIs") is not itself obsolete.
 */
const OBSOLETE_MARKER =
  /^(?:\[(?:obsolete|deprecated|superseded)\]|(?:obsolete|deprecated|superseded|retired)\s*[:：]|已废弃\s*[:：]?|已过时\s*[:：]?|不再适用\s*[:：]?)/i;

/** Leading polarity tokens that make two rules contradict each other. */
const POLARITY_PREFIX =
  /^(?:always|never|do\s+not|don't|must\s+not|mustn't|should\s+not|shouldn't|avoid|禁止|不要|不得|别再|总是|始终)\s+/i;

/** True when the line protects the user and therefore may never be touched. */
export function isDreamProtectedRule(text: string): boolean {
  if (isUserProtectiveRuleLine(text)) return true;
  const gate = evaluateAuthorityGate(text);
  return gate.permissionEscalation || gate.safetyGuardrail;
}

/**
 * The comparison form of one rule line. Underscores and hyphens are KEPT: an
 * identifier such as `foo_bar` must never collide with `foobar`.
 */
/**
 * Splits text into literal and inline-code segments using CommonMark backtick
 * runs: a run of N backticks closes only at the next exact run of N backticks.
 */
function inlineCodeSegments(
  text: string,
): { text: string; code: boolean }[] {
  const segments: { text: string; code: boolean }[] = [];
  let plainStart = 0;
  let index = 0;
  while (index < text.length) {
    if (text[index] !== "`") {
      index += 1;
      continue;
    }
    let length = 0;
    while (text[index + length] === "`") length += 1;
    let cursor = index + length;
    let close = -1;
    while (cursor < text.length) {
      if (text[cursor] !== "`") {
        cursor += 1;
        continue;
      }
      let run = 0;
      while (text[cursor + run] === "`") run += 1;
      if (run === length) {
        close = cursor;
        break;
      }
      cursor += run;
    }
    if (close === -1) {
      index += length;
      continue;
    }
    if (index > plainStart) {
      segments.push({ text: text.slice(plainStart, index), code: false });
    }
    segments.push({
      text: text.slice(index, close + length),
      code: true,
    });
    index = close + length;
    plainStart = index;
  }
  if (plainStart < text.length) {
    segments.push({ text: text.slice(plainStart), code: false });
  }
  return segments;
}

export function normalizeDreamRule(text: string): string {
  // Collapse whitespace OUTSIDE inline code spans only. A run of N backticks
  // closes only at an exact N-backtick run, so ``A  B`` and ``A B`` stay
  // distinct. Preserve glob/path syntax and casing.
  const collapsed = inlineCodeSegments(text)
    .map((segment) =>
      segment.code ? segment.text : segment.text.replace(/\s+/g, " "),
    )
    .join("");
  return collapsed
    .trim()
    .replace(LIST_MARKER, "")
    .replace(/[.;,，。；：:]+$/u, "")
    .trim();
}

/** True when the rule was ONLY ever filtered out by runtime budget pressure. */
export function isBudgetOnlyExclusion(evidence: DreamRuleEvidence): boolean {
  return (
    evidence.includedCount === 0 &&
    evidence.excludedByBudgetCount > 0 &&
    evidence.frictionCount === 0 &&
    evidence.failureCount === 0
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

/** 0 is better: a global rule always outranks a project-scoped one. */
function scopeRank(scope: "global" | "project"): number {
  return scope === "global" ? 0 : 1;
}

/** 0 is better: a high-priority Habit outranks a normal one on a tie. */
function priorityRank(priority: "high" | "normal"): number {
  return priority === "high" ? 0 : 1;
}

/**
 * Real outcome quality. Budget exclusion and raw inclusion COUNT are absent by
 * construction: a frequently included rule that causes friction/failures must
 * lose to a clean rule.
 */
export function dreamQualityScore(evidence: DreamRuleEvidence): number {
  return (
    evidence.cleanOutcomeCount * 2 -
    evidence.frictionCount -
    evidence.failureCount * 2 -
    evidence.revertedCount * 3
  );
}

/** Attribution evidence for an action names BOTH the survivor and the loser. */
function combinedEvidence(
  survivor: DreamRuleEvidence,
  loser: DreamRuleEvidence,
): DreamRuleEvidence {
  return {
    includedCount: survivor.includedCount + loser.includedCount,
    excludedByBudgetCount:
      survivor.excludedByBudgetCount + loser.excludedByBudgetCount,
    cleanOutcomeCount: survivor.cleanOutcomeCount + loser.cleanOutcomeCount,
    frictionCount: survivor.frictionCount + loser.frictionCount,
    failureCount: survivor.failureCount + loser.failureCount,
    revertedCount: survivor.revertedCount + loser.revertedCount,
    lastIncludedAt:
      survivor.lastIncludedAt !== null &&
      (loser.lastIncludedAt === null || survivor.lastIncludedAt > loser.lastIncludedAt)
        ? survivor.lastIncludedAt
        : loser.lastIncludedAt,
    frictionIds: [...new Set([...survivor.frictionIds, ...loser.frictionIds])],
    contextSnapshotIds: [
      ...new Set([...survivor.contextSnapshotIds, ...loser.contextSnapshotIds]),
    ],
  };
}

/** Survivor order: scope, outcome quality, priority, recency, stable id. */
function compareSurvivors(left: DreamRule, right: DreamRule): number {
  if (left.scope !== right.scope) return scopeRank(left.scope) - scopeRank(right.scope);
  const leftQuality = dreamQualityScore(left.evidence);
  const rightQuality = dreamQualityScore(right.evidence);
  if (leftQuality !== rightQuality) return rightQuality - leftQuality;
  if (left.priority !== right.priority) {
    return priorityRank(left.priority) - priorityRank(right.priority);
  }
  if (left.evidence.cleanOutcomeCount !== right.evidence.cleanOutcomeCount) {
    return right.evidence.cleanOutcomeCount - left.evidence.cleanOutcomeCount;
  }
  const leftAt = left.evidence.lastIncludedAt ?? "";
  const rightAt = right.evidence.lastIncludedAt ?? "";
  if (leftAt !== rightAt) return rightAt.localeCompare(leftAt);
  if (left.habitId !== right.habitId) return left.habitId.localeCompare(right.habitId);
  return left.normalized.localeCompare(right.normalized);
}

/** Extract the rules of every active habit body, skipping headings and fences. */
function rulesOf(
  habits: DreamAnalysisInput["habits"],
  relativePaths: Readonly<Record<string, string>>,
  usage: ReadonlyMap<string, DreamRuleEvidence>,
): DreamRule[] {
  const rules: DreamRule[] = [];
  for (const habit of habits) {
    // An archived Habit is already retired and a locked one is the user's.
    if (habit.locked || habit.archived) continue;
    const relativePath =
      relativePaths[habit.id] ??
      `habits/${habit.scope}/${habit.id}.md`;
    const analysis = analyzeMarkdownDocument(habit.body);
    const documentLineCount = analysis.filter(
      (entry) => entry.text.trim().length > 0,
    ).length;
    const bodyLines: {
      text: string;
      normalized: string;
      isProtected: boolean;
    }[] = [];
    for (const entry of analysis) {
      if (entry.isStructural) continue;
      const line = entry.text.trim();
      if (line.length === 0) continue;
      const normalized = normalizeDreamRule(line);
      if (normalized.length < MIN_DREAM_RULE_LENGTH) continue;
      bodyLines.push({
        text: line,
        normalized,
        isProtected: entry.isProtected,
      });
    }
    for (const { text, normalized, isProtected } of bodyLines) {
      rules.push({
        habitId: habit.id,
        habitTitle: habit.title,
        relativePath,
        scope: habit.scope,
        priority: habit.priority,
        locked: false,
        text,
        normalized,
        evidence:
          usage.get(`${habit.id}\u001f${normalized}`) ??
          usage.get(`${habit.id}\u001f*`) ??
          EMPTY_EVIDENCE,
        protected: isProtected,
        documentLineCount,
      });
    }
  }
  return rules;
}

/** One habit's rules grouped by normalized text. */
function groupWithinHabit(rules: readonly DreamRule[]): Map<string, DreamRule[]> {
  const groups = new Map<string, DreamRule[]>();
  for (const rule of rules) {
    const key = `${rule.habitId}\u001f${normalizeRuleLineForMatch(rule.text)}`;
    const group = groups.get(key) ?? [];
    group.push(rule);
    groups.set(key, group);
  }
  return groups;
}

interface PendingAction extends Omit<DreamAction, "sequence"> {
  sequence: number;
}

/**
 * Plans ONE slow-cadence consolidation pass. Deterministic: the same Home Repo
 * and the same Context Snapshot usage evidence always produce the same actions
 * and the same skips.
 */
export function analyzeDreamPlan(input: DreamAnalysisInput): DreamPlan {
  const usage = new Map<string, DreamRuleEvidence>();
  for (const entry of input.usage ?? []) {
    const key =
      entry.ruleText === undefined || entry.ruleText === null
        ? `${entry.habitId}\u001f*`
        : `${entry.habitId}\u001f${normalizeDreamRule(entry.ruleText)}`;
    usage.set(key, entry.evidence);
  }
  const rules = rulesOf(input.habits, input.relativePaths ?? {}, usage);
  const skipped: DreamSkip[] = [];
  const actions: PendingAction[] = [];
  const maxActions = input.maxActions ?? MAX_DREAM_ACTIONS;

  // A rule that only the runtime budget ever excluded is explicitly remembered
  // as budget-only. It may still be a duplicate/contradiction target (that is
  // independent evidence), but frequency alone never archives it.
  const budgetOnlyRuleCount = rules.filter(
    (rule) => isBudgetOnlyExclusion(rule.evidence),
  ).length;

  for (const rule of rules.filter((rule) => rule.protected)) {
    skipped.push({
      kind: "analysis",
      habitId: rule.habitId,
      text: rule.text,
      reason:
        "the rule protects approval, permissions, safety, execution scope, or the user's boundary and is never a consolidation target",
    });
  }
  const candidates = rules.filter((rule) => !rule.protected);

  const reverted = new Set(
    (input.revertedActions ?? []).map(
      (entry) =>
        `${entry.habitId}\u001f${normalizeDreamRule(entry.targetText)}`,
    ),
  );

  const addAction = (action: PendingAction): void => {
    if (reverted.has(`${action.habitId}\u001f${normalizeDreamRule(action.targetText)}`)) {
      skipped.push({
        kind: action.kind,
        habitId: action.habitId,
        text: action.targetText,
        reason:
          "the user already reverted this exact consolidation; Dream will not re-apply it",
      });
      return;
    }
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

  // ---- 1. Duplicate rules inside ONE document ----------------------------
  // These run first so a later cross-document merge sees a unique target line.
  const groupsByHabit = groupWithinHabit(candidates);
  for (const group of groupsByHabit.values()) {
    if (group.length < 2) continue;
    const survivor = group[0]!;
    // Keep the first occurrence; remove the second occurrence until unique.
    for (let index = 1; index < group.length; index += 1) {
      addAction({
        key: `merge-document:${survivor.habitId}:${survivor.normalized}:${index}`,
        kind: "merge",
        habitId: survivor.habitId,
        habitTitle: survivor.habitTitle,
        relativePath: survivor.relativePath,
        scope: survivor.scope,
        priority: survivor.priority,
        targetText: survivor.text,
        occurrence: 2,
        wholeDocument: false,
        survivor: {
          habitId: survivor.habitId,
          habitTitle: survivor.habitTitle,
          relativePath: survivor.relativePath,
          text: survivor.text,
          scope: survivor.scope,
        },
        rationale: `This exact rule appears ${group.length} times in ${survivor.habitId}; keep the first occurrence and remove the repeated line.`,
        evidence: survivor.evidence,
        sequence: 0,
      });
    }
  }

  // ---- 2. Duplicate rules across documents -------------------------------
  // One representative per (habit, normalized) so in-document duplicates are
  // handled above instead of being counted twice.
  const representatives: DreamRule[] = [];
  for (const group of groupsByHabit.values()) {
    const representative = group[0];
    if (representative !== undefined) representatives.push(representative);
  }
  const byNormalized = new Map<string, DreamRule[]>();
  for (const rule of representatives) {
    const group = byNormalized.get(rule.normalized) ?? [];
    group.push(rule);
    byNormalized.set(rule.normalized, group);
  }
  for (const group of byNormalized.values()) {
    if (group.length < 2) continue;
    const [survivor, ...losers] = [...group].sort(compareSurvivors);
    if (survivor === undefined) continue;
    for (const loser of losers) {
      // A global rule is NEVER deleted in favour of a project-scoped copy.
      if (loser.scope === "global" && survivor.scope === "project") {
        skipped.push({
          kind: "merge",
          habitId: loser.habitId,
          text: loser.text,
          reason:
            "a global rule is never removed in favour of a project-scoped copy",
        });
        continue;
      }
      addAction({
        key: `merge:${loser.habitId}:${loser.normalized}`,
        kind: "merge",
        habitId: loser.habitId,
        habitTitle: loser.habitTitle,
        relativePath: loser.relativePath,
        scope: loser.scope,
        priority: loser.priority,
        targetText: loser.text,
        occurrence: null,
        // Archive a whole document ONLY when it truly carries one rule. A
        // document with other (even protected) rules must lose just this line.
        wholeDocument: loser.documentLineCount === 1,
        survivor: {
          habitId: survivor.habitId,
          habitTitle: survivor.habitTitle,
          relativePath: survivor.relativePath,
          text: survivor.text,
          scope: survivor.scope,
        },
        rationale: `Duplicate rule already carried by ${survivor.habitId}; keep the copy with the stronger scope and real outcome evidence and remove this one.`,
        evidence: combinedEvidence(survivor.evidence, loser.evidence),
        sequence: 10,
      });
    }
  }

  // ---- 3. Contradictions within the SAME scope ---------------------------
  // Group by core predicate AND scope: a project rule may intentionally differ
  // from a global rule, and Dream must not arbitrate that.
  const consumed = new Set<string>();
  const byCore = new Map<string, DreamRule[]>();
  for (const rule of representatives) {
    if (actions.some((action) => action.habitId === rule.habitId && action.targetText === rule.text)) {
      continue;
    }
    const polarity = polarityOf(rule.text);
    if (polarity.core.length < MIN_DREAM_RULE_LENGTH) continue;
    const key = `${rule.scope}\u001f${polarity.core}`;
    const group = byCore.get(key) ?? [];
    group.push(rule);
    byCore.set(key, group);
  }
  for (const group of byCore.values()) {
    if (group.length < 2) continue;
    const negative = group.filter((rule) => polarityOf(rule.text).negative);
    const positive = group.filter((rule) => !polarityOf(rule.text).negative);
    if (negative.length === 0 || positive.length === 0) continue;
    const [survivor, ...losers] = [...group]
      .filter((rule) => !consumed.has(`${rule.habitId}\u001f${rule.normalized}`))
      .sort(compareSurvivors);
    if (survivor === undefined) continue;
    for (const loser of losers) {
      if (polarityOf(loser.text).negative === polarityOf(survivor.text).negative) {
        continue;
      }
      consumed.add(`${loser.habitId}\u001f${loser.normalized}`);
      addAction({
        key: `resolve-conflict:${loser.habitId}:${loser.normalized}`,
        kind: "resolve-conflict",
        habitId: loser.habitId,
        habitTitle: loser.habitTitle,
        relativePath: loser.relativePath,
        scope: loser.scope,
        priority: loser.priority,
        targetText: loser.text,
        occurrence: null,
        wholeDocument: loser.documentLineCount === 1,
        survivor: {
          habitId: survivor.habitId,
          habitTitle: survivor.habitTitle,
          relativePath: survivor.relativePath,
          text: survivor.text,
          scope: survivor.scope,
        },
        rationale: `This rule contradicts "${survivor.text}" in ${survivor.habitId}; keep the side with the stronger real outcome evidence and remove the contradictory line.`,
        evidence: combinedEvidence(survivor.evidence, loser.evidence),
        sequence: 20,
      });
    }
  }

  // ---- 4. Explicitly obsolete entries ------------------------------------
  for (const rule of representatives) {
    if (!isExplicitlyObsolete(rule.text)) continue;
    if (
      actions.some(
        (action) => action.habitId === rule.habitId && action.targetText === rule.text,
      )
    ) {
      continue;
    }
    addAction({
      key: `archive:${rule.habitId}:${rule.normalized}`,
      kind: "archive",
      habitId: rule.habitId,
      habitTitle: rule.habitTitle,
      relativePath: rule.relativePath,
      scope: rule.scope,
      priority: rule.priority,
      targetText: rule.text,
      occurrence: null,
      wholeDocument: rule.documentLineCount === 1,
      survivor: null,
      rationale:
        "The rule carries an explicit deprecation marker, so it is genuinely obsolete; its full text stays in the reversible Dream commit and Evolution record.",
      evidence: rule.evidence,
      sequence: 30,
    });
  }

  const kindOrder: Record<DreamActionKind, number> = {
    merge: 0,
    "resolve-conflict": 1,
    archive: 2,
  };
  const sorted = [...actions].sort(
    (left, right) =>
      left.sequence - right.sequence ||
      kindOrder[left.kind] - kindOrder[right.kind] ||
      left.habitId.localeCompare(right.habitId) ||
      left.targetText.localeCompare(right.targetText),
  );

  return {
    actions: sorted,
    skipped,
    scannedRuleCount: rules.length,
    budgetOnlyRuleCount,
  };
}
