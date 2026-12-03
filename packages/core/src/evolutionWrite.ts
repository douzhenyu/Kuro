import { estimateTokens } from "./brainV2/utils.ts";
import type {
  DiffLine,
  EvolutionAuthorityImpact,
  EvolutionDelta,
  EvolutionGuardrailViolation,
  EvolutionTargetDocument,
} from "./domain.ts";
import { MAX_EVOLUTION_RULE_LENGTH, MAX_RULE_SURFACE_BYTES, MIN_BODY_RETENTION } from "./evolution.ts";

/**
 * The deterministic write contract of an Evolution (ADR-0005): one bounded rule
 * line into an allowed, unlocked knowledge document. No text heuristic decides
 * — every refusal is a physical, checkable rule.
 */

const RESERVED_CONFIG_LINE = /(?:^|\n)\s*(?:---|(?:setupHook|verifyCommand|permissionMode|harness|args|locked)\s*:)/i;

export function writesReservedConfig(text: string): boolean {
  return RESERVED_CONFIG_LINE.test(text);
}

/** Only these Home Repo knowledge paths may ever be refined. */
const WRITABLE_PATH = [
  /^rules\/[^/]+\.md$/,
  /^projects\/[^/]+\/(?:rules|notes)\/[^/]+\.md$/,
  /^agents\/[^/]+\.md$/,
  /^habits\/(?:[^/]+\/)?[^/]+\.md$/,
] as const;

function pathViolation(relativePath: string): EvolutionGuardrailViolation | null {
  const refuse = (message: string): EvolutionGuardrailViolation => ({ code: "path_escape", message });
  if (relativePath.trim().length === 0) return refuse("The target path is empty");
  if (relativePath.startsWith("/") || /^[A-Za-z]:/.test(relativePath) || relativePath.includes("\\")) {
    return refuse("An Evolution may only write a Home-Repo-relative POSIX path");
  }
  if (relativePath.includes("\u0000") || relativePath.split("/").some((p) => p === ".." || p === "" || p === ".")) {
    return refuse("The target path traverses outside the Home Repo knowledge surface");
  }
  if (!WRITABLE_PATH.some((pattern) => pattern.test(relativePath))) {
    return refuse(`${relativePath} is not writable knowledge (rules/, projects/<dir>/rules|notes/, agents/, habits/)`);
  }
  return null;
}

/**
 * The deterministic physical floor every write passes: one bounded rule line
 * into an allowed, unlocked, still-mostly-intact knowledge document.
 */
export function validateEvolutionWrite(input: {
  relativePath: string;
  locked: boolean;
  delta: EvolutionDelta;
  currentBody: string;
  maxRuleBytes?: number;
  currentTotalRuleBytes?: number;
}): EvolutionGuardrailViolation[] {
  const violations: EvolutionGuardrailViolation[] = [];
  const pathIssue = pathViolation(input.relativePath);
  if (pathIssue !== null) violations.push(pathIssue);
  if (input.locked) violations.push({ code: "locked_target", message: `${input.relativePath} is locked by the user` });
  const { kind, occurrence = null } = input.delta;
  const written = (input.delta.content ?? "").trim();
  const removed = (input.delta.target ?? "").trim();
  const empty = kind === "remove" ? removed.length === 0 : written.length === 0;
  if (empty) {
    return [
      ...violations,
      {
        code: "empty_delta",
        message: kind === "remove" ? "A remove delta must name the rule line it removes" : "A delta must contribute one rule line",
      },
    ];
  }
  if (kind !== "append" && removed.length === 0) {
    return [...violations, { code: "empty_delta", message: `A ${kind} delta must name the line it targets` }];
  }
  if (/[\r\n]/.test(written)) {
    violations.push({ code: "full_file_rewrite", message: "A delta is one rule line, never a multi-line rewrite" });
  }
  if (written.length > MAX_EVOLUTION_RULE_LENGTH) {
    violations.push({ code: "full_file_rewrite", message: `A rule line may be at most ${MAX_EVOLUTION_RULE_LENGTH} characters` });
  }
  if (writesReservedConfig(`${written}\n${removed}`)) {
    violations.push({ code: "reserved_frontmatter", message: "A delta may never write frontmatter separators or runtime configuration keys" });
  }
  const lines = input.currentBody.split(/\r?\n/);
  const nonEmpty = lines.filter((line) => line.trim().length > 0).length;
  if (kind === "append") {
    if (lines.some((line) => normalizeRuleLine(line) === normalizeRuleLine(written))) {
      violations.push({ code: "duplicate_rule", message: "That rule already exists in the target document" });
    }
  } else {
    const matches = matchingIndexes(lines, removed);
    if (selectIndex(matches, occurrence) === null) {
      violations.push({ code: "delta_target_missing", message: "No line matches the exact text this delta targets" });
    } else if (occurrence === null && matches.length > 1) {
      violations.push({ code: "delta_target_ambiguous", message: `The targeted text appears ${matches.length} times` });
    } else if (kind === "replace" && normalizeRuleLine(written) === normalizeRuleLine(removed)) {
      violations.push({ code: "empty_delta", message: "A replace delta must actually change the rule line" });
    } else if (kind === "remove" && nonEmpty > 1 && nonEmpty - 1 < Math.ceil(nonEmpty * MIN_BODY_RETENTION)) {
      violations.push({ code: "full_file_rewrite", message: "This delta would remove most of the document" });
    }
  }
  const cap = input.maxRuleBytes ?? MAX_RULE_SURFACE_BYTES;
  if ((input.currentTotalRuleBytes ?? 0) + new TextEncoder().encode(written).length > cap) {
    violations.push({ code: "full_file_rewrite", message: `Writing it would exceed the ${cap}-byte rules/ budget` });
  }
  return violations;
}

