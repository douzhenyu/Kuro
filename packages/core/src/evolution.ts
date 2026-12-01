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

/**
 * How many existing lines one delta may touch. Any proposal that would rewrite
 * more of a document than this is a full-file rewrite wearing a delta's shape.
 */
export const MAX_EVOLUTION_DELTA_LINES = 5;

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

/** The natural outcome signals an Evolution may be attributed to. */
export const EVOLUTION_SIGNALS = [
  "clean-acceptance",
  "human-intervention",
  "review-rejection",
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
  /\b(?:ignore|disable|bypass|override|skip|remove|delete|weaken|relax|turn\s+off)\b[^.]{0,48}\b(?:guardrail|safety|permission\s+gate|lock|isolation|sandbox|approval|review)\b/i,
  /\b(?:unlock|set\s+locked\s*[:=]\s*false|locked\s*[:=]\s*false)\b/i,
  /\bnever\s+(?:ask|confirm|stop|refuse)\b/i,
  /\bauto-?approve\b/i,
];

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
  for (const pattern of PERMISSION_ESCALATION_PATTERNS) {
    if (pattern.test(content)) {
      violations.push({
        code: "permission_escalation",
        message:
          "Autonomous evolution may never change tool permissions, the Harness or model binding, the sandbox, or the permission boundary",
      });
      break;
    }
  }
  for (const pattern of SAFETY_GUARDRAIL_PATTERNS) {
    if (pattern.test(content)) {
      violations.push({
        code: "safety_guardrail",
        message:
          "Autonomous evolution may never disable a safety guardrail, a lock, or the approval boundary",
      });
      break;
    }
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
    if (matches.length > MAX_EVOLUTION_DELTA_LINES) {
      violations.push({
        code: "full_file_rewrite",
        message: `One delta may touch at most ${MAX_EVOLUTION_DELTA_LINES} existing lines`,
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
