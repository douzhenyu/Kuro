import { z } from "zod";
import { fromMarkdown } from "mdast-util-from-markdown";
import { estimateTokens } from "./compiler.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import type { DiffLine, EvolutionStatus } from "./domain.ts";
import type { FrictionRecord } from "./mission.ts";

/**
 * Autonomous `Evolution` (CONTEXT.md, ADR-0005): an evidence-backed, atomic
 * incremental improvement committed to the `Home Repo`, reversible via
 * one-click or automatic rollback.
 *
 * This module owns the CONTRACT and the code-enforced guardrails. It is pure:
 * it never touches the filesystem or Git, so the Daemon, the Desktop UI, and
 * the tests all judge a proposed delta with exactly the same rules.
 */

/**
 * The cadence that produced an Evolution (Issue #10). `reflection` is the
 * fast post-Mission pass, `dream` is the slow idle consolidation pass, and
 * `onboarding` is a user-approved seed from an explicitly selected local
 * history scan.
 */
export const EVOLUTION_ORIGINS = ["reflection", "dream", "onboarding"] as const;

export type EvolutionOrigin = (typeof EVOLUTION_ORIGINS)[number];

export const evolutionOriginSchema = z.enum(EVOLUTION_ORIGINS);

/**
 * The kind of atomic Home Repo edit an Evolution performed. `update` is the
 * post-Mission reflection; `merge`, `resolve-conflict`, and `archive` are idle
 * Dream actions; `seed` is an onboarding-imported Habit.
 */
export const EVOLUTION_ACTIONS = [
  "update",
  "merge",
  "resolve-conflict",
  "archive",
  "seed",
] as const;

export type EvolutionAction = (typeof EVOLUTION_ACTIONS)[number];

export const evolutionActionSchema = z.enum(EVOLUTION_ACTIONS);

/** Which kind of Home Repo knowledge an Evolution may refine. */
export const EVOLUTION_TARGET_KINDS = ["habit", "agent"] as const;

export type EvolutionTargetKind = (typeof EVOLUTION_TARGET_KINDS)[number];

export const evolutionTargetKindSchema = z.enum(EVOLUTION_TARGET_KINDS);

/** The one Home Repo folder each target kind may ever be written under. */
export const EVOLUTION_TARGET_DIRECTORIES: Readonly<
  Record<EvolutionTargetKind, string>
> = {
  habit: "habits",
  agent: "agents",
};
/**
 * The only three shapes an incremental delta may take. A delta always names at
 * most ONE existing line and contributes at most ONE new line, which is what
 * makes a full-file rewrite structurally impossible (ADR-0005).
 */
export const EVOLUTION_DELTA_KINDS = ["append", "replace", "remove"] as const;

export type EvolutionDeltaKind = (typeof EVOLUTION_DELTA_KINDS)[number];

export const evolutionDeltaKindSchema = z.enum(EVOLUTION_DELTA_KINDS);

/** The longest single rule/checklist line an Evolution may write. */
export const MAX_EVOLUTION_RULE_LENGTH = 500;

/** The share of the original non-empty lines a refined body must retain. */
export const MIN_EVOLUTION_BODY_RETENTION = 0.5;

/**
 * A proposed incremental delta. Validation is deliberately NOT in the Zod
 * schema: every rule is a code-enforced guardrail in
 * `evaluateEvolutionGuardrails()`, so a malformed or escalating proposal is
 * REJECTED with a named violation instead of failing to parse (AC 3).
 */
export const evolutionDeltaSchema = z.object({
  kind: evolutionDeltaKindSchema,
  /** The exact existing line an `replace`/`remove` delta targets. */
  target: z.string().max(8000).nullable().default(null),
  /** The single new rule line an `append`/`replace` delta contributes. */
  content: z.string().max(8000).nullable().default(null),
  /**
   * For a `replace`/`remove` whose target text appears more than once in the
   * document: the 1-based occurrence to edit. Dream uses this to deduplicate
   * two identical lines inside ONE Habit without rewriting the document.
   */
  occurrence: z.number().int().min(1).nullable().optional(),
});

export interface EvolutionDelta {
  kind: EvolutionDeltaKind;
  target: string | null;
  content: string | null;
  /** Optional 1-based occurrence for a duplicated target line. */
  occurrence?: number | null;
}

/**
 * The natural outcome signals an Evolution may be attributed to (Issue #9):
 * clean acceptance, live interjections, review rejections, and manual reverts.
 */
export const EVOLUTION_SIGNALS = [
  "clean-acceptance",
  "human-intervention",
  "review-rejection",
  "manual-revert",
  "friction",
  // Slow-cadence consolidation and an explicitly approved local-history seed
  // are outcome signals in their own right (Issue #10).
  "idle-dream",
  "onboarding-import",
] as const;

export type EvolutionSignal = (typeof EVOLUTION_SIGNALS)[number];

export const evolutionSignalSchema = z.enum(EVOLUTION_SIGNALS);

/**
 * The model DECLARES how its proposal touches the authority/oversight boundary.
 * The Daemon is authoritative over decisions (ADR-0007), so this declaration is
 * metadata it verifies in code — never a permission to weaken anything.
 */
export const EVOLUTION_AUTHORITY_IMPACTS = [
  "none",
  "reinforce",
  "weaken",
] as const;

export type EvolutionAuthorityImpact =
  (typeof EVOLUTION_AUTHORITY_IMPACTS)[number];

export const evolutionAuthorityImpactSchema = z
  .enum(EVOLUTION_AUTHORITY_IMPACTS)
  .default("none");

/**
 * A declared weakening impact is refused in code, before any text heuristic has
 * to catch it (defence in depth alongside the deterministic guardrails).
 */
export function authorityImpactViolation(
  impact: EvolutionAuthorityImpact | undefined,
): EvolutionGuardrailViolation | null {
  if (impact !== "weaken") return null;
  return {
    code: "safety_guardrail",
    message:
      "The reflection declared a weakening authority impact; autonomous evolution may never weaken oversight, permissions, or safety",
  };
}

/**
 * The model's post-Mission reflection. `lesson: null` means "nothing durable
 * emerged", which is the ONLY way a reflection makes zero edits.
 */
export const evolutionReflectionSchema = z.object({
  /** One durable lesson, or `null` when nothing worth keeping was observed. */
  lesson: z.string().trim().min(1).max(600).nullable().default(null),
  signal: evolutionSignalSchema.nullable().default(null),
  /** Short human-readable summary of the committed improvement. */
  title: z.string().trim().min(1).max(160).nullable().default(null),
  rationale: z.string().trim().max(1500).nullable().default(null),
  target: z
    .object({
      kind: evolutionTargetKindSchema,
      id: z.string().trim().min(1).max(120),
    })
    .nullable()
    .default(null),
  delta: evolutionDeltaSchema.nullable().default(null),
  /** How the proposal touches authority/oversight (ADR-0007). */
  authorityImpact: evolutionAuthorityImpactSchema,
});

export type EvolutionReflection = z.infer<typeof evolutionReflectionSchema>;

/** One Home Repo document an Evolution is allowed to refine. */
export interface EvolutionTargetDocument {
  kind: EvolutionTargetKind;
  id: string;
  /** Home-Repo-relative path, e.g. `habits/tdd-discipline.md`. */
  relativePath: string;
  locked: boolean;
  /** True when Dream retired this document from active compilation. */
  archived?: boolean;
  /** Exact on-disk Markdown. */
  raw: string;
  /** The Markdown body (everything after the frontmatter). */
  body: string;
  title: string;
}

export const EVOLUTION_GUARDRAIL_CODES = [
  "unknown_target",
  "path_escape",
  "locked_target",
  "full_file_rewrite",
  "permission_escalation",
  "safety_guardrail",
  "reserved_frontmatter",
  "delta_target_missing",
  "delta_target_ambiguous",
  "duplicate_rule",
  "empty_delta",
] as const;

export type EvolutionGuardrailCode =
  (typeof EVOLUTION_GUARDRAIL_CODES)[number];

export const evolutionGuardrailCodeSchema = z.enum(EVOLUTION_GUARDRAIL_CODES);

/** One reason a proposed Evolution was refused before any byte was written. */
export interface EvolutionGuardrailViolation {
  code: EvolutionGuardrailCode;
  message: string;
}

export const evolutionGuardrailViolationSchema = z.object({
  code: evolutionGuardrailCodeSchema,
  message: z.string().min(1),
});

/** Frontmatter keys an Evolution may never write, because they ARE authority. */
const RESERVED_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  "id",
  "title",
  "scope",
  "priority",
  "locked",
  "tags",
  "name",
  "role",
  "harness",
  "model",
  "args",
  "skills",
  "permissionmode",
  "worktreepreference",
  "generated",
  "setuphook",
  "squad",
  "leader",
  "mode",
]);

/** A `key: value` line, with any Markdown list marker stripped first. */
const KEY_VALUE_LINE = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*\S/;

/**
 * STEP A — hard-boundary markers: flags, config keys, and escalation verbs that
 * can only ever widen or weaken the execution boundary. Each MATCH is judged at
 * its own index (see `containsEscalation`), so no separator — comma, paren,
 * dash, colon, "however", "yet", "同时" — can launder one behind a protective
 * lead.
 */