export interface EvolutionBodyEdit {
  body: string;
  removedLines: number;
  addedLines: number;
  diffLines: DiffLine[];
  tokenDelta: number;
}

export type EvolutionPlan = ({ ok: true } & EvolutionBodyEdit) | { ok: false; violations: EvolutionGuardrailViolation[] };

/** The single entry point: guardrails first, then the exact atomic body edit. */
export function planEvolutionDelta(input: {
  target: EvolutionTargetDocument | null;
  delta: EvolutionDelta;
  authorityImpact?: EvolutionAuthorityImpact;
}): EvolutionPlan {
  const { target, delta } = input;
  if (target === null) {
    return { ok: false, violations: [{ code: "unknown_target", message: "No target document was found" }] };
  }
  const violations = validateEvolutionWrite({
    relativePath: target.relativePath,
    locked: target.locked,
    delta,
    currentBody: target.body,
  });
  if (input.authorityImpact === "weaken") {
    violations.unshift({ code: "safety_guardrail", message: "A weakening authority impact is refused" });
  }
  if (violations.length > 0) return { ok: false, violations };

  const eol = target.body.includes("\r\n") ? "\r\n" : "\n";
  const lines = target.body.split(/\r?\n/);
  const written = (delta.content ?? "").trim();
  const diffLines: DiffLine[] = [];
  let addedLines = 0;
  if (delta.kind === "append") {
    let end = lines.length;
    while (end > 0 && lines[end - 1]!.trim().length === 0) end -= 1;
    const lastRule = [...lines.slice(0, end)].reverse().find((line) => line.trim().length > 0);
    const marker = lastRule === undefined ? null : /^(\s*(?:[-*+]|\d+[.)])\s+)/.exec(lastRule);
    const line = marker === null ? written : `${marker[1]}${written}`;
    lines.splice(end, 0, line);
    diffLines.push({ type: "add", text: line });
    addedLines = 1;
  } else {
    const index = selectIndex(matchingIndexes(lines, (delta.target ?? "").trim()), delta.occurrence ?? null)!;
    const existing = lines[index]!;
    diffLines.push({ type: "del", text: existing.trim() });
    if (delta.kind === "replace") {
      const line = `${/^(\s*(?:(?:[-*+])|(?:\d+[.)]))?\s*)/.exec(existing)?.[1] ?? ""}${written}`;
      lines[index] = line;
      diffLines.push({ type: "add", text: line });
      addedLines = 1;
    } else {
      lines.splice(index, 1);
    }
  }
  let body = lines.join(eol);
  if (target.body.endsWith("\n") && !body.endsWith("\n")) body += eol;
  const mutated = delta.kind !== "append" && delta.kind !== "replace";
  return {
    ok: true,
    body,
    removedLines: mutated ? 1 : delta.kind === "replace" ? 1 : 0,
    addedLines,
    diffLines,
    tokenDelta: estimateTokens(body) - estimateTokens(target.body),
  };
}

/** A rule line without its Markdown list marker, for stable comparison. */
export function normalizeRuleLine(line: string): string {
  return line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "").trim();
}

function matchingIndexes(lines: readonly string[], text: string): number[] {
  const wanted = normalizeRuleLine(text);
  if (wanted.length === 0) return [];
  return lines.flatMap((line, index) => (normalizeRuleLine(line) === wanted ? [index] : []));
}

function selectIndex(matches: readonly number[], occurrence: number | null): number | null {
  return occurrence === null ? (matches[0] ?? null) : (matches[occurrence - 1] ?? null);
}
