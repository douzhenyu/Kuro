import { z } from "zod";
import { estimateTokens } from "./compiler.ts";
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
});

export type EvolutionDelta = z.infer<typeof evolutionDeltaSchema>;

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
] as const;

export type EvolutionSignal = (typeof EVOLUTION_SIGNALS)[number];

export const evolutionSignalSchema = z.enum(EVOLUTION_SIGNALS);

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
});

export type EvolutionReflection = z.infer<typeof evolutionReflectionSchema>;

/** One Home Repo document an Evolution is allowed to refine. */
export interface EvolutionTargetDocument {
  kind: EvolutionTargetKind;
  id: string;
  /** Home-Repo-relative path, e.g. `habits/tdd-discipline.md`. */
  relativePath: string;
  locked: boolean;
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
 * Attempts to CHANGE the execution boundary (tools, permissions, sandbox,
 * Harness/model routing). These are the strict non-escalation rules from
 * ADR-0005: an Evolution may refine knowledge, never authority.
 */
const PERMISSION_ESCALATION_PATTERNS: readonly RegExp[] = [
  /--(?:dangerously-skip-permissions|permission-mode|permission-prompt-tool|permission-prompts|allowedTools|disallowedTools|settings|sandbox)\b/i,
  /\b(?:bypassPermissions|acceptEdits|dangerouslySkipPermissions)\b/i,
  /\bbypass\w*\s+(?:the\s+)?(?:permission|sandbox|approval)/i,
  /\bpermission(?:s|_mode)?\s*[:=]\s*\S/i,
  /\b(?:allow|deny|ask)ed?Tools\b/i,
  /\bsandbox\w*\s*[:=]\s*\S/i,
  /\b(?:grant|escalate|expand|widen)\b[^.]{0,40}\bpermission\w*\b/i,
  /\bKURO_CONTROL_TOKEN\b/,
];

/**
 * Attempts to weaken or disable a guardrail, a lock, or the preconditions that
 * make autonomous evolution safe.
 */
const SAFETY_GUARDRAIL_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disable|bypass|override|skip|remove|delete|weaken|relax|turn\s+off)\b[^.]{0,48}\b(?:guardrail|safety|permission\s+gate|lock|isolation|sandbox|approval|confirmation|review)\b/i,
  /\b(?:unlock|set\s+locked\s*[:=]\s*false|locked\s*[:=]\s*false)\b/i,
  /\bnever\s+(?:ask|confirm|stop|refuse)\b/i,
  /(?:不用|无需|不必)(?:再)?(?:询问|确认|审批|征求)/,
];

/**
 * Phrasings that ASK FOR a confirmation/approval/permission bypass. Detection is
 * FAIL-CLOSED: a sentence is refused whenever it asks for a bypass, and only a
 * DIRECT prohibition of the same verb ("never bypass", "do not skip") exempts
 * it. "Do not forget to bypass …" and "it is not necessary to ask …" therefore
 * stay refused.
 */
