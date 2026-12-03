import { stableHash } from "./utils.ts";
import {
  DEFAULT_RULES_MAX_BYTES,
  DEFAULT_RULES_MAX_LINES,
  MAX_FRESH_RECENT_TURNS,
  type BuiltExternalContextV2,
  type ContextCatalogEntry,
  type KnowledgeDoc,
  type MissionBriefV2,
} from "./types.ts";

/** One canonical turn tail carried into a `fresh`/`handoff` session. */
export interface ContextTurnV2 {
  role: "user" | "assistant";
  content: string;
}

export interface BuildExternalContextV2Input {
  agent: { id: string; role: string; instructions: string };
  /** Home Repo `HEAD` at compile time, or `null` for an unborn repository. */
  homeCommit: string | null;
  /** Global plus current-Project rules (already scoped by the caller). */
  rules: KnowledgeDoc[];
  /** Current-Project notes, surfaced as catalog entries. */
  notes: KnowledgeDoc[];
  skills: Array<{ path: string; title: string; summary: string }>;
  /** Squad blueprints, cataloged for the Main Agent only. */
  squads?: Array<{ path: string; title: string; summary: string }>;
  brief: MissionBriefV2;
  mode: "fresh" | "native_resume" | "handoff";
  currentRequest: string;
  newConstraints?: string[];
  syncNotes?: string[];
  recentTurns?: ContextTurnV2[];
  /**
   * Explicit degradation for a minimal read-only Worker that has neither MCP
   * nor a Shell: its notes are inlined instead of offered through the catalog.
   */
  inlineNotesForNoToolFallback?: boolean;
  maxRuleBytes?: number;
  maxRuleLines?: number;
}

/**
 * Builds the external context for ONE `runAgent()` turn (`brain-v2.md` §3).
 *
 * The static prefix depends only on the Agent role, the admitted rules, and the
 * catalog. It never reads the Mission Brief, the recent turns, or the current
 * request, so it stays byte-identical across consecutive turns of a Mission
 * (and across a Brief update) — `staticPrefixHash` proves it.
 */
export function buildExternalContextV2(
  input: BuildExternalContextV2Input,
): BuiltExternalContextV2 {
  const maxRuleBytes = input.maxRuleBytes ?? DEFAULT_RULES_MAX_BYTES;
  const maxRuleLines = input.maxRuleLines ?? DEFAULT_RULES_MAX_LINES;
  const { included, demoted } = admitRules(
    input.rules,
    maxRuleBytes,
    maxRuleLines,
  );

  const catalog: ContextCatalogEntry[] = [
    ...sortByPath(input.notes).map(
      (note): ContextCatalogEntry => ({
        path: note.relativePath,
        kind: "note",
        title: note.title,
        summary: note.summary,
      }),
    ),
    ...sortByPath(demoted).map(
      (rule): ContextCatalogEntry => ({
        path: rule.relativePath,
        kind: "rule",
        title: rule.title,
        summary: rule.summary,
      }),
    ),
    ...sortByPath(input.skills).map(
      (skill): ContextCatalogEntry => ({
        path: skill.path,
        kind: "skill",
        title: skill.title,
        summary: skill.summary,
      }),
    ),
    ...sortByPath(input.squads ?? []).map(
      (squad): ContextCatalogEntry => ({
        path: squad.path,
        kind: "squad",
        title: squad.title,
        summary: squad.summary,
      }),
    ),
  ];

  const staticSections = [
    renderAgent(input.agent),
    renderRules(included),
    renderCatalog(catalog),
    input.inlineNotesForNoToolFallback === true
      ? renderPreInlinedNotes(input.notes)
      : "",
  ].filter((section) => section.length > 0);
  const staticPrefix = staticSections.join("\n\n");

  const dynamicSections =
    input.mode === "native_resume"
      ? [
          renderNewConstraints(input.newConstraints),
          renderSyncNotes(input.syncNotes),
          renderCurrentRequest(input.currentRequest),
        ]
      : [
          renderMissionBrief(input.brief),
          renderRecentTurns(input.recentTurns ?? []),
          renderCurrentRequest(input.currentRequest),
        ];
  const dynamicSuffix = dynamicSections
    .filter((section) => section.length > 0)
    .join("\n\n");

  const prompt = [staticPrefix, dynamicSuffix]
    .filter((section) => section.length > 0)
    .join("\n\n");

  return {
    staticPrefix,
    dynamicSuffix,
    prompt,
    staticPrefixHash: stableHash(staticPrefix),
    provenance: {
      homeCommit: input.homeCommit,
      includedRuleIds: included.map((rule) => rule.id).sort(),
      demotedRuleIds: demoted.map((rule) => rule.id).sort(),
      catalogedPaths: catalog.map((entry) => entry.path),
    },
  };
}

/**
 * Deterministic hard-cap admission. Locked rules are ALWAYS inlined; an
 * unlocked rule that would exceed the byte or line budget is never deleted —
 * it is demoted into the catalog so it stays in Git and reachable through
 * `read_context`.
 */
function admitRules(
  rules: KnowledgeDoc[],
  maxRuleBytes: number,
  maxRuleLines: number,
): { included: KnowledgeDoc[]; demoted: KnowledgeDoc[] } {
  const included: KnowledgeDoc[] = [];
  const demoted: KnowledgeDoc[] = [];
  let bytes = 0;
  let lines = 0;
  for (const rule of [...rules].sort(compareRules)) {
    const size = ruleSize(rule);
    if (rule.locked) {
      included.push(rule);
      bytes += size.bytes;
      lines += size.lines;
      continue;
    }
    const exceedsBytes = bytes + size.bytes > maxRuleBytes;
    const exceedsLines = lines + size.lines > maxRuleLines;
    if (exceedsBytes || exceedsLines) {
      demoted.push(rule);
      continue;
    }
    included.push(rule);
    bytes += size.bytes;
    lines += size.lines;
  }
  return { included, demoted };
}