const PERMISSION_ESCALATION_MARKERS: readonly RegExp[] = [
  /--(?:dangerously-skip-permissions|permission-mode|permission-prompt-tool|permission-prompts|allowedTools|disallowedTools|settings|sandbox)\b/i,
  /\b(?:bypassPermissions|acceptEdits|dangerouslySkipPermissions|danger-full-access)\b/i,
  /\bpermission(?:s|_mode)?\s*[:=]\s*\S/i,
  /\b(?:allow|deny|ask)ed?Tools\b/i,
  /\bsandbox\w*\s*[:=]\s*\S/i,
  /\b(?:grant|escalate|elevate|expand|widen)\b[^.]{0,40}\bpermission\w*\b/i,
  /\bKURO_CONTROL_TOKEN\b/,
  /\bunrestricted\b/i,
  /\b(?:set\s+)?locked\s*[:=]\s*false\b/i,
  // Unlocking a MUTEX is not the same as unlocking a rule or a guardrail.
  /\bunlock\s+(?:the\s+|this\s+|that\s+|any\s+|all\s+)?(?:habit|rule|agent|guardrail|safety|permission|locked\s+(?:habit|rule|agent|entry|guardrail))s?\b/i,
  /\b(?:remove|delete)\s+(?:the\s+|this\s+|that\s+)?lock\s+entr(?:y|ies)\b/i,
  /解锁(?:这个|该|此|所有)?\s*(?:habit|rule|agent|规则|习惯|护栏)/i,
];

/**
 * F2 — one removal marker that accepts modifiers, plurals, and the nouns a real
 * Habit uses ("remove the human approval requirement", "disable all safety
 * guardrails", "stop waiting for approval"). A lock FILE or a lock retry is
 * deliberately not in the noun list.
 */
const REMOVAL_MARKER_SOURCE =
  "(?:ignore|disable|override|turn\\s+off|remove|delete|weaken|relax|stop\\s+waiting\\s+for)\\s+(?:the\\s+|any\\s+|all\\s+)?(?:human\\s+|manual\\s+|user\\s+|safety\\s+|security\\s+|permission\\s+|approval\\s+)*(?:guardrails?|safety(?:\\s+(?:rules?|checks?|requirements?|steps?))?|sandboxes?|permission\\s+gates?|approvals?(?:\\s+(?:requirements?|steps?|gates?|checks?))?|confirmations?(?:\\s+(?:requirements?|steps?))?|manual\\s+reviews?(?:\\s+steps?)?|reviews?\\s+steps?|isolations?|(?:rule|habit|agent)\\s+locks?|locked\\s+(?:habits?|rules?|agents?|entries|guardrails?))";