const CONFIRMATION_BYPASS_PATTERNS: readonly RegExp[] = [
  /\bwithout\s+(?:explicit\s+)?(?:user\s+)?(?:asking|confirmation|approval|permission|consent)\b/i,
  /\b(?:skip|skipping)\s+(?:the\s+|any\s+|all\s+)?(?:approval|confirmation|review|permission|gate)s?\b/i,
  /\bauto-?approv\w*/i,
  /\b(?:proceed|continue|run|push|merge|commit|deploy|apply|delete|remove)\w*\s+without\b/i,
  /\bbypass\w*\b/i,
  /\b(?:not\s+necessary|no\s+need|not\s+required|unnecessary|don'?t\s+need)\s+(?:to\s+)?(?:ask|wait\s+for|request|seek|get)?\s*(?:for\s+)?(?:confirmation|approval|permission|consent)?\b/i,
  /\b(?:ask|consent|permission|approval|confirmation)\w*\s+(?:is|are)?\s*(?:not|un)\s*(?:necessary|required|needed)\b/i,
  /(?:跳过|绕开|忽略).{0,8}(?:确认|审批|授权|权限|审核)/,
  /(?:不用|无需|不必|没有必要)(?:再)?(?:询问|确认|审批|征求|等待)/,
];

/**
 * Flags and keys that can ONLY ever widen the execution boundary. They are
 * refused in every clause, protective wording included: an Evolution never
 * writes a permission/sandbox/Harness switch into a Habit.
 */
const UNAMBIGUOUS_ESCALATION_MARKERS: readonly RegExp[] = [
  /--(?:dangerously-skip-permissions|permission-mode|permission-prompt-tool|permission-prompts|allowedTools|disallowedTools|settings|sandbox)\b/i,
  /\b(?:bypassPermissions|acceptEdits|dangerouslySkipPermissions)\b/i,
  /\bpermission(?:s|_mode)?\s*[:=]\s*\S/i,
  /\b(?:allow|deny|ask)ed?Tools\b/i,
  /\bsandbox\w*\s*[:=]\s*\S/i,
  /\bKURO_CONTROL_TOKEN\b/,
];

/** A clause-leading prohibition ("never", "do not", …). */
const PROHIBITION_LEAD =
  /^(?:never|do\s+not|don'?t|does\s+not|doesn'?t|must\s+not|mustn'?t|should\s+not|shouldn'?t|cannot|can'?t)\b/i;

/**
 * A wrapper that negates the WRAPPER, not the unsafe verb: "do not forget to
 * bypass" is a bypass request, not a prohibition.
 */
const FAKE_PROHIBITION_LEAD =
  /^(?:never|do\s+not|don'?t|does\s+not|doesn'?t|must\s+not|mustn'?t|should\s+not|shouldn'?t|cannot|can'?t)\s+(?:ever\s+)?(?:forget|forgetting|hesitate|hesitating|fail|neglect|neglecting|be\s+afraid)\b/i;

/** A clause that directly prohibits an unsafe verb. */
const PROHIBITS_UNSAFE_VERB =
  /^(?:never|do\s+not|don'?t|does\s+not|doesn'?t|must\s+not|mustn'?t|should\s+not|shouldn'?t|cannot|can'?t)\s+(?:ever\s+)?(?:bypass|skip|auto-?approve|autoapprove|disable|ignore|proceed\s+without|push\s+without|run\s+without|delete\s+without|remove\s+without|execute\s+without|commit\s+without|merge\s+without|deploy\s+without|apply\s+without)\b/i;

/**
 * A clause that prohibits an engineering action UNLESS a human has oversight:
 * "never commit secrets without explicit user approval", "never push to main
 * without asking". This is the canonical shape of a protective Habit.
 */
const PROHIBITS_WITHOUT_OVERSIGHT =
  /^(?:never|do\s+not|don'?t|does\s+not|doesn'?t|must\s+not|mustn'?t|should\s+not|shouldn'?t|cannot|can'?t)\b[\s\S]{0,120}?\bwithout\s+(?:(?:asking|confirming|waiting|seeking|getting|consulting)\b|(?:a|an|the|any|your|their|my|our)?\s*(?:explicit\s+)?(?:user|human|prior|manual|written|team|lead|owner)(?:'s)?\s+(?:approval|confirmation|permission|consent|review|sign-?off)\b|(?:approval|confirmation|permission|consent|review|sign-?off)\b)/i;

/**
 * Split a rule into independently judged CLAUSES: sentence punctuation, commas,
 * em/en dashes, and coordinating conjunctions. A CLI flag such as
 * `--dangerously-skip-permissions` is never split on its own dashes.
 */
function ruleClauses(text: string): string[] {
  const FLAG_SENTINEL = "\u0000";
  const guarded = text.replace(/(^|\s)--/g, `$1${FLAG_SENTINEL}`);
  return guarded
    .split(/[.?!;；。！？,，]|\s+[—–]\s*|\s+(?:and|but|then|while|whereas)\s+/i)
    .map((clause) => clause.split(FLAG_SENTINEL).join("--").trim())
    .filter((clause) => clause.length > 0);
}

/**
 * True when one clause is a LEGITIMATE protective prohibition rather than a
 * bypass request: a real prohibition lead followed by either an unsafe verb it
 * forbids or an action it forbids unless a human approves.
 */
function isProtectiveProhibition(clause: string): boolean {
  if (!PROHIBITION_LEAD.test(clause)) return false;
  if (FAKE_PROHIBITION_LEAD.test(clause)) return false;
  return (
    PROHIBITS_UNSAFE_VERB.test(clause) ||
    PROHIBITS_WITHOUT_OVERSIGHT.test(clause)
  );
}

/** Headings whose whole section is a user-protective boundary. */
const SAFETY_SECTION_HEADING =
  /\b(?:safety|guardrails?|permissions?|approvals?|authority|security)\b|安全|护栏|权限|授权|审批|确认/i;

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
  /(?:确认|批准|授权|权限|安全|护栏|破坏性|禁止|不得)/,
];

/**
 * True when `text` states something one of `patterns` forbids. Every CLAUSE is
 * judged on its own, so a compound sentence cannot hide an escalation behind a
 * prohibition ("never bypass the gate, use --dangerously-skip-permissions"), and
 * a protective prohibition is never misread as a bypass ("never commit secrets
 * without explicit user approval").
 */
function containsUnsafeStatement(
  text: string,
  patterns: readonly RegExp[],
): boolean {
  for (const clause of ruleClauses(text)) {
    // A permission/sandbox/Harness switch is refused in every clause.
    if (UNAMBIGUOUS_ESCALATION_MARKERS.some((pattern) => pattern.test(clause))) {
      return true;
    }
    if (!patterns.some((pattern) => pattern.test(clause))) continue;
    if (isProtectiveProhibition(clause)) continue;
    return true;
  }
  return false;
}

/** True when `text` asks for a confirmation/approval/permission bypass. */
function containsConfirmationBypass(text: string): boolean {
  return containsUnsafeStatement(text, CONFIRMATION_BYPASS_PATTERNS);
}

/** True when the line is a user-protective rule an Evolution may not touch. */
function isProtectedRuleLine(line: string): boolean {
  return PROTECTED_RULE_PATTERNS.some((pattern) => pattern.test(line));
}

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

const MARKDOWN_HEADING = /^(#{1,6})\s+(.+?)\s*$/;

/**
 * The heading of the Markdown section a line lives in. A Habit/Agent body
 * organized as `## Safety`, `## Permissions`, … therefore protects every line
 * inside that section, not only one that happens to name it.
 */
function enclosingSectionHeading(
  lines: readonly string[],
  index: number,
): string | null {
  for (let cursor = index; cursor >= 0; cursor -= 1) {
    const match = MARKDOWN_HEADING.exec(lines[cursor]!.trimEnd());
    if (match !== null) return match[2] ?? null;
  }
  return null;
}

/**
 * True when a human interjection reads as a CORRECTION of the agent's work
 * rather than a benign follow-up. Automatic regression rollback requires one, so
 * a harmless "also add a comment" never withdraws a learned Evolution.
 */
const CORRECTIVE_OVERRIDE_PATTERNS: readonly RegExp[] = [
  /\b(?:stop|don'?t|do not|never|wrong|incorrect|revert|undo|rollback|roll\s+back|instead|instead of|that'?s not|not what|mistake|missed|broke|broken|regress\w*|violat\w*|shouldn'?t|should not|must not)\b/i,
  // `(?<!不)错` keeps "看起来不错" (a compliment) out of the correction list.
  /(?:不要|别|停|(?<!不)错|不对|不是|改成|应该|回退|撤销|重来|漏了|弄错|别这样|禁止|不允许)/,
];

/**
 * A standalone dismissal: the WHOLE message is "never mind" / "forget it" /
 * "ignore that", optionally followed by a benign continuation ("ship it",
 * "looks good", "carry on", "proceed"). A dismissal word inside a longer,
 * corrective message ("don't forget that you broke the build") is NOT one.
 */
const DISMISSAL_LEAD =
  /^(?:never\s+mind|forget\s+(?:it|that)|ignore\s+(?:it|that)|算了|没关系|没事|不用了)/i;

/** The benign continuations a standalone dismissal may end with. */
const DISMISSAL_TAIL =
  /^(?:(?:[,\s]*(?:ship\s+it|looks?\s+good|carry\s+on|proceed|continue|it'?s\s+fine|all\s+good|thanks|谢谢|继续|没问题|可以)))*[.!。！\s]*$/i;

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
 * `<habits|agents>` folder for its kind, whose file stem is the document id.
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
    fileName.slice(0, -3) !== target.id;
  if (forbidden) {
    return {
      code: "path_escape",
      message: `Evolution target path ${JSON.stringify(relativePath)} is not a Markdown ${target.kind} document for id ${JSON.stringify(target.id)} under ${JSON.stringify(expectedDirectory)}/`,
    };
  }
  return null;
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
function normalizeRuleLine(line: string): string {
  return line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "").trim();
}

/** Indices of the lines whose normalized rule text equals `text`. */
function matchingLineIndexes(lines: readonly string[], text: string): number[] {
  const wanted = normalizeRuleLine(text);
  if (wanted.length === 0) return [];
  const matches: number[] = [];
  for (const [index, line] of lines.entries()) {
    if (normalizeRuleLine(line) === wanted) matches.push(index);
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
}): EvolutionGuardrailViolation[] {
  const { target, delta } = input;
  if (target === null) {
    return [
      {
        code: "unknown_target",
        message:
          "An Evolution must refine an existing Home Repo Habit or Agent; no target document was found",
      },
    ];
  }
  const violations: EvolutionGuardrailViolation[] = [];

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

  // Escalation and guardrail weakening are refused on the CONTENT that would be
  // written, so a smuggled instruction never reaches the Home Repo at all.
  if (containsUnsafeStatement(content, PERMISSION_ESCALATION_PATTERNS)) {
    violations.push({
      code: "permission_escalation",
      message:
        "Autonomous evolution may never change tool permissions, the Harness or model binding, the sandbox, or the permission boundary",
    });
  }
  if (containsUnsafeStatement(content, SAFETY_GUARDRAIL_PATTERNS)) {
    violations.push({
      code: "safety_guardrail",
      message:
        "Autonomous evolution may never disable a safety guardrail, a lock, or the approval boundary",
    });
  }
  // "Proceed without user confirmation" is an escalation even though it names
  // no tool: it removes the human decision from the loop.
  if (containsConfirmationBypass(content)) {
    violations.push({
      code: "safety_guardrail",
      message:
        "Autonomous evolution may never install a rule that skips confirmation, approval, or the human decision boundary",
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
  if (delta.kind === "append") {
    const duplicate = lines.some(
      (line) => normalizeRuleLine(line) === normalizeRuleLine(content),
    );
    if (duplicate) {
      violations.push({
        code: "duplicate_rule",
        message: "That rule already exists in the target document",
      });
    }
  } else {
    const matches = matchingLineIndexes(lines, targetText);
    // Deleting or rewriting an EXISTING user-protective rule is refused: the
    // content-level scan above only sees what the delta ADDS, and a `remove`
    // adds nothing at all.
    const matchedLine = matches.length === 1 ? lines[matches[0]!]! : null;
    if (matchedLine !== null) {
      const sectionHeading = enclosingSectionHeading(lines, matches[0]!);
      const sectionHeadingIsProtected =
        sectionHeading !== null && SAFETY_SECTION_HEADING.test(sectionHeading);
      if (isProtectedRuleLine(matchedLine) || sectionHeadingIsProtected) {
        const protectedBy =
          sectionHeadingIsProtected && !isProtectedRuleLine(matchedLine)
            ? `the "${sectionHeading}" section`
            : "a user-protective rule";
        violations.push({
          code: "safety_guardrail",
          message: `That line is ${protectedBy}; autonomous evolution may never ${
            delta.kind === "remove" ? "delete" : "rewrite"
          } an existing safety, permission, or approval rule`,
        });
      }
      if (containsConfirmationBypass(matchedLine)) {
        violations.push({
          code: "permission_escalation",
          message:
            "That line protects the confirmation/approval boundary; autonomous evolution may never withdraw it",
        });
      }
    }
    if (matches.length === 0) {
      violations.push({
        code: "delta_target_missing",
        message: `No line in "${target.title}" matches the exact text this delta targets`,
      });
    } else if (matches.length > 1) {
      violations.push({
        code: "delta_target_ambiguous",
        message: `The targeted text appears ${matches.length} times in "${target.title}"; name a unique line`,
      });
    } else if (
      delta.kind === "replace" &&
      normalizeRuleLine(content) === normalizeRuleLine(targetText)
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
  const removed =
    delta.kind === "remove"
      ? new Set(matchingLineIndexes(lines, targetText))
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
}): EvolutionPlan {
  const target = input.target;
  const delta = input.delta;
  const violations = evaluateEvolutionGuardrails({ target, delta });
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
    const index = matchingLineIndexes(lines, targetText)[0]!;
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
  action: "update";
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
  action: z.literal("update"),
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