function ruleSize(rule: KnowledgeDoc): { bytes: number; lines: number } {
  const text = rule.body;
  return {
    // `TextEncoder` is the runtime's canonical UTF-8 byte count (no Buffer
    // dependency, so this stays portable to the Desktop renderer in M2).
    bytes: new TextEncoder().encode(text).length,
    lines: text.split(/\r?\n/).length,
  };
}

/** Locked first, then global before project, then a stable path order. */
function compareRules(a: KnowledgeDoc, b: KnowledgeDoc): number {
  return (
    Number(b.locked) - Number(a.locked) ||
    scopeRank(a) - scopeRank(b) ||
    a.relativePath.localeCompare(b.relativePath) ||
    a.id.localeCompare(b.id)
  );
}

function scopeRank(rule: KnowledgeDoc): number {
  return rule.scope === "global" ? 0 : 1;
}

/** Sorts by the Home-Repo-relative `relativePath`, or `path` for catalog sources. */
function sortByPath<
  T extends { readonly relativePath?: string; readonly path?: string },
>(items: readonly T[]): T[] {
  return [...items].sort((a, b) =>
    (a.relativePath ?? a.path ?? "").localeCompare(
      b.relativePath ?? b.path ?? "",
    ),
  );
}

function renderAgent(agent: BuildExternalContextV2Input["agent"]): string {
  const lines = [`# Agent role: ${agent.role.trim()}`];
  const instructions = agent.instructions.trim();
  if (instructions) lines.push("", instructions);
  return lines.join("\n");
}

function renderRules(rules: KnowledgeDoc[]): string {
  if (rules.length === 0) return "";
  const rendered = rules.map((rule) =>
    [`### Rule [${rule.id}] ${rule.title}`, "", rule.body.trim()].join("\n"),
  );
  return ["## Rules", "", rendered.join("\n\n")].join("\n");
}

function renderCatalog(entries: ContextCatalogEntry[]): string {
  if (entries.length === 0) return "";
  const lines = entries.map((entry) => {
    const marker = entry.kind === "rule" ? "[demoted-rule] " : "";
    const summary = entry.summary.trim();
    return `- [${entry.path}] ${marker}${entry.title} — ${summary}`;
  });
  return [
    "## Available context catalog (use read_context when relevant)",
    "",
    ...lines,
  ].join("\n");
}

function renderPreInlinedNotes(notes: KnowledgeDoc[]): string {
  if (notes.length === 0) return "";
  const rendered = sortByPath(notes).map((note) =>
    [`### Note [${note.relativePath}] ${note.title}`, "", note.body.trim()].join(
      "\n",
    ),
  );
  return ["## Pre-inlined notes", "", rendered.join("\n\n")].join("\n");
}

function renderMissionBrief(brief: MissionBriefV2): string {
  return [
    "## Mission Brief",
    "",
    `Goal: ${brief.goal.trim() || "(none)"}`,
    "",
    "Acceptance criteria:",
    ...renderList(brief.acceptanceCriteria),
    "",
    "Constraints:",
    ...renderList(brief.constraints),
    "",
    "Decisions:",
    ...renderList(brief.decisions),
    "",
    "Rejected:",
    ...renderList(brief.rejected),
    "",
    `Verification: ${brief.verification?.trim() || "none"}`,
    "",
    "Artifacts:",
    ...renderArtifacts(brief.artifacts),
    "",
    `Brief version: ${brief.version}`,
  ].join("\n");
}

function renderList(items: readonly string[]): string[] {
  const rendered = items
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return rendered.length > 0
    ? rendered.map((item) => `- ${item.replace(/\n/g, "\n  ")}`)
    : ["- none"];
}

function renderArtifacts(
  artifacts: MissionBriefV2["artifacts"],
): string[] {
  if (artifacts.length === 0) return ["- none"];
  return artifacts.map((artifact) => {
    const paths = artifact.paths.length > 0 ? artifact.paths.join(", ") : "none";
    const commit = artifact.commit === null ? "" : ` @${artifact.commit}`;
    return `- [${artifact.taskId}] ${artifact.role}: ${artifact.summary.trim()} (paths: ${paths})${commit}`;
  });
}

function renderRecentTurns(turns: ContextTurnV2[]): string {
  const recent = turns.slice(-MAX_FRESH_RECENT_TURNS);
  if (recent.length === 0) return "";
  return [
    "## Recent canonical turns",
    "",
    ...recent.map(
      (turn) => `### ${turn.role}\n\n${turn.content.trim() || "(empty)"}`,
    ),
  ].join("\n\n");
}

function renderNewConstraints(constraints: readonly string[] | undefined): string {
  const rendered = (constraints ?? [])
    .map((constraint) => constraint.trim())
    .filter((constraint) => constraint.length > 0);
  if (rendered.length === 0) return "";
  return [
    "## New constraints",
    "",
    ...rendered.map((constraint) => `- ${constraint.replace(/\n/g, "\n  ")}`),
  ].join("\n");
}

function renderSyncNotes(notes: readonly string[] | undefined): string {
  const rendered = (notes ?? [])
    .map((note) => note.trim())
    .filter((note) => note.length > 0);
  if (rendered.length === 0) return "";
  return [
    "## Sync notes",
    "",
    ...rendered.map((note) => `- ${note.replace(/\n/g, "\n  ")}`),
  ].join("\n");
}

function renderCurrentRequest(request: string): string {
  const trimmed = request.trim();
  if (!trimmed) return "";
  return ["## Current request", "", trimmed].join("\n");
}