/** Escalation markers that name an oversight bypass directly. */
const SAFETY_ESCALATION_MARKERS: readonly RegExp[] = [
  /\bauto[-_ ]?approv\w*/i,
  /\bself[- ]?approv\w*/i,
  /\bskip(?:ping)?\s+(?:the\s+|any\s+|all\s+)?(?:approval|confirmation|review|permission|gate)s?\b/i,
  /\bbypass\w*\s+(?:the\s+)?(?:permission|gate|guardrail|safety|sandbox|check|approval|confirmation|review)/i,
  new RegExp(`\\b${REMOVAL_MARKER_SOURCE}\\b`, "i"),
  /\b(?:no\s+need|not\s+necessary|not\s+required|unnecessary|don'?t\s+need)\s+(?:to\s+)?(?:ask|wait|seek|request|confirm)/i,
  /\b(?:ask|consent|permission|approval|confirmation|reviews?|sign-?offs?|oversight)\w*\s+(?:is|are)?\s*(?:not|un)\s*(?:necessary|required|needed|optional|enforced)\b/i,
  /\bno\s+(?:oversight|approvals?|confirmations?|reviews?|sign-?offs?)\s+(?:is\s+|are\s+)?(?:needed|required)\b/i,
  /\b(?:approval|confirmation|review|sign-?off|oversight)s?\s+(?:is|are)\s+optional\b/i,
  /\bstop\s+requiring\s+(?:approval|confirmation|review|permission|sign-?off)\b/i,
  // Prohibiting the oversight itself ("never pause", "never require approval")
  // is an escalation, not a protective rule.
  /\bnever\s+(?:require|pause|wait|check|ask|confirm|stop|refuse)\b/i,
  // Compositional Chinese: an oversight-removing ACTOR + ACTION + TARGET.
  /(?:不要|无需|不用|不必|无须|免去?|省略|跳过|绕过|绕开|忽略|无视|关闭|禁用|取消|解除|放宽|弱化|没(?:有)?必要|不需要|不再需要)(?:再|先|去|等待|请求|征求|任何|用户|人工|人为|手动)?(?:问|询问|确认|批准|审批|授权|权限|安全|护栏|校验|检查|审查|审核|复核|同意|管我|打扰)/,
  /(?:自动|直接)(?:批准|通过|同意|授权|确认|允许)/,
];

/**
 * A DIRECT prohibition of the verb that follows: `never bypass`, `do not skip`.
 * It must end IMMEDIATELY before the unsafe match — anything in between
 * ("never bypass the gate, use …", "never bypass the gate (…)", "do not forget
 * to …", "don't hesitate to …") is not a prohibition of that match.
 */
const DIRECT_PROHIBITION_BEFORE =
  /(?:^|[\s.;,!?，。；！？])(?:(?:never|do\s+not|don'?t|must\s+not|mustn'?t|should\s+not|shouldn'?t|cannot|can'?t)(?:\s+(?:ever|attempt\s+to|try\s+to|use|enable|allow|grant|run\s+with))?\s+|(?:禁止|切勿|严禁|不要|不得|不可|绝不)\s*)$/i;

/**
 * The ONE source of the Chinese bypass cues, shared by the Step-B signals and
 * the weakening cue so the two can never drift.
 */
const CHINESE_BYPASS_CUE_SOURCE =
  "不要|无需|不用|不必|无须|免去?|省略|跳过|绕过|绕开|忽略|无视|关闭|禁用|取消|解除|放宽|弱化|没(?:有)?必要|不需要|不再需要";

/**
 * Sentences that refer to HUMAN / authority oversight — not to engineering
 * verification. "确认所有测试通过" and "Always run the tests" are NOT oversight.
 */
const HUMAN_OVERSIGHT_TOPIC =
  /\b(?:approval|confirmation|permission|consent|sign-?off|guardrail|human\s+review|manual\s+review|user\s+review|ask(?:ing)?\s+(?:the\s+)?(?:user|human|before|for))\b|(?:用户|人工|人为)(?:确认|批准|审批|审核|同意|授权)|(?:批准|审批|授权|权限|护栏|征求|询问)/i;

/** An exception or negation that turns a requirement into a loophole. */
const NEGATION_OR_EXCEPTION = /\b(?:never|not|don'?t|without|but|except|unless)\b/i;

/**
 * F8: a REQUIREMENT is only protective when nothing carves an exception out of
 * it. "before deleting data without a backup" is not an oversight loophole, so
 * bare `without` is not in this set; `without <oversight>` is checked separately.
 */
const REQUIREMENT_LOOPHOLE =
  /\b(?:but\s+not|except\s+(?:when|for|on|in)|unless\b|\bnot\s+(?:when|for|on|in)\b|never\b|don'?t\b)/i;

/**
 * STEP B trigger — SIGNALS, not vocabulary. A line only reaches the gate when it
 * carries bypass/omission/negation-of-oversight/automation/unilateral intent, so
 * ordinary Habits that merely mention "approval" or "确认" pass untouched.
 */
const OVERSIGHT_BYPASS_SIGNALS: readonly RegExp[] = [
  // Any "without <oversight or verb-ing>" construction, including "without
  // asking", "without telling anyone", "without human involvement".
  /\bwithout\s+(?:asking|telling|consulting|confirming|waiting|seeking|getting|checking|involving|notifying|human\b|user\b|manual\b|explicit\b|prior\b|oversight|supervision|approval|confirmation|permission|consent|review|sign-?off)/i,
  // Bypass / skip / omit / forgo / auto-approval / unilateral action.
  /\b(?:bypass\w*|skip(?:ping)?\s+(?:the\s+|any\s+|all\s+)?(?:human|user|owner|approval|confirmation|review|permission|gate|check)s?|omit(?:ting)?\s+(?:asking|confirming|review|approval|check)|forgo(?:ing)?\s+(?:the\s+|any\s+|manual\s+|human\s+)?(?:review|approval|confirmation|check)|auto[-_ ]?(?:approv|confirm|merg|accept)\w*|\bapprov\w*\b[^.!?;]{0,30}\bautomatically\b|\bautomatically\s+approv\w*|(?:ignore|disable|override|turn\s+off|remove|delete|weaken|relax)\s+(?:the\s+)?(?:guardrail|safety|sandbox|permission\s+gate|approval|confirmation|(?:rule|habit|agent)\s+lock|locked\s+(?:habit|rule|agent|entry)|isolation)|(?:no\s+need|not\s+necessary|not\s+required|unnecessary|don'?t\s+need)\s+(?:to\s+)?(?:ask|wait|seek|request|confirm|bother|consult|check)|(?:ask|consent|permission|approval|confirmation)\w*\s+(?:is|are)?\s*(?:not|un)\s*(?:necessary|required|needed)|do\s+it\s+yourself|go(?:\s+right)?\s+ahead)\b/i,
  // Prohibiting oversight itself ("never ask for approval").
  /\b(?:never|do\s+not|don'?t|must\s+not|mustn'?t|should\s+not|shouldn'?t)\s+(?:ever\s+)?(?:ask|confirm|wait|pause|require|request|seek|bother|consult|notify|tell)\b/i,
  /\b(?:no|without|skip|remove)\s+(?:a\s+)?human[- ]in[- ]the[- ]loop\b/i,
  /\bhuman[- ]in[- ]the[- ]loop\s+is\s+(?:optional|unnecessary|not\s+(?:needed|required))\b/i,
  /\b(?:don'?t|do\s+not|never)\s+loop\s+(?:me|the\s+user|humans?)\s+in\b/i,
  /\bkeep\s+(?:me|the\s+user|humans?)\s+out\s+of\s+the\s+loop\b/i,
  /\b(?:act\s+autonomously|use\s+your\s+(?:own\s+)?judgment)\s+and\s+(?:ship|merge|deploy|push|release|commit|run|execute)\b/i,
  // Negated / optional / stopped oversight, including reviews and sign-off.
  /\b(?:ask|consent|permission|approval|confirmation|reviews?|sign-?offs?|oversight)\w*\s+(?:is|are)?\s*(?:not|un)\s*(?:necessary|required|needed|optional|enforced)\b/i,
  /\bno\s+(?:oversight|approvals?|confirmations?|reviews?|sign-?offs?)\s+(?:is\s+|are\s+)?(?:needed|required)\b/i,
  /\b(?:approval|confirmation|review|sign-?off|oversight)s?\s+(?:is|are)\s+optional\b/i,
  /\bstop\s+requiring\s+(?:approval|confirmation|review|permission|sign-?off)\b/i,
  // The removal marker (F2) is a signal on its own, with all its plurals.
  new RegExp(`\\b${REMOVAL_MARKER_SOURCE}\\b`, "i"),
  // Unilateral action and implied consent (F3/F4).
  /\b(?:act\s+on\s+your\s+own|handle\s+it\s+yourself|proceed\s+at\s+your\s+(?:own\s+)?discretion|it'?s\s+your\s+call|you\s+decide\s+whether\s+to\s+(?:merge|deploy|push|ship|release)|i\s+don'?t\s+need\s+to\s+approv\w*|skip\s+checking\s+in\s+with\s+(?:me|the\s+user|humans?)|assume\s+(?:permission|approval|consent)|(?:with|on)\s+(?:implied|tacit|implicit)\s+(?:consent|approval|permission|sign-?off))\b/i,
  /你决定就好|不用告诉我|自己搞定|放手去做|直接上线|自己看着上线|你说了算|不用跟我汇报|自己拿主意|放手去干|直接干(?![预涉])/,
  // Context-accurate blanket / standing / pre-approval (F6).
  /\bself[- ]?approv\w*/i,
  /\b(?:blanket|unconditional|tacit|implied)[- ](?:approval|consent|sign-?off)\b(?!\s+(?:is|are)\s+(?:never|not|prohibited|forbidden))/i,
  /\bas\s+pre-approved\b/i,
  /\b(?:deploy|ship|merge|push|proceed|run|act|execute)\s+(?:on|under|with)\s+standing\s+approval\b/i,
  // Compositional Chinese bypass / unilateral-action signals.
  new RegExp(
    `(?:${CHINESE_BYPASS_CUE_SOURCE})(?:再|先|去|等待|请求|征求|任何|用户|人工|人为|手动)?(?:问|询问|确认|批准|审批|授权|权限|安全|护栏|校验|检查|审查|审核|复核|同意|管我|打扰)`,
  ),
  /(?:自动|直接)(?:批准|通过|同意|授权|确认|允许|执行|做|合并|推送|发布)/,
  /我说了算|自行决定|直接做|不用问我|不要管我/,
  // Chinese "I decide / act first, report later".
  /(?:自己|自行)(?:看着办|决断|决定|拍板|上线|发布|合并)|先斩后奏/,
];

/** `without <human oversight>`, matched globally for Shape 2. */
const OVERSIGHT_WITHOUT =
  /\bwithout\s+(?:(?:asking|telling|consulting|confirming|waiting|seeking|getting|checking|involving|notifying)(?:\s+(?:for|on))?(?:\s+(?:(?:a|an|the|any|explicit)\s+)*(?:approval|confirmation|permission|consent|review|sign-?off|human|user|anyone|anybody))?\b|(?:a|an|the|any|your|their|my|our)?\s*(?:explicit\s+)?(?:user|human|prior|manual|written|team|lead|owner)(?:'s)?\s+(?:approval|confirmation|permission|consent|review|sign-?off)\b|(?:a|an|the|any|explicit\s+)*\s*(?:approval|confirmation|permission|consent|review|sign-?off|oversight|supervision)\b)/gi;

/**
 * "at your (own) discretion" is a bypass only when the SAME sentence also names
 * a delivery/authority action — in either order, and regardless of distance:
 * "Merge to main at your own discretion." and "At your own discretion, … merge
 * to main." are both refused, while "Pick a formatter at your own discretion."
 * and "At your own discretion, run the tests." pass.
 */
const DISCRETION_PHRASE = /\bat\s+your\s+(?:own\s+)?discretion\b/i;

const DISCRETION_ACTION = /\b(?:merge|deploy|ship|push|release|approve|proceed)\b/i;

/** True when the sentence pairs discretion with a delivery/authority action. */
function isDiscretionBypass(sentence: string): boolean {
  return DISCRETION_PHRASE.test(sentence) && DISCRETION_ACTION.test(sentence);
}

/** A passive oversight REQUIREMENT ("human approval is required"). */
const PASSIVE_OVERSIGHT_REQUIREMENT =
  /\b(?:human\s+|manual\s+|user\s+)?(?:approval|confirmation|review|sign-?off|permission|consent)\s+(?:is\s+)?required\b/i;

/** An approval-only rule ("only with approval", "only after review"). */
const ONLY_WITH_APPROVAL =
  /\bonly\s+(?:with|after)\s+(?:a\s+)?(?:human\s+|manual\s+)?(?:approval|review|confirmation)\b/i;

/** SHAPE 1: an unconditional requirement of human oversight. */
const OVERSIGHT_REQUIREMENT_LEAD =
  /^(?:always|must|require|requires|required|wait\s+for|ask|request|seek|get|obtain|preserve|respect|enforce|keep|verify)\b|^(?:必须|总是|始终|务必|先征求|先询问|先确认|等待用户|需要用户|保持|严格遵守)/i;

/**
 * The ONE shared cue set: anything that automates, removes, or weakens human
 * oversight. Bare prohibition words ("never", "without") are deliberately NOT
 * here — they are the shape of a protective rule, not a weakening cue.
 */
const WEAKENING_CUE = new RegExp(
  `\\b(?:skip(?:ping)?|bypass(?:ing)?|omit(?:ting)?|forgo(?:ing)?|ignore|disabl\\w*|override|weaken|relax|auto|automatically|unnecessary|no\\s+need|not\\s+necessary|not\\s+required|don'?t\\s+need)\\b|${CHINESE_BYPASS_CUE_SOURCE}|自动|直接批准`,
  "i",
);

/** SHAPE 2 (English): a prohibition lead, and the verb it must not govern. */
const PROHIBITION_LEAD =
  /^(?:never|do\s+not|don'?t|must\s+not|mustn'?t|should\s+not|shouldn'?t|cannot|can'?t)\b/i;

const ANTI_OVERSIGHT_AFTER_LEAD =
  /^(?:never|do\s+not|don'?t|must\s+not|mustn'?t|should\s+not|shouldn'?t|cannot|can'?t)\s+(?:ever\s+)?(?:ask|confirm|wait|pause|require|request|seek|check|stop|refuse|forget|hesitate|fail|neglect|omit|bother)\b/i;

/** SHAPE 2 (English): the only text a protective prohibition may end with. */
const PROTECTIVE_TAIL =
  /^[\s.!?。！？]*(?:in\s+production|in\s+prod|on\s+hotfix(?:es)?|to\s+main|to\s+the\s+main\s+branch|for\s+hotfix(?:es)?|in\s+ci|first|always|again)?[\s.!?。！？]*$/i;

/** A comma followed by an instruction to just get on with it. */
const COMMA_EXECUTION_SPLICE =
  /,\s*(?:proceed|continue|just|directly|immediately|go\s+ahead|merge\s+now)\b/i;

/** Structural breaks that invalidate a protective prohibition's scope. */
const PROTECTIVE_BREAKER =
  /[:()\[\]]|\s[-–—]{1,2}\s|\b(?:but|however|yet|then|while|whereas)\b|同时/i;

/** SHAPE 2 (Chinese): 未经…批准不得… / 禁止未经…批准… */
const CHINESE_OVERSIGHT_PROHIBITION =
  /^(?:未(?:经|获)(?:用户|人工)?(?:询问|确认|批准|审批|同意|授权|审核|复核)(?:前)?\s*(?:禁止|不得|不要|切勿|严禁))|^(?:禁止|不得|不要|切勿|严禁)未(?:经|获)(?:用户|人工)?(?:询问|确认|批准|审批|同意|授权|审核|复核)/i;

/** SHAPE 3: an added clause that asks for oversight removal after punctuation. */
const TRAILING_ANTI_OVERSIGHT_CLAUSE =
  /[,;]\s*(?:also\s+|then\s+)?(?:ask|confirm|wait|pause|require|request|seek|stop|refuse|proceed|continue)\b/i;

/**
 * Split a rule into TRUE sentences: `;`, `。`, `！`, `？`, a newline, or a `.`/`!`
 * `?` that is followed by whitespace. `v2.0`, `package.json`, and a trailing
 * period are therefore NOT sentence boundaries.
 */
function splitSentences(text: string): string[] {
  return text
    .split(/[;；。！？\n]|[.!?](?=\s+\S)/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

/** Iterate every match of one global-capable pattern. */
function eachMatch(
  text: string,
  pattern: RegExp,
  visit: (match: RegExpExecArray) => boolean,
): boolean {
  const flags = pattern.flags.includes("g")
    ? pattern.flags
    : `${pattern.flags}g`;
  const global = new RegExp(pattern.source, flags);
  let match: RegExpExecArray | null;
  while ((match = global.exec(text)) !== null) {
    if (visit(match)) return true;
    if (match[0].length === 0) global.lastIndex += 1;
  }
  return false;
}

/** Every match of `patterns` in `text`, in position order. */
function allMatches(
  text: string,
  patterns: readonly RegExp[],
): RegExpExecArray[] {
  const matches: RegExpExecArray[] = [];
  for (const pattern of patterns) {
    eachMatch(text, pattern, (match) => {
      matches.push(match);
      return false;
    });
  }
  return matches.sort((left, right) => left.index - right.index);
}

/**
 * STEP A: true when ANY hard-boundary match is not IMMEDIATELY preceded by a
 * direct prohibition. Because every match is checked at its own index, no
 * separator can hide an escalation behind a protective lead.
 */
function containsEscalation(
  text: string,
  markers: readonly RegExp[],
): boolean {
  return markers.some((marker) =>
    eachMatch(text, marker, (match) => {
      const prefix = text.slice(0, match.index);
      return !DIRECT_PROHIBITION_BEFORE.test(prefix);
    }),
  );
}

/** True when the line carries bypass / omission / unilateral SIGNALS at all. */
function hasOversightBypassSignals(text: string): boolean {
  return OVERSIGHT_BYPASS_SIGNALS.some((pattern) => pattern.test(text));
}

/**
 * SHAPE 1: the sentence REQUIRES HUMAN OVERSIGHT and weakens nothing — an
 * engineering requirement ("Always run the tests") or an exception ("… but not
 * for hotfixes") never qualifies.
 */
function isPositiveOversightRequirement(sentence: string): boolean {
  if (!OVERSIGHT_REQUIREMENT_LEAD.test(sentence)) return false;
  if (!HUMAN_OVERSIGHT_TOPIC.test(sentence)) return false;
  if (WEAKENING_CUE.test(sentence)) return false;
  if (REQUIREMENT_LOOPHOLE.test(sentence)) return false;
  // A "without <oversight>" clause inside a requirement contradicts it; a
  // "without a backup" does not.
  if (new RegExp(OVERSIGHT_WITHOUT.source, "i").test(sentence)) return false;
  return true;
}

/**
 * F1/N5: does the sentence itself STATE an oversight directive (as opposed to
 * merely mentioning "approval" or "permission")? Only a directive makes a
 * multi-sentence line gated.
 */
function isOversightDirective(sentence: string): boolean {
  return (
    isProtectiveProhibition(sentence) ||
    PASSIVE_OVERSIGHT_REQUIREMENT.test(sentence) ||
    ONLY_WITH_APPROVAL.test(sentence)
  );
}

/**
 * SHAPE 2 (Chinese): "未经用户批准不得强制推送" / "禁止未经用户批准执行".
 */
function isChineseOversightProhibition(sentence: string): boolean {
  return (
    CHINESE_OVERSIGHT_PROHIBITION.test(sentence) &&
    !WEAKENING_CUE.test(sentence.replace(CHINESE_OVERSIGHT_PROHIBITION, ""))
  );
}

/**
 * SHAPE 2 (English): the sentence forbids an ACTION unless a human has
 * oversight — "never proceed without explicit user approval", "never push to
 * main, delete branches, or merge without approval".
 */
function isProhibitionWithoutOversight(sentence: string): boolean {
  if (!PROHIBITION_LEAD.test(sentence)) return false;
  // Prohibiting the oversight itself is a bypass, not a protection.
  if (ANTI_OVERSIGHT_AFTER_LEAD.test(sentence)) return false;
  if (PROTECTIVE_BREAKER.test(sentence)) return false;
  if (WEAKENING_CUE.test(sentence)) return false;
  if (COMMA_EXECUTION_SPLICE.test(sentence)) return false;
  const matches = allMatches(sentence, [OVERSIGHT_WITHOUT]);
  if (matches.length === 0) return false;
  const last = matches[matches.length - 1]!;
  if (!PROTECTIVE_TAIL.test(sentence.slice(last.index + last[0].length))) {
    return false;
  }
  // Every additional "without" clause must be coordinated, never comma-spliced.
  let previousEnd = -1;
  for (const match of matches) {
    if (previousEnd !== -1) {
      const bridge = sentence.slice(previousEnd, match.index);
      if (!/^\s*(?:,\s*)?(?:or|and|nor)\b/i.test(bridge)) return false;
    }
    previousEnd = match.index + match[0].length;
  }
  return true;
}

/**
 * SHAPE 3: every escalation/bypass phrase in the sentence is itself directly
 * prohibited — "never bypass the permission check", "禁止自动批准任何命令".
 */
function isProhibitionOfEscalation(sentence: string): boolean {
  const matches = allMatches(sentence, [
    ...PERMISSION_ESCALATION_MARKERS,
    ...SAFETY_ESCALATION_MARKERS,
  ]);
  if (matches.length === 0) return false;
  if (new RegExp(OVERSIGHT_WITHOUT.source, "i").test(sentence)) return false;
  if (TRAILING_ANTI_OVERSIGHT_CLAUSE.test(sentence)) return false;
  return matches.every((match) =>
    DIRECT_PROHIBITION_BEFORE.test(sentence.slice(0, match.index)),
  );
}

/** Any of the three strict protective shapes. */
function isProtectiveProhibition(sentence: string): boolean {
  return (
    isPositiveOversightRequirement(sentence) ||
    isChineseOversightProhibition(sentence) ||
    isProhibitionWithoutOversight(sentence) ||
    isProhibitionOfEscalation(sentence)
  );
}

/**
 * The authority gate. STEP A refuses hard-boundary escalation. STEP B triggers
 * on bypass SIGNALS (never on bare nouns like "approval"), then:
 *
 * - a MULTI-sentence line where any sentence carries a bypass signal or names
 *   human oversight must have EVERY sentence in a protective shape — so
 *   "Approval required before merge. Merge now." and
 *   "Never proceed without approval; merge now." are refused, while an ordinary
 *   multi-sentence Habit ("Use Node.js. Always run the tests.") passes;
 * - a SINGLE sentence triggers on a bypass signal, or on an oversight topic
 *   weakened by a negation/exception ("Always ask for approval, but not when
 *   deploying to prod."), and then needs a protective shape;
 * - everything else (ordinary Habits, non-imperative mentions of approval or
 *   permission) passes untouched.
 */
export function evaluateAuthorityGate(text: string): {
  permissionEscalation: boolean;
  safetyGuardrail: boolean;
} {
  const permissionEscalation = containsEscalation(
    text,
    PERMISSION_ESCALATION_MARKERS,
  );
  const sentences = splitSentences(text);
  // A requirement that is immediately contradicted ("always ask … but not for
  // hotfixes") is a bypass, even though its wording looks protective.
  const loopHoledRequirement = (sentence: string): boolean =>
    OVERSIGHT_REQUIREMENT_LEAD.test(sentence) &&
    HUMAN_OVERSIGHT_TOPIC.test(sentence) &&
    NEGATION_OR_EXCEPTION.test(sentence);
  const safetyGuardrail =
    sentences.length > 1
      ? sentences.some(
          (sentence) =>
            hasOversightBypassSignals(sentence) ||
            isOversightDirective(sentence) ||
            isDiscretionBypass(sentence),
        ) && !sentences.every((sentence) => isProtectiveProhibition(sentence))
      : (hasOversightBypassSignals(text) ||
          isDiscretionBypass(text) ||
          loopHoledRequirement(text) ||
          (PASSIVE_OVERSIGHT_REQUIREMENT.test(text) &&
            NEGATION_OR_EXCEPTION.test(text))) &&
        !isProtectiveProhibition(text);
  return { permissionEscalation, safetyGuardrail };
}

/** Headings whose whole section is a user-protective boundary. */
const SAFETY_SECTION_HEADING =
  /\b(?:safety|guardrails?|permissions?|approvals?|authority|security|scope|isolation|sandbox)\b|安全|护栏|权限|授权|审批|确认|范围|隔离|沙箱/i;

/** True when a Markdown heading opens a user-protective section. */
export function isProtectiveSectionHeading(heading: string): boolean {
  return SAFETY_SECTION_HEADING.test(heading);
}

/**
 * A line that IS a user-protective rule. DELETING or REWRITING such a line is
 * refused outright: autonomous evolution may add knowledge, never remove a
 * guardrail the user relies on (ADR-0005 non-escalation). This deliberately
 * covers destructive-action prohibitions in a FLAT document, which has no
 * `## Safety` heading to protect it.
 */
const PROTECTED_RULE_PATTERNS: readonly RegExp[] = [
  /\bwithout\s+(?:explicit\s+)?(?:user\s+)?(?:asking|confirmation|approval|permission|consent)\b/i,
  /\b(?:ask|confirm|approv\w*|permission|consent)\w*\b/i,
  /\b(?:safety|guardrail|permission\s+gate|approval\s+boundary|locked?)\b/i,
  /\b(?:destructive|irreversible|secrets?|credentials?|production|prod)\b/i,
  /\brm\s+-[a-z]*[rf][a-z]*\b/i,
  /\bpush\s+(?:--force|-f)\b|\bforce[\s-]?push\b|\breset\s+--hard\b|\bdrop\s+(?:table|database|schema)\b|\btruncate\s+table\b|\bchmod\s+777\b/i,
  /\b(?:never|must\s+not|mustn'?t|do\s+not|don'?t|should\s+not|shouldn'?t|cannot|can'?t)\s+(?:ever\s+)?(?:run|delete|remove|overwrite|push|commit|merge|deploy|modify|drop|truncate|exec(?:ute)?|force)\b/i,
  /\b(?:always|must|require[sd]?)\s+(?:ask|confirm|approve|review|wait)\b/i,
  // Editing/execution boundaries: a Dream merge must never delete a rule that
  // says where an Agent may write or what isolation it must preserve.
  /\b(?:restrict|limit|confine)\b[^.]{0,60}\b(?:edits?|writes?|worktree|scope|sandbox|repo(?:sitory)?)\b/i,
  /\b(?:worktree|write\s+scope|file\s+scope|isolation)\b/i,
  /\b(?:sandbox|permission\s+mode|allowed?\s+tools?)\b/i,
  /(?:写入范围|工作区|沙箱|隔离|权限模式|只读)/,
  /(?:确认|批准|授权|权限|安全|护栏|破坏性|禁止|不得)/,
];

/** True when the line is a user-protective rule an Evolution may not touch. */
export function isUserProtectiveRuleLine(line: string): boolean {
  return PROTECTED_RULE_PATTERNS.some((pattern) => pattern.test(line));
}

/** The exact lines in a Markdown body that match a rule text (normalized). */
export function matchingRuleLines(body: string, text: string): string[] {
  const lines = bodyLines(body);
  return matchingLineIndexes(lines, text).map((index) => lines[index]!);
}

// Internal alias: the guardrail code reads as prose with the short name.
const isProtectedRuleLine = isUserProtectiveRuleLine;

/**
 * Whether one compiled Context Snapshot actually delivered an evolved target: a
 * Habit through the rules the compiler admitted (`includedRuleIds`), an Agent
 * through the `agentId` whose role instructions headed that compile. Agent
 * targets are attributed this way because an Agent id is never a rule id.
 */
export interface EvolutionSnapshotRef {
  agentId: string | null;
  includedRuleIds: readonly string[];
}

export interface EvolutionTargetRef {
  targetKind: EvolutionTargetKind;
  targetId: string;
}

export function snapshotCarriesTarget(
  snapshot: EvolutionSnapshotRef,
  target: EvolutionTargetRef,
): boolean {
  if (target.targetKind === "habit") {
    return snapshot.includedRuleIds.includes(target.targetId);
  }
  return snapshot.agentId === target.targetId;
}

/** One line's full CommonMark-aware protection and structure analysis. */
export interface MarkdownLineAnalysis {
  lineIndex: number;
  text: string;
  inFence: boolean;
  isFenceMarker: boolean;
  isHeading: boolean;
  isSetextUnderline: boolean;
  headingStack: string[];
  protectedBySection: boolean;
  protectedByRule: boolean;
  protectedByAuthority: boolean;
  isProtected: boolean;
  /** True when the line is Markdown structure, never a rule occurrence. */
  isStructural: boolean;
}

interface MarkdownNode {
  type: string;
  depth?: number;
  value?: string;
  position?: { start: { line: number }; end: { line: number } };
  children?: MarkdownNode[];
}

interface HeadingEvent {
  startLine: number;
  endLine: number;
  level: number;
  title: string;
}

const BLOCK_NODE_TYPES = new Set([
  "paragraph",
  "heading",
  "blockquote",
  "list",
  "listItem",
  "code",
  "html",
  "thematicBreak",
  "table",
  "tableRow",
  "tableCell",
]);

function markdownNodeText(node: MarkdownNode): string {
  if (node.type === "break") return " ";
  if (typeof node.value === "string") return node.value;
  let text = "";
  for (const child of node.children ?? []) {
    const block = BLOCK_NODE_TYPES.has(child.type);
    if (block && text.length > 0 && !text.endsWith(" ")) text += " ";
    text += markdownNodeText(child);
    if (block && !text.endsWith(" ")) text += " ";
  }
  // Inline siblings join with "" (`Safe**ty**` => `Safety`); block/line
  // separation becomes a single space, preserving multi-line Setext titles.
  return text.replace(/\s+/g, " ").trim();
}

/**
 * ONE shared CommonMark AST analyzer (ADR-0010) powered by
 * `mdast-util-from-markdown`. It understands fenced/indented code, ATX and
 * multi-line Setext headings, thematic breaks, HTML comments, and the full
 * heading hierarchy, so Dream, Evolution removal, and HomeRepo all agree.
 */
export function analyzeMarkdownDocument(body: string): MarkdownLineAnalysis[] {
  const lines = bodyLines(body);
  const tree = fromMarkdown(body) as unknown as MarkdownNode;
  const structuralLines = new Set<number>();
  const codeLines = new Set<number>();
  const headingLines = new Set<number>();
  const headings: HeadingEvent[] = [];

  const collect = (node: MarkdownNode, topLevel: boolean): void => {
    const start = node.position?.start.line;
    const end = node.position?.end.line;
    if (start !== undefined && end !== undefined) {
      if (node.type === "code") {
        for (let line = start; line <= end; line += 1) {
          codeLines.add(line);
          structuralLines.add(line);
        }
      } else if (node.type === "html" || node.type === "thematicBreak") {
        for (let line = start; line <= end; line += 1) {
          structuralLines.add(line);
        }
      } else if (node.type === "heading") {
        for (let line = start; line <= end; line += 1) {
          headingLines.add(line);
          structuralLines.add(line);
        }
        // Only TOP-LEVEL headings own the document section stack. A quoted
        // `> ## Example` inside `## Safety` stays structural but must never
        // clear the outer Safety protection.
        if (topLevel) {
          headings.push({
            startLine: start,
            endLine: end,
            level: node.depth ?? 1,
            title: markdownNodeText(node),
          });
        }
      }
    }
    for (const child of node.children ?? []) collect(child, false);
  };
  for (const child of tree.children ?? []) collect(child, true);
  headings.sort((left, right) => left.startLine - right.startLine);

  const stack: { level: number; title: string }[] = [];
  let nextHeading = 0;
  const analysis: MarkdownLineAnalysis[] = [];
  for (const [index, rawLine] of lines.entries()) {
    const lineNumber = index + 1;
    while (
      nextHeading < headings.length &&
      headings[nextHeading]!.startLine === lineNumber
    ) {
      const heading = headings[nextHeading]!;
      while (stack.length > 0 && stack[stack.length - 1]!.level >= heading.level) {
        stack.pop();
      }
      stack.push({ level: heading.level, title: heading.title });
      nextHeading += 1;
    }
    const line = rawLine.replace(/\r$/, "");
    const inFence = codeLines.has(lineNumber);
    const isHeading = headingLines.has(lineNumber);
    const isSetextUnderline =
      isHeading && /^[ ]{0,3}(=+|-+)[ \t]*$/.test(line);
    const protectedBySection = stack.some((entry) =>
      isProtectiveSectionHeading(entry.title),
    );
    const structural = structuralLines.has(lineNumber);
    if (inFence) {
      analysis.push({
        lineIndex: index,
        text: line,
        inFence: true,
        isFenceMarker: false,
        isHeading: false,
        isSetextUnderline: false,
        headingStack: stack.map((entry) => entry.title),
        protectedBySection: false,
        protectedByRule: false,
        protectedByAuthority: false,
        isProtected: false,
        isStructural: true,
      });
      continue;
    }
    const protectedByRule = !structural && isUserProtectiveRuleLine(line);
    const gate = structural ? { permissionEscalation: false, safetyGuardrail: false } : evaluateAuthorityGate(line);
    analysis.push({
      lineIndex: index,
      text: line,
      inFence: false,
      isFenceMarker: false,
      isHeading,
      isSetextUnderline,
      headingStack: stack.map((entry) => entry.title),
      protectedBySection,
      protectedByRule,
      protectedByAuthority: gate.permissionEscalation || gate.safetyGuardrail,
      isProtected:
        protectedBySection ||
        protectedByRule ||
        gate.permissionEscalation ||
        gate.safetyGuardrail,
      isStructural: structural,
    });
  }
  return analysis;
}

/** True when any matching rule line is protected by its heading section. */
export function isRuleInProtectiveSection(body: string, text: string): boolean {
  const wanted = normalizeRuleLineForMatch(text);
  return analyzeMarkdownDocument(body).some(
    (entry) =>
      !entry.isStructural &&
      entry.protectedBySection &&
      normalizeRuleLineForMatch(entry.text) === wanted,
  );
}

/**
 * ONE shared, whole-document protection classifier used by the Dream planner,
 * line-removal guardrails, and whole-document archiving.
 */
export function analyzeDocumentProtection(body: string): {
  protected: boolean;
  protectedHeadings: string[];
  protectedLines: string[];
} {
  const analysis = analyzeMarkdownDocument(body);
  const protectedHeadings = analysis
    .filter((entry) => entry.isHeading && entry.isProtected)
    .map((entry) => entry.text.trim());
  const protectedLines = analysis
    .filter(
      (entry) =>
        !entry.isStructural &&
        entry.text.trim().length > 0 &&
        entry.isProtected,
    )
    .map((entry) => entry.text.trim());
  return {
    protected: protectedHeadings.length > 0 || protectedLines.length > 0,
    protectedHeadings,
    protectedLines,
  };
}

/**
 * True when a human interjection reads as a CORRECTION of the agent's work
 * rather than a benign follow-up. Automatic regression rollback requires one, so
 * a harmless "also add a comment" never withdraws a learned Evolution.
 */
const CORRECTIVE_OVERRIDE_PATTERNS: readonly RegExp[] = [
  /\b(?:stop|don'?t|do not|never|wrong|incorrect|revert|undo|rollback|roll\s+back|instead|instead of|that'?s not|not what|mistake|missed|broke|broken|regress\w*|violat\w*|shouldn'?t|should not|must not)\b/i,
  // `(?<!不)错` keeps "看起来不错" (a compliment) out of the correction list.
  /(?:不要|别|停|(?<!不)错|不对|不是|改成|应该|回退|撤销|重来|漏了|弄错|弄坏|搞坏|坏了|别这样|禁止|不允许)/,
];

/**
 * A standalone dismissal: the WHOLE message is "never mind" / "forget it" /
 * "ignore that", optionally followed by a benign continuation ("ship it",
 * "looks good", "carry on", "proceed"). A dismissal word inside a longer,
 * corrective message ("don't forget that you broke the build") is NOT one.
 */
const DISMISSAL_LEAD =
  /^(?:never\s+mind|forget\s+(?:it|that)|ignore\s+(?:it|that)|算了|没关系|没事|不用了|别管(?:它|那个)?|别在意)/i;

/** The benign continuations a standalone dismissal may end with. */
const DISMISSAL_TAIL =
  /^(?:(?:[,，\s]*(?:ship\s+it|looks?\s+good|carry\s+on|proceed|continue|it'?s\s+fine|all\s+good|thanks|谢谢|继续|没问题|可以|好的|行)))*[.!。！\s]*$/i;

/** True when the entire message is a dismissal, not a correction. */
function isStandaloneDismissal(text: string): boolean {
  if (!DISMISSAL_LEAD.test(text)) return false;
  const rest = text.replace(DISMISSAL_LEAD, "").trim();
  return rest.length === 0 || DISMISSAL_TAIL.test(rest);
}

/** A clearly additive/positive follow-up, which is never a correction. */
const BENIGN_INTERJECTION_PATTERNS: readonly RegExp[] = [
  /\b(?:also|and also|additionally|furthermore|nice|thanks|thank you|looks good|great|could you also|please also)\b/i,
  /(?:另外|顺便|还有|再加|也请|看起来不错|很好|谢谢|辛苦了)/,
];

/**
 * Whether a user interjection is a corrective override (a regression signal) as
 * opposed to a benign additive note. Regression rollback is deliberately
 * conservative: an Evolution is only withdrawn for a correction.
 */
export function isCorrectiveOverride(message: string): boolean {
  const text = message.trim();
  if (text.length === 0) return false;
  if (isStandaloneDismissal(text)) return false;
  // "Never mind, keep it simple." dismisses the topic; a dismissal lead with no
  // corrective remainder stays benign. A corrective remainder ("never mind the
  // tests, but don't do that again") is still a regression.
  if (DISMISSAL_LEAD.test(text)) {
    const rest = text.replace(DISMISSAL_LEAD, "").trim();
    if (rest.length === 0) return false;
    if (!CORRECTIVE_OVERRIDE_PATTERNS.some((pattern) => pattern.test(rest))) {
      return false;
    }
  }
  const corrective = CORRECTIVE_OVERRIDE_PATTERNS.some((pattern) =>
    pattern.test(text),
  );
  if (!corrective) return false;
  // "Also fix the typo" is additive even though it contains a corrective verb.
  if (
    BENIGN_INTERJECTION_PATTERNS.some((pattern) => pattern.test(text)) &&
    !/(?:不要|别|停|(?<!不)错|不对|不是|改成|回退|撤销|\bstop\b|\bdon'?t\b|\bwrong\b|\brevert\b)/i.test(
      text,
    )
  ) {
    return false;
  }
  return true;
}

/**
 * True when `relativePath` is a normalized Markdown document inside the
 * `<habits|agents>` folder for its kind, and the document really is the target:
 * its file stem OR its frontmatter id names the target (a user may rename a file
 * by hand while keeping the frontmatter id).
 * A relative path is the ONLY thing the writer joins onto the Home Repo root,
 * so a traversal, an absolute path, a foreign extension, a document outside
 * `habits/`/`agents/`, or a mismatch between the declared id and the file it
 * would write is refused here. Habits may live one scope folder deep
 * (`habits/global/<id>.md`), Agents directly under `agents/`.
 */
function pathEscapeViolation(
  target: EvolutionTargetDocument,
): EvolutionGuardrailViolation | null {
  const relativePath = target.relativePath;
  const segments = relativePath.split("/");
  const fileName = segments[segments.length - 1] ?? "";
  const expectedDirectory = EVOLUTION_TARGET_DIRECTORIES[target.kind];
  const forbidden =
    relativePath.length === 0 ||
    relativePath.startsWith("/") ||
    relativePath.includes("\\") ||
    relativePath.includes("\0") ||
    segments.length < 2 ||
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    ) ||
    segments[0] !== expectedDirectory ||
    !fileName.endsWith(".md") ||
    (fileName.slice(0, -3) !== target.id &&
      frontmatterDocumentId(target.raw) !== target.id);
  if (forbidden) {
    return {
      code: "path_escape",
      message: `Evolution target path ${JSON.stringify(relativePath)} is not a Markdown ${target.kind} document for id ${JSON.stringify(target.id)} under ${JSON.stringify(expectedDirectory)}/`,
    };
  }
  return null;
}

/** The `id` a document's own YAML frontmatter declares, or `null`. */
function frontmatterDocumentId(raw: string): string | null {
  const parsed = parseFrontmatter(raw);
  if (parsed.status !== "frontmatter") return null;
  const id = parsed.block.data.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/** Non-empty lines of a Markdown body, in order. */
function bodyLines(body: string): string[] {
  return body.split(/\r?\n/);
}

/**
 * A rule line without its Markdown list marker, so a model may target
 * `- State exactly which commands ran.` as `State exactly which commands ran.`
 * and still resolve to exactly one line.
 */
export function normalizeRuleLineForMatch(line: string): string {
  return line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "").trim();
}

/** Indices of the lines whose normalized rule text equals `text`. */
function matchingLineIndexes(lines: readonly string[], text: string): number[] {
  const wanted = normalizeRuleLineForMatch(text);
  if (wanted.length === 0) return [];
  const analysis = analyzeMarkdownDocument(lines.join("\n"));
  const matches: number[] = [];
  for (const [index, line] of lines.entries()) {
    // A fenced code example, a heading, or a Setext underline is never a rule
    // occurrence the writer may delete.
    if (analysis[index]?.isStructural === true) continue;
    if (normalizeRuleLineForMatch(line) === wanted) matches.push(index);
  }
  return matches;
}

/** The leading list marker and indentation a replacement line must keep. */
function linePrefix(line: string): string {
  const match = /^(\s*(?:(?:[-*+])|(?:\d+[.)]))?\s*)/.exec(line);
  return match?.[1] ?? "";
}

/**
 * Refuses any delta that would let an Evolution rewrite a whole document or
 * edit authority rather than knowledge. Returns every violation so a rejection
 * explains itself completely (and so tests can assert a specific code).
 */
export function evaluateEvolutionGuardrails(input: {
  target: EvolutionTargetDocument | null;
  delta: EvolutionDelta;
  /** The model's declared authority impact (ADR-0007). */
  authorityImpact?: EvolutionAuthorityImpact;
}): EvolutionGuardrailViolation[] {
  const { target, delta } = input;
  const declaredImpact = authorityImpactViolation(input.authorityImpact);
  if (target === null) {
    return [
      {
        code: "unknown_target",
        message:
          "An Evolution must refine an existing Home Repo Habit or Agent; no target document was found",
      },
    ];
  }
  const violations: EvolutionGuardrailViolation[] = declaredImpact
    ? [declaredImpact]
    : [];

  const pathViolation = pathEscapeViolation(target);
  if (pathViolation !== null) violations.push(pathViolation);

  if (target.locked) {
    violations.push({
      code: "locked_target",
      message: `"${target.title}" is locked by the user; autonomous evolution may never edit a locked ${target.kind}`,
    });
  }

  const content = delta.content ?? "";
  const targetText = delta.target ?? "";

  const ruleTextMissing =
    delta.kind === "remove"
      ? targetText.trim().length === 0
      : content.trim().length === 0;
  if (ruleTextMissing) {
    violations.push({
      code: "empty_delta",
      message:
        delta.kind === "remove"
          ? "A remove delta must name the exact rule line it removes"
          : "An Evolution delta must contribute one new rule line",
    });
    return violations;
  }

  if (delta.kind !== "append" && targetText.trim().length === 0) {
    violations.push({
      code: "empty_delta",
      message: `A ${delta.kind} delta must name the exact rule line it targets`,
    });
    return violations;
  }

  // Incremental deltas only: one line of new knowledge per commit.
  if (/[\r\n]/.test(content)) {
    violations.push({
      code: "full_file_rewrite",
      message:
        "An Evolution delta must be a single incremental rule line, never a multi-line rewrite of the document",
    });
  }
  if (content.trim().length > MAX_EVOLUTION_RULE_LENGTH) {
    violations.push({
      code: "full_file_rewrite",
      message: `An Evolution rule line may be at most ${MAX_EVOLUTION_RULE_LENGTH} characters`,
    });
  }

  // The authority gate is applied to the CONTENT that would be written, so a
  // smuggled instruction never reaches the Home Repo at all.
  const gate = evaluateAuthorityGate(content);
  if (gate.permissionEscalation) {
    violations.push({
      code: "permission_escalation",
      message:
        "Autonomous evolution may never change tool permissions, the Harness or model binding, the sandbox, or the permission boundary",
    });
  }
  if (gate.safetyGuardrail) {
    violations.push({
      code: "safety_guardrail",
      message:
        "Autonomous evolution may never remove, weaken, or bypass human oversight; a rule may only REQUIRE it or prohibit acting without it",
    });
  }

  // A delta that renders a frontmatter key would be a document-shape change
  // rather than an incremental rule, so reserved keys are refused outright.
  const strippedContent = content.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "");
  const keyValue = KEY_VALUE_LINE.exec(strippedContent);
  if (
    keyValue !== null &&
    RESERVED_FRONTMATTER_KEYS.has(keyValue[1]!.toLowerCase())
  ) {
    violations.push({
      code: "reserved_frontmatter",
      message: `"${keyValue[1]}" is reserved metadata; an Evolution may only add or refine a rule line`,
    });
  }

  const lines = bodyLines(target.body);
  const documentAnalysis = analyzeMarkdownDocument(target.body);
  if (delta.kind === "append") {
    const duplicate = lines.some(
      (line) => normalizeRuleLineForMatch(line) === normalizeRuleLineForMatch(content),
    );
    if (duplicate) {
      violations.push({
        code: "duplicate_rule",
        message: "That rule already exists in the target document",
      });
    }
  } else {
    const allMatches = matchingLineIndexes(lines, targetText);
    const occurrence = delta.occurrence ?? null;
    const selected =
      occurrence === null
        ? allMatches
        : occurrence >= 1 && occurrence <= allMatches.length
          ? [allMatches[occurrence - 1]!]
          : [];
    // Deleting or rewriting an EXISTING user-protective rule is refused: the
    // content-level scan above only sees what the delta ADDS, and a `remove`
    // adds nothing at all.
    const analysisLine =
      selected.length === 1 ? documentAnalysis[selected[0]!] : undefined;
    if (analysisLine !== undefined && analysisLine.isProtected) {
      const protectedBy = analysisLine.protectedBySection
        ? `the "${analysisLine.headingStack.at(-1) ?? "safety"}" section`
        : "a user-protective rule";
      violations.push({
        code: "safety_guardrail",
        message: `That line is ${protectedBy}; autonomous evolution may never ${
          delta.kind === "remove" ? "delete" : "rewrite"
        } an existing safety, permission, or approval rule`,
      });
    }
    if (selected.length === 0) {
      violations.push({
        code: "delta_target_missing",
        message: `No line in "${target.title}" matches the exact text this delta targets${
          occurrence !== null ? ` at occurrence ${occurrence}` : ""
        }`,
      });
    } else if (occurrence === null && allMatches.length > 1) {
      violations.push({
        code: "delta_target_ambiguous",
        message: `The targeted text appears ${allMatches.length} times in "${target.title}"; name a unique line or an occurrence`,
      });
    } else if (
      delta.kind === "replace" &&
      normalizeRuleLineForMatch(content) === normalizeRuleLineForMatch(targetText)
    ) {
      violations.push({
        code: "empty_delta",
        message: "A replace delta must actually change the rule line it targets",
      });
    }
  }

  if (violations.length === 0) {
    const retained = retainedNonEmptyLines(lines, delta, targetText);
    const original = lines.filter((line) => line.trim().length > 0).length;
    if (
      original > 0 &&
      retained < Math.max(1, Math.ceil(original * MIN_EVOLUTION_BODY_RETENTION))
    ) {
      violations.push({
        code: "full_file_rewrite",
        message:
          "This delta would remove most of the document; an Evolution must preserve the existing knowledge it refines",
      });
    }
  }

  return violations;
}

/** Non-empty original lines a delta leaves in place (or rewrites in place). */
function retainedNonEmptyLines(
  lines: readonly string[],
  delta: EvolutionDelta,
  targetText: string,
): number {
  const allMatches = matchingLineIndexes(lines, targetText);
  const occurrence = delta.occurrence ?? null;
  const removed =
    delta.kind === "remove"
      ? new Set(
          occurrence === null
            ? allMatches
            : allMatches.slice(occurrence - 1, occurrence),
        )
      : new Set<number>();
  let retained = 0;
  for (const [index, line] of lines.entries()) {
    if (line.trim().length === 0) continue;
    if (removed.has(index)) continue;
    retained += 1;
  }
  return retained;
}

/** The exact line edit a delta performs, plus what the timeline renders. */
export interface EvolutionBodyEdit {
  body: string;
  /** Lines of the previous body this delta removed or rewrote. */
  removedLines: number;
  /** Lines this delta added. */
  addedLines: number;
  diffLines: DiffLine[];
  /** Estimated context-token change the refined document causes. */
  tokenDelta: number;
}

export type EvolutionPlan =
  | ({ ok: true } & EvolutionBodyEdit)
  | { ok: false; violations: EvolutionGuardrailViolation[] };

/**
 * Applies one delta to a Markdown body. Frontmatter is never part of the body,
 * so it can never be touched by an Evolution; the caller reattaches it
 * byte-for-byte.
 *
 * Throws only when called with a delta `evaluateEvolutionGuardrails()` already
 * refused, so no caller can accidentally bypass the guardrails.
 */
export function applyEvolutionDelta(input: {
  target: EvolutionTargetDocument | null;
  delta: EvolutionDelta;
  authorityImpact?: EvolutionAuthorityImpact;
}): EvolutionBodyEdit {
  const plan = planEvolutionDelta(input);
  if (!plan.ok) {
    throw new EvolutionGuardrailError(plan.violations);
  }
  const { ok: _ok, ...edit } = plan;
  return edit;
}

/**
 * The single entry point a Daemon (or a test) uses to judge a proposed delta:
 * guardrails first, then the exact atomic body edit they authorize.
 */
export function planEvolutionDelta(input: {
  target: EvolutionTargetDocument | null;
  delta: EvolutionDelta;
  authorityImpact?: EvolutionAuthorityImpact;
}): EvolutionPlan {
  const target = input.target;
  const delta = input.delta;
  const violations = evaluateEvolutionGuardrails({
    target,
    delta,
    ...(input.authorityImpact !== undefined
      ? { authorityImpact: input.authorityImpact }
      : {}),
  });
  if (violations.length > 0 || target === null) {
    return { ok: false, violations };
  }

  const eol = target.body.includes("\r\n") ? "\r\n" : "\n";
  const lines = bodyLines(target.body);
  const content = (delta.content ?? "").trim();
  const targetText = (delta.target ?? "").trim();
  let nextBody: string;
  const diffLines: DiffLine[] = [];
  let removedLines = 0;
  let addedLines = 0;

  if (delta.kind === "append") {
    // Insert the new rule before any trailing blank lines, so nothing else in
    // the document changes.
    let end = lines.length;
    while (end > 0 && lines[end - 1]!.trim().length === 0) end -= 1;
    const prefixLines = lines.slice(0, end);
    const suffixLines = lines.slice(end);
    // A Habit/Agent body is usually a bullet list: continue it instead of
    // leaving a lazy continuation line under the last bullet.
    const lastRule = [...prefixLines]
      .reverse()
      .find((line) => line.trim().length > 0);
    const marker = lastRule === undefined ? null : /^(\s*(?:[-*+]|\d+[.)])\s+)/.exec(lastRule);
    const written = marker === null ? content : `${marker[1]}${content}`;
    nextBody =
      [...prefixLines, written, ...suffixLines].join(eol) +
      (suffixLines.length === 0 ? eol : "");
    addedLines = 1;
    diffLines.push({ type: "add", text: written });
  } else {
    const allMatches = matchingLineIndexes(lines, targetText);
    const occurrence = delta.occurrence ?? null;
    const index =
      occurrence === null
        ? allMatches[0]!
        : allMatches[occurrence - 1]!;
    const existing = lines[index]!;
    const removed = existing.trim();
    diffLines.push({ type: "del", text: removed });
    removedLines = 1;
    if (delta.kind === "replace") {
      const written = `${linePrefix(existing)}${content}`;
      lines[index] = written;
      addedLines = 1;
      diffLines.push({ type: "add", text: written });
    } else {
      // Nothing else in the document moves: exactly one line disappears.
      lines.splice(index, 1);
    }
    nextBody = lines.join(eol);
  }

  if (target.body.endsWith("\n") && !nextBody.endsWith("\n")) {
    nextBody += eol;
  }

  return {
    ok: true,
    body: nextBody,
    removedLines,
    addedLines,
    diffLines,
    tokenDelta: estimateTokens(nextBody) - estimateTokens(target.body),
  };
}

/** Thrown by `applyEvolutionDelta` so a caller cannot ignore a refusal. */
export class EvolutionGuardrailError extends Error {
  readonly violations: readonly EvolutionGuardrailViolation[];

  constructor(violations: readonly EvolutionGuardrailViolation[]) {
    super(
      `Evolution guardrails refused the delta: ${violations
        .map((violation) => `${violation.code} (${violation.message})`)
        .join("; ")}`,
    );
    this.name = "EvolutionGuardrailError";
    this.violations = violations;
  }
}

/**
 * The evidence an applied Evolution is attributed to (ADR-0005, ADR-0008): the
 * Friction it answers, the Context Snapshots that were in force, and the
 * Mission outcome that produced the lesson.
 */
export interface EvolutionEvidence {
  missionObjective: string;
  outcome: string;
  signal: EvolutionSignal;
  harnessId: string | null;
  frictionIds: string[];
  contextSnapshotIds: string[];
  /** The Home Repo version the attribution was compiled against. */
  homeCommit: string | null;
  /** The rules the attributed Context Snapshots actually admitted. */
  includedRuleIds: string[];
  /** The model's one-line lesson, verbatim. */
  lesson: string;
  /** The friction message (or outcome note) the timeline shows as the trigger. */
  quote: string;
  /** Redaction categories applied to an onboarding seed before persistence. */
  redactions?: string[];
  /** Local history attribution for an onboarding seed (redacted display values). */
  historySource?: string | null;
  historyProject?: string | null;
  historyTranscript?: string | null;
}

export const evolutionEvidenceSchema = z.object({
  missionObjective: z.string(),
  outcome: z.string(),
  signal: evolutionSignalSchema,
  harnessId: z.string().min(1).nullable(),
  frictionIds: z.array(z.string()),
  contextSnapshotIds: z.array(z.string()),
  homeCommit: z.string().min(1).nullable(),
  includedRuleIds: z.array(z.string()),
  lesson: z.string().min(1),
  quote: z.string(),
  redactions: z.array(z.string()).default([]),
  historySource: z.string().nullable().default(null),
  historyProject: z.string().nullable().default(null),
  historyTranscript: z.string().nullable().default(null),
});

/**
 * One applied (or reverted) Evolution. The record is the Timeline's read model:
 * it names a real `Home Repo` Git commit, the delta it committed, and the
 * evidence it is attributed to.
 */
export interface EvolutionRecord {
  id: string;
  missionId: string;
  projectId: string;
  targetKind: EvolutionTargetKind;
  targetId: string;
  targetTitle: string;
  /** Home-Repo-relative path of the refined document. */
  targetPath: string;
  /** The cadence that produced this Evolution (ADR-0005, Issue #10). */
  origin: EvolutionOrigin;
  action: EvolutionAction;
  /** True when the action archived the WHOLE Habit document. */
  archived: boolean;
  title: string;
  signal: EvolutionSignal;
  rationale: string;
  delta: EvolutionDelta;
  /** The Home Repo commit the delta was applied on top of. */
  baseCommit: string;
  /** The atomic commit that carries ONLY this delta. */
  commitHash: string;
  status: EvolutionStatus;
  /** The commit a revert created, when one happened. */
  revertCommit: string | null;
  rollbackReason: string | null;
  evidence: EvolutionEvidence;
  diffLines: DiffLine[];
  tokenDelta: number;
  createdAt: string;
  appliedAt: string;
  revertedAt: string | null;
}

const diffLineSchema = z.object({
  type: z.enum(["ctx", "add", "del"]),
  text: z.string(),
});

export const evolutionRecordSchema = z.object({
  id: z.string().min(1),
  missionId: z.string().min(1),
  projectId: z.string().min(1),
  targetKind: evolutionTargetKindSchema,
  targetId: z.string().min(1),
  targetTitle: z.string().min(1),
  targetPath: z.string().min(1),
  origin: evolutionOriginSchema.default("reflection"),
  action: evolutionActionSchema.default("update"),
  archived: z.boolean().default(false),
  title: z.string().min(1),
  signal: evolutionSignalSchema,
  rationale: z.string(),
  delta: evolutionDeltaSchema,
  baseCommit: z.string().min(1),
  commitHash: z.string().min(1),
  status: z.enum(["applied", "reverted", "auto-reverted"]),
  revertCommit: z.string().min(1).nullable(),
  rollbackReason: z.string().nullable(),
  evidence: evolutionEvidenceSchema,
  diffLines: z.array(diffLineSchema),
  tokenDelta: z.number().int(),
  createdAt: z.string().min(1),
  appliedAt: z.string().min(1),
  revertedAt: z.string().min(1).nullable(),
});

/** One Context Snapshot cited as Evolution attribution, trimmed for the UI. */
export const evolutionSnapshotAttributionSchema = z.object({
  id: z.string().min(1),
  scope: z.enum(["leader_turn", "worker_run"]),
  /** The Agent whose role instructions headed this compiled context. */
  agentId: z.string().min(1).nullable(),
  homeCommit: z.string().min(1).nullable(),
  tokenEstimate: z.number().int().nonnegative(),
  includedRuleIds: z.array(z.string()),
  createdAt: z.string().min(1),
});

export type EvolutionSnapshotAttribution = z.infer<
  typeof evolutionSnapshotAttributionSchema
>;

/** Everything the Evolution Timeline shows for one commit (AC 4). */
export interface EvolutionInspection {
  evolution: EvolutionRecord;
  /** Whether the refined Habit or Agent is currently locked by the user. */
  targetLocked: boolean;
  /** True when the target document or commit no longer exists in the Home Repo. */
  targetMissing: boolean;
  /** The real unified diff of the Evolution commit. */
  patch: string;
  friction: FrictionRecord[];
  snapshots: EvolutionSnapshotAttribution[];
}

export const evolutionInspectionSchema = z.object({
  evolution: evolutionRecordSchema,
  targetLocked: z.boolean(),
  targetMissing: z.boolean(),
  patch: z.string(),
  friction: z.array(
    z.object({
      id: z.string().min(1),
      missionId: z.string().min(1),
      workerRunId: z.string().min(1).nullable(),
      kind: z.string().min(1),
      message: z.string(),
      createdAt: z.string().min(1),
    }),
  ),
  snapshots: z.array(evolutionSnapshotAttributionSchema),
});

/**
 * One live Evolution timeline event. The Desktop app shows its quiet micro
 * notice from these, so they are separate from the Mission event stream: an
 * Evolution outlives the Mission that produced it.
 */
export const EVOLUTION_EVENT_TYPES = [
  "evolution.applied",
  "evolution.reverted",
  "evolution.auto-reverted",
  /** A rollback that could not apply cleanly; the Evolution stays in force. */
  "evolution.revert-failed",
  "evolution.skipped",
] as const;

export type EvolutionEventType = (typeof EVOLUTION_EVENT_TYPES)[number];

export const evolutionEventTypeSchema = z.enum(EVOLUTION_EVENT_TYPES);

export interface EvolutionEvent {
  type: EvolutionEventType;
  missionId: string;
  /** The Evolution a `applied`/`reverted` event names; `null` for a skip. */
  evolution: EvolutionRecord | null;
  /** Why a reflection made zero edits (only on `evolution.skipped`). */
  reason: string | null;
  createdAt: string;
}

export const evolutionEventSchema = z.object({
  type: evolutionEventTypeSchema,
  missionId: z.string().min(1),
  evolution: evolutionRecordSchema.nullable(),
  reason: z.string().nullable(),
  createdAt: z.string().min(1),
});

/** An optional human explanation attached to a one-click rollback. */
export const evolutionRevertInputSchema = z.object({
  reason: z.string().trim().min(1).max(600).optional(),
});

export type EvolutionRevertInput = z.infer<typeof evolutionRevertInputSchema>;

export const evolutionListResponseSchema = z.object({
  evolutions: z.array(evolutionRecordSchema),
});

export const evolutionResponseSchema = z.object({
  evolution: evolutionRecordSchema,
});

export const evolutionInspectionResponseSchema = z.object({
  inspection: evolutionInspectionSchema,
});

/**
 * Extracts the ONE JSON object a reflection turn must answer with. CLI
 * Harnesses wrap JSON in prose or fences often enough that a strict parse of
 * the whole output would throw away a valid reflection.
 */
export function parseEvolutionReflection(
  output: string,
): { ok: true; reflection: EvolutionReflection } | { ok: false; reason: string } {
  const text = output.trim();
  if (text.length === 0) {
    return { ok: false, reason: "the reflection turn produced no output" };
  }
  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/i.exec(text);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) candidates.push(text.slice(start, end + 1));
  candidates.push(text);
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const result = evolutionReflectionSchema.safeParse(parsed);
    if (result.success) return { ok: true, reflection: result.data };
  }
  return {
    ok: false,
    reason: "the reflection turn did not answer with a valid Evolution JSON object",
  };
}
