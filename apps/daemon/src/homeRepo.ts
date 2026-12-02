import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as YAML from "yaml";
import {
  canonicalPath,
  defaultExternalSkillsDirs,
  isPathInside,
  RuntimeStoreIsolationError,
} from "./paths.ts";
import type { z } from "zod";
import {
  agentFrontmatterSchema,
  habitFrontmatterSchema,
  parseFrontmatter,
  projectFrontmatterSchema,
  splitFrontmatter,
  slugifyDocumentId,
  squadFrontmatterSchema,
} from "@kuro/core";
import type {
  AgentDefinition,
  AgentFrontmatter,
  AgentInput,
  DiffLine,
  DuplicateAgentInput,
  EvolutionAction,
  EvolutionAuthorityImpact,
  EvolutionDelta,
  EvolutionOrigin,
  EvolutionSignal,
  EvolutionTargetDocument,
  EvolutionTargetKind,
  HabitDocument,
  HabitFrontmatter,
  HarnessId,
  HomeReposSnapshot,
  ProjectBinding,
  ProjectFrontmatter,
  ProjectNoteDocument,
  ProjectSnapshot,
  SkillDocument,
  SquadDefinition,
  SquadFrontmatter,
  SquadInput,
  UpdateAgentInput,
  UpdateProjectBindingInput,
  UpdateSquadInput,
} from "@kuro/core";
import {
  analyzeMarkdownDocument,
  evaluateAuthorityGate,
  EvolutionGuardrailError,
  matchingRuleLines,
  MAX_EVOLUTION_RULE_LENGTH,
  normalizeRuleLineForMatch,
  planEvolutionDelta,
  redactSensitiveText,
} from "@kuro/core";
import { parseDocument, parseMarkdownFrontmatter, serializeDocument } from "./documents.ts";
import { InvalidDocumentError } from "./documents.ts";
import {
  commitTrailerValue,
  gitAdd,
  gitClearAssumeUnchanged,
  gitCommit,
  gitEnclosingRepository,
  gitGitDirectory,
  gitHead,
  gitIndexEntries,
  gitIndexFlags,
  gitInit,
  gitPathInHistory,
  gitPathsAtCommit,
  gitPathsChanged,
  gitPathsNotInHead,
  gitRestoreIndexEntries,
  gitRevert,
  gitRm,
  gitSetAssumeUnchanged,
  gitShowFile,
  gitTopLevel,
  gitTrackedPaths,
  hasUnmergedEntries,
  type GitIndexEntry,
} from "./git.ts";
import {
  DEFAULT_AGENT_ID,
  KURO_HOME_MARKER_PATH,
  isKuroHomeMarker,
  starterFiles,
} from "./starter.ts";

export class HomeRepoNestedInRepositoryError extends Error {
  readonly homeRepoPath: string;
  readonly enclosingRepositoryPath: string;

  constructor(homeRepoPath: string, enclosingRepositoryPath: string) {
    super(
      `Home Repo path ${homeRepoPath} is nested inside Git repository ${enclosingRepositoryPath}; initialize it as a standalone repository instead`,
    );
    this.name = "HomeRepoNestedInRepositoryError";
    this.homeRepoPath = homeRepoPath;
    this.enclosingRepositoryPath = enclosingRepositoryPath;
  }
}

/**
 * The configured Home Repo path is the root of an existing repository that is
 * not Kuro's Home Repo: it carries no valid `kuro-home.yaml` marker (or, before
 * its first commit, unrelated business files). Seeding it would commit Kuro's
 * documentation into a business repository, so it is refused before a single
 * file is written. This is deliberately its own failure rather than a kind of
 * nested-repository error: nothing is nested, the target itself is foreign.
 */
export class HomeRepoForeignRepositoryError extends Error {
  readonly homeRepoPath: string;

  constructor(homeRepoPath: string) {
    super(
      `Home Repo path ${homeRepoPath} is the root of an existing Git repository that is not a Kuro Home Repo (no valid ${KURO_HOME_MARKER_PATH} marker); point KURO_HOME_REPO at a new or Kuro-only directory instead`,
    );
    this.name = "HomeRepoForeignRepositoryError";
    this.homeRepoPath = homeRepoPath;
  }
}

/** Suffix of the temporary file an atomic Home Repo write renames into place. */
const TEMP_FILE_SUFFIX = ".kuro-tmp";

/**
 * Exactly the name `writeHomeRepoFile()` generates
 * (`<base>.<pid>.<uuid>.kuro-tmp`). Only such names may ever be swept: a file
 * the user named themselves is never Kuro's to delete.
 */
const TEMP_FILE_NAME =
  /^(.+)\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.kuro-tmp$/;

/** Cross-process mutation lock database, kept inside the real Git directory. */
const PROCESS_LOCK_DB = "kuro-home.lock.sqlite";
const PROCESS_LOCK_TIMEOUT_MS = 15_000;
const PROCESS_LOCK_INITIAL_BACKOFF_MS = 10;
const PROCESS_LOCK_MAX_BACKOFF_MS = 30;

/**
 * Per-Git-directory in-process queue. Two `HomeRepo` instances in ONE process
 * each own a private write queue, so without this module-level key they could
 * both reach the kernel lock at once and rely on SQLite timing to take turns.
 * Chaining on the canonical Git directory makes same-process callers serialize
 * deterministically before the (async-retrying) kernel lock is even attempted.
 */
const IN_PROCESS_LOCKS = new Map<string, Promise<unknown>>();

/** One path's complete pre-mutation state: its working-tree bytes (or absence),
 * its permission bits, its index-only flags, AND every exact Git index entry.
 * All of it must be restored on rollback.
 */
interface PathSnapshot {
  relativePath: string;
  content: string | null;
  /** POSIX permission bits of the file before the mutation, or `null`. */
  mode: number | null;
  /** Whether the index entry carried `assume-unchanged` before the mutation. */
  assumeUnchanged: boolean;
  index: GitIndexEntry[];
}

/** One document mutation: write new bytes, or delete a tracked document. */
type DocumentChange =
  | { kind: "write"; relativePath: string; content: string }
  | { kind: "delete"; relativePath: string };

/**
 * Deterministic document revision: sha256 of the exact file bytes. Any edit
 * changes it, so `expectedRevision` detects a stale read without keeping a
 * second piece of metadata in sync.
 */
function contentRevision(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

/**
 * Parses a frontmatter block with the `yaml` AST parser, refusing errors. The
 * block boundaries themselves come from `@kuro/core` (the same helper the
 * reader and the Desktop Preview use); this parse exists only to locate the
 * exact character ranges a surgical edit splices.
 */
function parseFrontmatterDocument(
  filePath: string,
  frontmatterText: string,
): YAML.Document.Parsed {
  let document: YAML.Document.Parsed;
  try {
    document = YAML.parseDocument(frontmatterText);
  } catch (error) {
    throw new InvalidDocumentError(filePath, [
      `<frontmatter>: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  if (document.errors.length > 0) {
    throw new InvalidDocumentError(
      filePath,
      document.errors.map((error) => `<frontmatter>: ${error.message}`),
    );
  }
  if (document.contents !== null && !YAML.isMap(document.contents)) {
    throw new InvalidDocumentError(filePath, [
      "<frontmatter>: YAML frontmatter must be a mapping",
    ]);
  }
  return document;
}

/**
 * Renders one YAML scalar for a value splice. Plain style is kept whenever the
 * value is safe (so `leader: researcher` stays readable); a value containing a
 * line break falls back to a double-quoted scalar, which is valid YAML and can
 * never turn into a multi-line block that breaks the target line's layout.
 */
function formatFrontmatterValue(value: string | boolean): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value.includes("\n") || value.includes("\r")) {
    return JSON.stringify(value);
  }
  const rendered = YAML.stringify(
    { value },
    { lineWidth: 0, flowCollectionPadding: false },
  ).trimEnd();
  const prefix = "value: ";
  if (rendered.startsWith(prefix) && !rendered.includes("\n")) {
    return rendered.slice(prefix.length);
  }
  return JSON.stringify(value);
}

/** A pending byte-range replacement in the frontmatter text. */
interface FrontmatterSplice {
  start: number;
  end: number;
  replacement: string;
}

/**
 * Applies surgical key updates to a document's YAML frontmatter (ADR-0010),
 * keeping comments, key order, key quoting, unknown keys, flow-map spacing, and
 * every byte of the Markdown body intact.
 *
 * The shared `@kuro/core` parser decides where the frontmatter is (so the
 * reader, writer, and Desktop Preview can never disagree); the `yaml` AST is
 * used only to locate each key's exact character range, and the bytes are
 * edited by splicing that range instead of re-serializing the document. An
 * unrelated entry such as `meta: { a: 1 }` therefore stays byte-for-byte
 * `meta: { a: 1 }` instead of `{a: 1}`. A document without frontmatter gets a
 * clean block prepended after any BOM.
 *
 * Throws `InvalidDocumentError` before the caller writes anything when the
 * existing frontmatter is not valid YAML: a lock toggle must never "repair" a
 * document by discarding the user's broken YAML.
 */
function withFrontmatterValues(
  filePath: string,
  raw: string,
  updates: Readonly<Record<string, string | boolean | null>>,
): string {
  const parsed = parseFrontmatter(raw);
  if (parsed.status === "invalid") {
    throw new InvalidDocumentError(
      filePath,
      parsed.issues.map((issue) => `<frontmatter>: ${issue}`),
    );
  }
  // No frontmatter — including a plain Markdown document whose `---` rules
  // enclose prose, which is not metadata — gets one clean block prepended.
  const split = parsed.status === "frontmatter" ? parsed.block : null;
  if (split === null) {
    const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
    const body = bom === "" ? raw : raw.slice(bom.length);
    const lines = Object.entries(updates)
      .filter(([, value]) => value !== null)
      .map(([key, value]) => `${key}: ${formatFrontmatterValue(value!)}`);
    return `${bom}---\n${lines.join("\n")}\n---\n\n${body}`;
  }
  const document = parseFrontmatterDocument(filePath, split.frontmatterText);
  const contents = YAML.isMap(document.contents)
    ? (document.contents as YAML.YAMLMap<unknown, unknown>)
    : null;

  // A flow mapping (`{ a: 1, locked: false }`) cannot be edited line-by-line
  // without destroying its layout; it falls back to the AST serializer. Block
  // mappings — every real Home Repo document — use exact byte splices below.
  if (contents?.flow) {
    for (const [key, value] of Object.entries(updates)) {
      if (value === null) document.delete(key);
      else document.set(key, document.createNode(value));
    }
    const serialized = document
      .toString({ lineWidth: 0, flowCollectionPadding: false })
      .replace(/\n/g, split.lineEnding);
    return `${split.bom}${split.opening}${split.lineEnding}${serialized}${split.closing}${split.lineEnding}${split.body}`;
  }

  const splices: FrontmatterSplice[] = [];
  const appended: string[] = [];
  for (const [key, value] of Object.entries(updates)) {
    // Locate the Pair through the key's scalar value, so an unquoted `locked`,
    // a `"locked"`, and a `'locked'` are all found without touching the key.
    let existing: { key: YAML.Scalar; value: YAML.Node | null } | null = null;
    for (const item of contents?.items ?? []) {
      if (YAML.isScalar(item.key) && item.key.value === key) {
        existing = {
          key: item.key,
          value: YAML.isNode(item.value) ? item.value : null,
        };
        break;
      }
    }
    if (value === null) {
      if (existing === null) continue;
      const start = existing.key.range?.[0];
      if (start === undefined) continue;
      // Remove the whole line so no blank indentation or orphaned comment
      // remains. `range[2]` already includes the pair's trailing newline, so
      // scanning from it would delete the NEXT key (`registeredAt`) too; the
      // value's own end (`range[1]`) is the last character of THIS line.
      const lineStart = split.frontmatterText.lastIndexOf("\n", start - 1) + 1;
      const valueEnd =
        existing.value?.range?.[1] ?? existing.key.range?.[1] ?? start;
      const lineBreak = split.frontmatterText.indexOf("\n", valueEnd);
      splices.push({
        start: lineStart,
        end: lineBreak === -1 ? split.frontmatterText.length : lineBreak + 1,
        replacement: "",
      });
      continue;
    }
    const formatted = formatFrontmatterValue(value);
    if (existing?.value?.range) {
      // Replace only the value's own characters, keeping the key, its quoting,
      // the separating spaces, and any trailing comment exactly as written.
      splices.push({
        start: existing.value.range[0],
        end: existing.value.range[1],
        replacement: formatted,
      });
      continue;
    }
    appended.push(`${key}: ${formatted}`);
  }

  let frontmatterText = split.frontmatterText;
  for (const splice of [...splices].sort((a, b) => b.start - a.start)) {
    frontmatterText =
      frontmatterText.slice(0, splice.start) +
      splice.replacement +
      frontmatterText.slice(splice.end);
  }
  if (appended.length > 0) {
    if (frontmatterText.length > 0 && !frontmatterText.endsWith("\n")) {
      frontmatterText += split.lineEnding;
    }
    frontmatterText +=
      appended.join(split.lineEnding) + split.lineEnding;
  }
  return `${split.bom}${split.opening}${split.lineEnding}${frontmatterText}${split.closing}${split.lineEnding}${split.body}`;
}

/** Updates only the `locked` scalar through the surgical frontmatter edit. */
function withLockFlag(filePath: string, raw: string, locked: boolean): string {
  return withFrontmatterValues(filePath, raw, { locked });
}

/**
 * Validates an assembled document *before* it reaches disk or Git. A surgical
 * frontmatter edit is only safe when the reassembled bytes still parse and
 * still satisfy their Zod contract, so a toggle can never commit a document
 * that breaks the next Home Repo read.
 */
function assertAssembledDocument<T>(
  filePath: string,
  raw: string,
  schema?: z.ZodType<T>,
): void {
  try {
    if (schema) parseDocument(filePath, raw, schema);
    else parseMarkdownFrontmatter(filePath, raw);
  } catch (error) {
    if (error instanceof InvalidDocumentError) throw error;
    throw new InvalidDocumentError(filePath, [
      error instanceof Error ? error.message : String(error),
    ]);
  }
}

/**
 * Replaces a document's Markdown body, keeping its frontmatter block AND the
 * blank line(s) after the closing fence byte-for-byte (BOM, fences, YAML text,
 * line endings). An Evolution may refine knowledge, never the document's
 * metadata or its layout.
 *
 * `body` comes from the document reader, which trims the gap after the fence,
 * so the exact raw gap is measured here from the shared fence splitter instead
 * of being assumed.
 */
function replaceDocumentBody(raw: string, body: string): string {
  const split = splitFrontmatter(raw);
  if (split === null) return body;
  const bodyStart = raw.length - split.body.length;
  const gap = split.body.slice(
    0,
    split.body.length - split.body.trimStart().length,
  );
  return raw.slice(0, bodyStart) + gap + body;
}

/**
 * The commit message of one Evolution: the human-readable subject, plus Git
 * trailers that link the commit to the Mission, the Friction, and the Context
 * Snapshots it is attributed to (ADR-0005, ADR-0008).
 */
function evolutionCommitMessage(
  input: ApplyEvolutionInput,
  target: EvolutionTargetDocument,
): string {
  const subject = commitTrailerValue(input.title);
  const lines = [
    `evolution(${target.kind}): ${subject}`,
    "",
    `Autonomous Evolution ${commitTrailerValue(input.evolutionId)} refining ${target.relativePath}.`,
    "",
    `Kuro-Evolution-Id: ${commitTrailerValue(input.evolutionId)}`,
    `Kuro-Evolution-Mission: ${commitTrailerValue(input.missionId)}`,
    `Kuro-Evolution-Project: ${commitTrailerValue(input.projectId)}`,
    // The title is a trailer (not only the subject) because hydration must be
    // able to rebuild the Timeline row from the commit alone.
    `Kuro-Evolution-Title: ${subject}`,
    `Kuro-Evolution-Target: ${commitTrailerValue(`${target.kind}:${target.id}`)}`,
    `Kuro-Evolution-Signal: ${commitTrailerValue(input.signal)}`,
    `Kuro-Evolution-Origin: ${commitTrailerValue(input.origin ?? "reflection")}`,
    `Kuro-Evolution-Action: ${commitTrailerValue(input.action ?? "update")}`,
    `Kuro-Evolution-Applied-At: ${commitTrailerValue(input.appliedAt)}`,
  ];
  if (input.archived === true) {
    lines.push("Kuro-Evolution-Archived: true");
  }
  if (input.ruleText !== null && input.ruleText !== undefined) {
    lines.push(`Kuro-Evolution-Rule: ${commitTrailerValue(input.ruleText)}`);
  }
  if (input.frictionIds.length > 0) {
    lines.push(
      `Kuro-Evolution-Friction: ${commitTrailerValue(input.frictionIds.join(","))}`,
    );
  }
  if (input.contextSnapshotIds.length > 0) {
    lines.push(
      `Kuro-Evolution-Snapshots: ${commitTrailerValue(input.contextSnapshotIds.join(","))}`,
    );
  }
  return lines.join("\n");
}

/** The commit message of one onboarding-seeded Habit. */
function seedHabitCommitMessage(
  input: SeedHabitInput,
  relativePath: string,
): string {
  const safeTitle = redactSensitiveText(input.title).text;
  const safeRule = redactSensitiveText(input.rule).text;
  const safeSource = redactSensitiveText(input.source).text;
  const safeProject = redactSensitiveText(input.projectId).text;
  const safeTranscript = redactSensitiveText(input.transcriptId).text;
  const safeCandidate = redactSensitiveText(input.candidateId).text;
  const subject = commitTrailerValue(`Habit: ${safeTitle}`).slice(0, 160);
  return [
    `evolution(habit): ${subject}`,
    "",
    `Onboarding seed from local ${commitTrailerValue(safeSource)} history (${relativePath}).`,
    `Candidate ${commitTrailerValue(safeCandidate)} from transcript ${commitTrailerValue(safeTranscript)}.`,
    "",
    `Kuro-Evolution-Id: ${commitTrailerValue(input.evolutionId)}`,
    `Kuro-Evolution-Mission: onboarding`,
    // Onboarding is global knowledge, not a Kuro Project binding. The local
    // history project is attribution, not the record's `projectId`.
    `Kuro-Evolution-Project: global`,
    `Kuro-Evolution-Title: ${subject}`,
    `Kuro-Evolution-Target: ${commitTrailerValue(`habit:${slugifyDocumentId(input.habitId)}`)}`,
    `Kuro-Evolution-Signal: onboarding-import`,
    `Kuro-Evolution-Origin: onboarding`,
    `Kuro-Evolution-Action: seed`,
    `Kuro-Evolution-Applied-At: ${commitTrailerValue(input.appliedAt)}`,
    `Kuro-Evolution-Rule: ${commitTrailerValue(safeRule)}`,
    `Kuro-Evolution-History-Source: ${commitTrailerValue(safeSource)}`,
    `Kuro-Evolution-History-Project: ${commitTrailerValue(safeProject)}`,
    `Kuro-Evolution-History-Transcript: ${commitTrailerValue(safeTranscript)}`,
    `Kuro-Evolution-Redactions: ${commitTrailerValue(input.redactions.join(",") || "none")}`,
  ].join("\n");
}

/** The commit message of one whole-document Dream archive. */
function archiveHabitCommitMessage(
  input: ArchiveHabitInput,
  target: EvolutionTargetDocument,
): string {
  const subject = commitTrailerValue(input.title);
  return [
    `evolution(habit): ${subject}`,
    "",
    `Dream ${input.action} archived ${target.relativePath} (${target.title}).`,
    "",
    `Kuro-Evolution-Id: ${commitTrailerValue(input.evolutionId)}`,
    `Kuro-Evolution-Mission: dream`,
    `Kuro-Evolution-Project: global`,
    `Kuro-Evolution-Title: ${subject}`,
    `Kuro-Evolution-Target: ${commitTrailerValue(`habit:${target.id}`)}`,
    `Kuro-Evolution-Signal: idle-dream`,
    `Kuro-Evolution-Origin: dream`,
    `Kuro-Evolution-Action: ${commitTrailerValue(input.action)}`,
    `Kuro-Evolution-Applied-At: ${commitTrailerValue(input.appliedAt)}`,
    `Kuro-Evolution-Rule: ${commitTrailerValue(input.ruleText)}`,
    `Kuro-Evolution-Archived: true`,
    ...(input.frictionIds.length > 0
      ? [
          `Kuro-Evolution-Friction: ${commitTrailerValue(input.frictionIds.join(","))}`,
        ]
      : []),
    ...(input.contextSnapshotIds.length > 0
      ? [
          `Kuro-Evolution-Snapshots: ${commitTrailerValue(input.contextSnapshotIds.join(","))}`,
        ]
      : []),
  ].join("\n");
}

export class ProjectPathNotRepositoryError extends Error {
  readonly projectPath: string;

  constructor(projectPath: string) {
    super(`Project path is not inside a Git repository: ${projectPath}`);
    this.name = "ProjectPathNotRepositoryError";
    this.projectPath = projectPath;
  }
}

/**
 * A Home Repo write would follow a pre-existing symlink out of the Home Repo
 * (for example a symlinked `projects/` directory pointing into a business
 * repository). The write is refused before anything is created or modified.
 */
export class HomeRepoSymlinkEscapeError extends Error {
  readonly homeRepoPath: string;
  readonly targetPath: string;
  readonly linkPath: string;

  constructor(homeRepoPath: string, targetPath: string, linkPath: string) {
    super(
      `Refusing to write ${targetPath} inside the Home Repo ${homeRepoPath}: ${linkPath} is a symbolic link or resolves outside the Home Repo`,
    );
    this.name = "HomeRepoSymlinkEscapeError";
    this.homeRepoPath = homeRepoPath;
    this.targetPath = targetPath;
    this.linkPath = linkPath;
  }
}

/** A Project may not be the Home Repo itself or overlap its checkout. */
export class ProjectPathConflictError extends Error {
  readonly projectPath: string;
  readonly homeRepoPath: string;

  constructor(projectPath: string, homeRepoPath: string) {
    super(
      `Project path ${projectPath} overlaps the Home Repo ${homeRepoPath}; register a standalone business repository instead`,
    );
    this.name = "ProjectPathConflictError";
    this.projectPath = projectPath;
    this.homeRepoPath = homeRepoPath;
  }
}

export class UnknownAgentError extends Error {
  readonly agentId: string;

  constructor(agentId: string) {
    super(`Unknown Agent in Home Repo: ${agentId}`);
    this.name = "UnknownAgentError";
    this.agentId = agentId;
  }
}

export class UnknownSquadError extends Error {
  readonly squadId: string;

  constructor(squadId: string) {
    super(`Unknown Squad in Home Repo: ${squadId}`);
    this.name = "UnknownSquadError";
    this.squadId = squadId;
  }
}

/** A document addressed by an HTTP path does not exist. */
export class AgentNotFoundError extends Error {
  readonly agentId: string;

  constructor(agentId: string) {
    super(`Agent not found in Home Repo: ${agentId}`);
    this.name = "AgentNotFoundError";
    this.agentId = agentId;
  }
}

export class SquadNotFoundError extends Error {
  readonly squadId: string;

  constructor(squadId: string) {
    super(`Squad not found in Home Repo: ${squadId}`);
    this.name = "SquadNotFoundError";
    this.squadId = squadId;
  }
}

export class HabitNotFoundError extends Error {
  readonly habitId: string;

  constructor(habitId: string) {
    super(`Habit not found in Home Repo: ${habitId}`);
    this.name = "HabitNotFoundError";
    this.habitId = habitId;
  }
}

/** A create request would overwrite an existing document. */
export class HabitExistsError extends Error {
  readonly habitId: string;

  constructor(habitId: string) {
    super(`Habit already exists: ${habitId}`);
    this.name = "HabitExistsError";
    this.habitId = habitId;
  }
}

export class AgentExistsError extends Error {
  readonly agentId: string;

  constructor(agentId: string) {
    super(`Agent already exists in Home Repo: ${agentId}`);
    this.name = "AgentExistsError";
    this.agentId = agentId;
  }
}

export class SquadExistsError extends Error {
  readonly squadId: string;

  constructor(squadId: string) {
    super(`Squad already exists in Home Repo: ${squadId}`);
    this.name = "SquadExistsError";
    this.squadId = squadId;
  }
}

/** Deleting an Agent would leave a Squad or Project binding dangling. */
export class AgentInUseError extends Error {
  readonly agentId: string;
  readonly referencedBy: string;

  constructor(agentId: string, referencedBy: string) {
    super(
      `Agent ${agentId} is referenced by ${referencedBy}; rebind that Project (PATCH /api/projects/:projectId) or remove the Squad reference before deleting it`,
    );
    this.name = "AgentInUseError";
    this.agentId = agentId;
    this.referencedBy = referencedBy;
  }
}

/** Deleting or reshaping a Squad would break a Project binding. */
export class SquadInUseError extends Error {
  readonly squadId: string;
  readonly reason: string;

  constructor(squadId: string, reason: string) {
    super(`Squad ${squadId} ${reason}`);
    this.name = "SquadInUseError";
    this.squadId = squadId;
    this.reason = reason;
  }
}

/**
 * A caller named `expectedRevision` that no longer matches the document on
 * disk: someone else edited the file since it was read. Nothing is written.
 */
export class DocumentConflictError extends Error {
  readonly documentId: string;
  readonly expectedRevision: string;
  readonly actualRevision: string;

  constructor(
    documentId: string,
    expectedRevision: string,
    actualRevision: string,
  ) {
    super(
      `Document ${documentId} changed since it was read (expected revision ${expectedRevision}, found ${actualRevision}); reload and try again`,
    );
    this.name = "DocumentConflictError";
    this.documentId = documentId;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

/**
 * The target document is untracked or has uncommitted edits on disk. Committing
 * a lock toggle or deleting it would lose or sweep those manual edits into
 * Kuro's commit, so the mutation is refused and the file is left untouched.
 */
export class DocumentDirtyError extends Error {
  readonly relativePath: string;

  constructor(relativePath: string) {
    super(
      `Document ${relativePath} has uncommitted changes on disk (or is not committed yet); commit or revert them before mutating it`,
    );
    this.name = "DocumentDirtyError";
    this.relativePath = relativePath;
  }
}

/**
 * One atomic Evolution commit could not be made: the target document is not a
 * Habit/Agent. Nothing was written.
 */
export class EvolutionTargetNotFoundError extends Error {
  readonly targetKind: EvolutionTargetKind;
  readonly targetId: string;

  constructor(targetKind: EvolutionTargetKind, targetId: string) {
    super(`Evolution target ${targetKind} not found in Home Repo: ${targetId}`);
    this.name = "EvolutionTargetNotFoundError";
    this.targetKind = targetKind;
    this.targetId = targetId;
  }
}

/**
 * `git revert` of an Evolution commit could not be applied cleanly, so the Home
 * Repo was left exactly as it was (the partial revert is aborted) and nothing
 * in the Evolution Timeline claims a rollback that never happened.
 */
export class EvolutionRevertConflictError extends Error {
  readonly commitHash: string;
  readonly detail: string;

  constructor(commitHash: string, detail: string) {
    super(
      `Could not revert Evolution commit ${commitHash} cleanly: ${detail}`,
    );
    this.name = "EvolutionRevertConflictError";
    this.commitHash = commitHash;
    this.detail = detail;
  }
}

export class ProjectNoteNotFoundError extends Error {
  readonly projectId: string;
  readonly noteId: string;

  constructor(projectId: string, noteId: string) {
    super(`Project note not found: ${projectId}/${noteId}`);
    this.name = "ProjectNoteNotFoundError";
    this.projectId = projectId;
    this.noteId = noteId;
  }
}

/**
 * An external read-only Skill root overlaps a writable Daemon path. A root that
 * is (or contains) the Home Repo, or contains the runtime store or the managed
 * worktree root, could be scanned for files Kuro then writes or deletes inside.
 */
export class ExternalSkillsPathConflictError extends Error {
  readonly externalSkillsDir: string;
  readonly conflictingPath: string;
  readonly detail: string;

  constructor(
    externalSkillsDir: string,
    conflictingPath: string,
    detail: string,
  ) {
    super(
      `External Skills root ${externalSkillsDir} ${detail} ${conflictingPath}; external Skill roots must be disjoint from every writable Daemon path`,
    );
    this.name = "ExternalSkillsPathConflictError";
    this.externalSkillsDir = externalSkillsDir;
    this.conflictingPath = conflictingPath;
    this.detail = detail;
  }
}

export class ProjectNotFoundError extends Error {
  readonly projectId: string;

  constructor(projectId: string) {
    super(`Project not found: ${projectId}`);
    this.name = "ProjectNotFoundError";
    this.projectId = projectId;
  }
}

/**
 * A Project binding points at a Squad that is not a zero-member Solo Squad, so
 * no Mission could ever execute through it. The binding is never silently
 * rewritten, because the Squad document may hold the user's own edits.
 */
export class ProjectSquadInvalidError extends Error {
  readonly projectId: string;
  readonly squadId: string;
  readonly memberCount: number;

  constructor(projectId: string, squadId: string, memberCount: number) {
    super(
      `Project ${projectId} is bound to Squad ${squadId} with ${memberCount} member(s), but a Solo binding requires a zero-member Squad`,
    );
    this.name = "ProjectSquadInvalidError";
    this.projectId = projectId;
    this.squadId = squadId;
    this.memberCount = memberCount;
  }
}

/** One atomic autonomous Evolution commit to apply to the Home Repo. */
export interface ApplyEvolutionInput {
  evolutionId: string;
  missionId: string;
  /**
   * The Project the Mission belongs to. It is written as a commit trailer so a
   * later boot against a fresh runtime store can hydrate the Evolution row from
   * the Home Repo alone (ADR-0003, ADR-0009).
   */
  projectId: string;
  targetKind: EvolutionTargetKind;
  targetId: string;
  delta: EvolutionDelta;
  /** Human-readable summary committed as the Git subject. */
  title: string;
  /**
   * The exact ISO instant the Evolution is recorded at. It is written as a
   * trailer too, because Git's author date only has second precision and
   * hydration must restore the real applied time.
   */
  appliedAt: string;
  /** The observed outcome signal the reflection attributed this delta to. */
  signal: EvolutionSignal;
  /** Which cadence produced this commit (default: post-Mission reflection). */
  origin?: EvolutionOrigin;
  /** Which atomic action this commit performed (default: `update`). */
  action?: EvolutionAction;
  /** True when the commit archived a whole Habit document. */
  archived?: boolean;
  /**
   * The exact rule line a Dream/onboarding commit targets. Written as a trailer
   * so a boot can rebuild the Timeline row from the commit alone.
   */
  ruleText?: string | null;
  /**
   * The model's declared authority impact (the reflection contract). The write
   * boundary enforces it exactly like `EvolutionService` does, so no caller can
   * bypass the check by going straight to the Home Repo.
   */
  authorityImpact?: EvolutionAuthorityImpact;
  frictionIds: readonly string[];
  contextSnapshotIds: readonly string[];
  /**
   * Dream only: the partner rule that must still exist inside the write lock
   * before the losing rule is removed.
   */
  keptRule?: {
    targetKind: "habit";
    targetId: string;
    text: string;
  } | null;
  /** Idle Dream admission check, run INSIDE the Home Repo write lock. */
  preCommitGuard?: () => void | Promise<void>;
}

export interface ApplyEvolutionResult {
  baseCommit: string;
  commitHash: string;
  relativePath: string;
  targetTitle: string;
  /** The refined Markdown body, without frontmatter. */
  body: string;
  diffLines: DiffLine[];
  tokenDelta: number;
}

/** One `git revert` of an Evolution commit. */
export interface RevertEvolutionInput {
  commitHash: string;
  relativePath: string;
  message: string;
  /** True only for the automatic regression guardrail, never a human Undo. */
  auto?: boolean;
}

export interface RevertEvolutionResult {
  baseCommit: string;
  /** The revert commit Git created. */
  commitHash: string;
}

/** One whole-document consolidation archive (single-rule Habit). */
export interface ArchiveHabitInput {
  evolutionId: string;
  habitId: string;
  action: "merge" | "resolve-conflict" | "archive";
  title: string;
  appliedAt: string;
  ruleText: string;
  keptRule?: {
    targetKind: "habit";
    targetId: string;
    text: string;
  } | null;
  frictionIds: readonly string[];
  contextSnapshotIds: readonly string[];
  /** Idle Dream admission check, run INSIDE the Home Repo write lock. */
  preCommitGuard?: () => void | Promise<void>;
}

export interface ArchiveHabitResult {
  baseCommit: string;
  commitHash: string;
  relativePath: string;
  habit: HabitDocument;
  /** The actual frontmatter diff (some documents already declare `archived`). */
  diffLines: DiffLine[];
}

/** One onboarding-seeded Habit: a NEW document created from a redacted finding. */
export interface SeedHabitInput {
  /** The Evolution id recorded for this seed commit. */
  evolutionId: string;
  habitId: string;
  title: string;
  /** The single redacted rule line that becomes the Habit body. */
  rule: string;
  scope?: "global" | "project";
  priority?: "normal" | "high";
  locked?: boolean;
  tags?: readonly string[];
  /** Attribution trailers: a local history source, never an absolute path. */
  source: string;
  projectId: string;
  transcriptId: string;
  candidateId: string;
  redactions: readonly string[];
  appliedAt: string;
}

export interface SeedHabitResult {
  baseCommit: string;
  commitHash: string;
  relativePath: string;
  habit: HabitDocument;
}

export interface RegisterProjectOptions {
  name: string;
  path: string;
  agentId?: string;
  /** Bind a reusable Squad; a non-empty Squad runs in Squad mode. */
  squadId?: string;
  /** Optional per-Project worktree setup hook persisted in `project.md`. */
  setupHook?: string;
}

export interface RegisterProjectResult {
  project: ProjectBinding;
  created: boolean;
}

export interface HomeRepoOptions {
  path: string;
  /** Runtime store path checked when registering a Project (ADR-0009). */
  stateDbPath?: string;
  /**
   * Read-only roots discovered as external Skills (default `~/.agents/skills`).
   * Kuro never writes inside them (ADR-0003).
   */
  externalSkillsDirs?: readonly string[];
  /** Daemon-managed worktree root, checked against external Skill roots. */
  worktreesRoot?: string;
  now?: () => Date;
  idFactory?: () => string;
  /** Test seam: bound on cross-process lock acquisition (default 15s). */
  lockTimeoutMs?: number;
}

export interface HomeRepoInitOptions {
  /** Locally usable Harnesses used to pick starter Agent bindings. */
  availableHarnesses?: readonly HarnessId[];
}

export interface ExternalSkillRootCheck {
  externalSkillsDirs: readonly string[];
  homeRepoPath: string;
  stateDbPath?: string | null;
  worktreesRoot?: string | null;
}

/**
 * A read-only Skill root must be disjoint from every path Kuro writes, in BOTH
 * directions: a root that contains the runtime store or the managed worktree
 * root would let discovery read files a later mutation writes or sweeps, and a
 * root *inside* the worktree root would be deleted by boot-time housekeeping.
 *
 * Exported so the Daemon can run it BEFORE it opens SQLite: a misconfigured
 * root must never create (or lock) a database it then refuses to use.
 */
export function assertExternalSkillRootsSafe(
  check: ExternalSkillRootCheck,
): void {
  for (const directory of check.externalSkillsDirs) {
    const canonicalDir = canonicalPath(directory);
    const canonicalHome = canonicalPath(check.homeRepoPath);
    if (
      canonicalDir === canonicalHome ||
      isPathInside(canonicalDir, canonicalHome) ||
      isPathInside(canonicalHome, canonicalDir)
    ) {
      throw new ExternalSkillsPathConflictError(
        directory,
        check.homeRepoPath,
        "equals, encloses, or is enclosed by the Home Repo",
      );
    }
    for (const [writablePath, description] of [
      [check.stateDbPath ?? null, "overlaps the runtime store"],
      [check.worktreesRoot ?? null, "overlaps the managed worktree root"],
    ] as const) {
      if (writablePath === null) continue;
      if (pathsOverlap(canonicalDir, writablePath)) {
        throw new ExternalSkillsPathConflictError(
          directory,
          writablePath,
          description,
        );
      }
    }
  }
}

/**
 * The cross-process Home Repo mutation lock (ADR-0009, ADR-0010).
 *
 * Lives inside the real Git directory, so it is never part of the working tree,
 * never staged, and never committed. The lock is a SQLite database whose only
 * job is to hold one `BEGIN IMMEDIATE` transaction:
 *
 * - `BEGIN IMMEDIATE` takes an OS-kernel file lock (`fcntl` on POSIX,
 *   `LockFileEx` on Windows), so a crashed or `SIGKILL`ed process releases it
 *   instantly at the kernel level. There is no PID to observe, no stale lock to
 *   reap, no PID-reuse race, and no unlink a live writer's lock could race.
 * - Acquisition retries with a short async backoff, so a contender waits without
 *   blocking the Node event loop and a live holder that never releases surfaces
 *   as a bounded timeout instead of an infinite wait.
 * - The lock file is **never unlinked**. Removing it after closing would split
 *   the inode: a contender holding the old inode could still "own" a file that a
 *   third process has already recreated at the same path.
 */
export class HomeRepoProcessLock {
  private readonly gitDirectory: string;
  private readonly timeoutMs: number;

  constructor(gitDirectory: string, timeoutMs = PROCESS_LOCK_TIMEOUT_MS) {
    this.gitDirectory = gitDirectory;
    this.timeoutMs = timeoutMs;
  }

  /** The SQLite lock database this instance contends for. */
  get lockPath(): string {
    return path.join(this.gitDirectory, PROCESS_LOCK_DB);
  }

  /**
   * Acquires the lock, returning an idempotent-safe release function. The
   * acquisition is bounded; a live holder that never releases surfaces as a
   * timeout instead of an infinite wait.
   */
  async acquire(): Promise<() => Promise<void>> {
    const lockPath = this.lockPath;
    const deadline = Date.now() + this.timeoutMs;
    let delay = PROCESS_LOCK_INITIAL_BACKOFF_MS;
    for (;;) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(lockPath);
        // DELETE journal: this database only ever holds one write transaction,
        // so a WAL checkpoint could never be the reason a lock is released.
        db.exec("PRAGMA journal_mode = DELETE;");
        db.exec("PRAGMA busy_timeout = 0;");
        db.exec("BEGIN IMMEDIATE;");
        const held = db;
        let released = false;
        return async () => {
          if (released) return;
          released = true;
          try {
            held.exec("COMMIT;");
          } catch {
            // SQLite already rolled the transaction back; the close below is
            // what actually releases the kernel lock.
          }
          try {
            held.close();
          } catch {
            // Closing an already-closed handle is not a lock failure.
          }
        };
      } catch (error) {
        try {
          db?.close();
        } catch {
          // A handle that failed to open has nothing to close.
        }
        if (!isSqliteBusy(error)) throw error;
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for the Home Repo mutation lock ${lockPath}`,
          );
        }
        await sleep(delay);
        delay = Math.min(delay * 2, PROCESS_LOCK_MAX_BACKOFF_MS);
      }
    }
  }
}

/** SQLite reports lock contention on the primary or a busy/locked result code. */
function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { errcode, message } = error as {
    errcode?: unknown;
    message?: unknown;
  };
  if (errcode === 5 || errcode === 6) return true;
  return typeof message === "string" && message.includes("database is locked");
}

/**
 * Serializes one operation by key inside this process. The promise chain is
 * always settled, so one failed operation can never wedge the queue for the
 * next caller.
 */
function withInProcessLock<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = IN_PROCESS_LOCKS.get(key) ?? Promise.resolve();
  const result = previous.then(operation, operation);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  IN_PROCESS_LOCKS.set(key, settled);
  void settled.then(() => {
    if (IN_PROCESS_LOCKS.get(key) === settled) IN_PROCESS_LOCKS.delete(key);
  });
  return result;
}
/**
 * The Git-backed knowledge brain (ADR-0003, ADR-0009). This class only ever
 * writes inside the Home Repo; target business repositories are read-only.
 */
export class HomeRepo {
  readonly path: string;
  readonly externalSkillsDirs: string[];
  private readonly stateDbPath: string | null;
  private readonly worktreesRoot: string | null;
  private readonly now: () => Date;
  private readonly idFactory: () => string;
  private readonly lockTimeoutMs: number;
  /**
   * Serializes every Home Repo mutation. Writes, `git add`, and `git commit`
   * are one critical section, so concurrent HTTP mutations can never interleave
   * a document write with another request's commit.
   */
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: HomeRepoOptions) {
    this.path = path.resolve(options.path);
    this.externalSkillsDirs = [
      ...(options.externalSkillsDirs ?? defaultExternalSkillsDirs()),
    ].map((directory) => path.resolve(directory));
    this.stateDbPath = options.stateDbPath
      ? path.resolve(options.stateDbPath)
      : null;
    this.worktreesRoot = options.worktreesRoot
      ? path.resolve(options.worktreesRoot)
      : null;
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.lockTimeoutMs = options.lockTimeoutMs ?? PROCESS_LOCK_TIMEOUT_MS;
  }

  private assertExternalSkillRootsSafe(): void {
    assertExternalSkillRootsSafe({
      externalSkillsDirs: this.externalSkillsDirs,
      homeRepoPath: this.path,
      stateDbPath: this.stateDbPath,
      worktreesRoot: this.worktreesRoot,
    });
  }

  /**
   * A Home Repo that is ALREADY a checkout (a linked worktree, or a repository
   * initialized with `--separate-git-dir`) keeps its real Git directory wherever
   * Git says it is. Kuro's cross-process lock database lives inside that
   * directory, so a read-only external Skill root that overlaps it would make
   * discovery read a writable file. The check runs before SQLite is ever opened.
   */
  private async assertExternalSkillRootsSafeForExistingGitDir(): Promise<void> {
    this.assertExternalSkillRootsSafe();
    const gitDirectory = await gitGitDirectory(this.path);
    if (gitDirectory === null) return;
    const canonicalGitDirectory = canonicalPath(gitDirectory);
    for (const directory of this.externalSkillsDirs) {
      if (pathsOverlap(directory, canonicalGitDirectory)) {
        throw new ExternalSkillsPathConflictError(
          directory,
          canonicalGitDirectory,
          "overlaps the Home Repo's real Git directory",
        );
      }
    }
  }

  /**
   * Serializes one mutation inside this process AND across processes. Two
   * Daemons (or a test holding two HomeRepo instances) pointed at the same
   * directory would otherwise both compute commit state and interleave writes
   * in one index, producing lost documents or partially committed changes.
   */
  private enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(
      () => this.withProcessLock(operation),
      () => this.withProcessLock(operation),
    );
    // Failures are the caller's business; the queue must keep accepting work.
    this.writeQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Cross-process mutual exclusion through a kernel-held SQLite transaction
   * inside `.git/`, so it is never part of the working tree, never staged, and
   * never committed. Same-process callers are chained on the canonical Git
   * directory FIRST, so two `HomeRepo` instances never even race the kernel
   * lock. A holder that dies (even by `SIGKILL`) releases the lock in the
   * kernel, so nothing stale is ever reclaimed and no live writer's lock can be
   * unlinked by mistake.
   */
  private async withProcessLock<T>(operation: () => Promise<T>): Promise<T> {
    // `rev-parse --git-dir` resolves a linked worktree's `.git` file to its real
    // per-worktree Git directory. Looking only at `<path>/.git` would treat a
    // worktree Home Repo as "not a repository" and skip cross-process locking
    // entirely, letting two writers interleave one index.
    const gitDirectory = await gitGitDirectory(this.path);
    if (gitDirectory === null || !(await isRealDirectory(gitDirectory))) {
      // Not a repository (yet): there is no shared index to protect and no Git
      // directory to hold a lock database, so the instance queue is sufficient.
      return operation();
    }
    return withInProcessLock(canonicalPath(gitDirectory), async () => {
      const release = await new HomeRepoProcessLock(
        gitDirectory,
        this.lockTimeoutMs,
      ).acquire();
      try {
        return await operation();
      } finally {
        await release();
      }
    });
  }

  async init(options: HomeRepoInitOptions = {}): Promise<void> {
    // A misconfigured read-only root could make Skill discovery read inside the
    // Home Repo (or the runtime store) and then be mutated by a later write. An
    // existing checkout is resolved to its REAL Git directory too, because the
    // lock database is created there before anything else happens.
    await this.assertExternalSkillRootsSafeForExistingGitDir();

    const enclosing = await gitEnclosingRepository(this.path);
    if (enclosing !== null) {
      // Only the root of a work tree can be a Home Repo. Git's own metadata
      // directory (`<repo>/.git`) and a bare repository also answer the
      // repository probe, but writing documentation files into either would
      // corrupt the business repository Kuro was pointed at, so they are
      // rejected before any directory or file is created.
      if (
        enclosing.kind === "git-dir" ||
        canonicalPath(enclosing.root) !== canonicalPath(this.path)
      ) {
        throw new HomeRepoNestedInRepositoryError(this.path, enclosing.root);
      }
      // Already the root of its own Git repository: reuse it and commit any
      // missing starter assets without touching the user's unrelated changes.
    }

    await mkdir(this.path, { recursive: true });

    if (enclosing !== null) {
      // The root of an existing repository is adopted only when it proves it is
      // Kuro's own repository: a committed repository must carry the marker in
      // `HEAD`, and one without commits must still be provably empty or an
      // interrupted first Kuro boot. Anything else is a business repository and
      // is refused before a starter file or a temp file is written into it.
      if ((await gitHead(this.path)) !== null) {
        await this.assertKuroHomeRepoInHead();
      } else {
        await this.assertInitializableRepository();
      }
    }

    if (enclosing === null) {
      await gitInit(this.path);
    }

    // The cross-process lock is taken before ANY repair: stale-temp sweeping,
    // starter restoration, and the repair commit are one critical section. Two
    // Daemons booting against the same Home Repo must never seed or commit
    // against each other's half-written tree.
    await this.withProcessLock(async () => {
      const hadHead = (await gitHead(this.path)) !== null;

      // A crashed rename can leave a temp file behind. It is never knowledge, so
      // it is removed before the repair commit so recovery ends on a clean tree.
      await this.removeStaleTempFiles();

      const files = starterFiles({
        availableHarnesses: options.availableHarnesses,
      });
      const allStarterPaths = Object.keys(files);

      // Validate every pending target before any write so a symlinked seed
      // directory can never redirect a partial Home Repo seed into a business
      // repository. Before the first commit an existing seed that no longer
      // parses is treated as pending too: an interrupted first boot can leave a
      // truncated document on disk, which must be repaired rather than
      // committed broken.
      const pending: { relativePath: string; content: string }[] = [];
      for (const [relativePath, content] of Object.entries(files)) {
        const target = path.join(this.path, relativePath);
        if (
          (await fileExists(target)) &&
          (hadHead || (await this.starterFileParses(target, relativePath)))
        ) {
          continue;
        }
        if (!(await fileExists(target)) && hadHead) {
          // A missing starter file has two very different meanings. If `HEAD`
          // still records it, the working tree is an uncommitted deletion (a
          // crash between `rm` and commit, or a user edit in progress) and the
          // asset is restored. If `HEAD` does not mention it but history does,
          // the deletion was committed deliberately: a restart must never
          // resurrect a starter Agent or Squad the user removed.
          const inHead = await gitShowFile(this.path, `HEAD:${relativePath}`);
          if (
            inHead === null &&
            (await gitPathInHistory(this.path, relativePath))
          ) {
            continue;
          }
        }
        await this.assertHomeRepoWriteTarget(target);
        pending.push({ relativePath, content });
      }

      const written: string[] = [];
      for (const { relativePath, content } of pending) {
        await this.writeHomeRepoFile(relativePath, content);
        written.push(relativePath);
      }

      // A boot interrupted between regenerating a starter file and committing it
      // leaves the file on disk with exactly Kuro's generated content while
      // `HEAD` still records an older version (or a tracked customisation). Such
      // a file is Kuro's own write and must end committed. A file the user
      // edited by hand differs from the generated content, so it is never forced
      // and stays uncommitted for review.
      const regenerated = await this.starterPathsMatchingDisk(files, written);

      // A boot interrupted before its first commit can leave the seeds on disk
      // with no HEAD; commit every starter path then so `init()` always ends on
      // a clean initial commit. Once a HEAD exists, only the starter paths this
      // boot wrote or regenerated, and those an earlier interrupted boot left
      // outside HEAD, are staged: a tracked seed the user has since edited stays
      // uncommitted.
      await this.commitPendingPaths(
        hadHead
          ? [...new Set([...written, ...allStarterPaths])]
          : allStarterPaths,
        hadHead
          ? "chore: add missing starter Home Repo assets"
          : "chore: initialize Kuro Home Repo",
        // Seeding this boot rewrote or regenerated these files, so they are
        // Kuro's own writes even when `HEAD` already mentions them: a starter
        // deleted from the working tree and regenerated must end committed,
        // not dirty.
        [...new Set([...written, ...regenerated])],
      );

      // Pre-existing user changes are never committed implicitly: only the seed
      // files above are staged, so a dirty Home Repo keeps the user's work
      // intact.
    });
  }

  async headCommit(): Promise<string | null> {
    return gitHead(this.path);
  }


  /**
   * The exact committed Habit set at one `HEAD` commit, read directly from the
   * Git tree. A Mission never waits on Home Repo write locks and can never see
   * an old HEAD paired with newly mutated worktree content.
   */
  async committedHabitsSnapshot(): Promise<{
    homeCommit: string | null;
    habits: HabitDocument[];
  }> {
    const homeCommit = await gitHead(this.path);
    if (homeCommit === null) return { homeCommit: null, habits: [] };
    const paths = (await gitPathsAtCommit(this.path, homeCommit, "habits"))
      .filter((relativePath) => relativePath.endsWith(".md"))
      .sort();
    const habits: HabitDocument[] = [];
    for (const relativePath of paths) {
      const raw = await gitShowFile(this.path, `${homeCommit}:${relativePath}`);
      if (raw === null) continue;
      const filePath = path.join(this.path, ...relativePath.split("/"));
      const document = parseDocument(filePath, raw, habitFrontmatterSchema);
      habits.push({
        ...document.data,
        body: document.body,
        relativePath,
        rawMarkdown: raw,
        revision: contentRevision(raw),
      });
    }
    return { homeCommit, habits };
  }

  async listHabits(): Promise<HabitDocument[]> {
    const documents = await this.readDocumentFiles(
      "habits",
      habitFrontmatterSchema,
    );
    return documents.map(({ data, body, raw, relativePath }) => ({
      ...data,
      body,
      relativePath,
      rawMarkdown: raw,
      revision: contentRevision(raw),
    }));
  }

  async listAgents(): Promise<AgentDefinition[]> {
    const documents = await this.readDocumentFiles(
      "agents",
      agentFrontmatterSchema,
    );
    return documents.map(({ data, body, raw }) => ({
      ...data,
      instructions: body,
      rawMarkdown: raw,
      revision: contentRevision(raw),
    }));
  }

  async listSquads(): Promise<SquadDefinition[]> {
    return (await this.squadDocuments()).map((document) =>
      toSquadDefinitionFromDocument(document),
    );
  }

  async listProjects(): Promise<ProjectBinding[]> {
    const documents = await this.projectDocuments();
    return documents.map(({ data, body, raw }) => ({
      ...data,
      body,
      rawMarkdown: raw,
    }));
  }

  /**
   * Every Project binding together with the directory it was actually
   * discovered in. A user may rename `projects/<id>` to anything at all; a
   * reader that assumes `projects/<id>` would then miss that Project's notes
   * and a writer would create a duplicate binding in a second folder.
   */
  private async projectDocuments(): Promise<
    (HomeRepoDocumentFile<ProjectFrontmatter> & {
      /** POSIX path of the folder holding `project.md`, e.g. `projects/custom`. */
      directoryRelativePath: string;
    })[]
  > {
    // A Project binding is only ever `projects/<dir>/project.md`. Walking the
    // tree recursively would also pick up `projects/<dir>/notes/project.md`
    // and turn a human note into a second Project with the same id.
    const root = path.join(this.path, "projects");
    if (!(await isRealDirectory(root))) return [];
    const entries = await readdir(root, { withFileTypes: true });
    const documents: (HomeRepoDocumentFile<ProjectFrontmatter> & {
      directoryRelativePath: string;
    })[] = [];
    for (const entry of [...entries].sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      // A symlinked Project folder is never followed: it could point anywhere.
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const file = path.join(root, entry.name, "project.md");
      if (!(await isRealFile(file))) continue;
      const raw = await readFile(file, "utf8");
      const { data, body } = parseDocument(file, raw, projectFrontmatterSchema);
      documents.push({
        filePath: file,
        relativePath: path.relative(this.path, file).split(path.sep).join("/"),
        directoryRelativePath: path.posix.join("projects", entry.name),
        raw,
        data,
        body,
      });
    }
    return documents;
  }

  /** The discovered folder of one Project, or `null` when it is not bound. */
  private async projectDirectoryRelativePath(
    projectId: string,
  ): Promise<string | null> {
    const document = (await this.projectDocuments()).find(
      (entry) => entry.data.id === projectId,
    );
    return document?.directoryRelativePath ?? null;
  }

  /** The discovered `project.md` path of one Project, or `null`. */
  private async projectDocumentRelativePath(
    projectId: string,
  ): Promise<string | null> {
    const document = (await this.projectDocuments()).find(
      (entry) => entry.data.id === projectId,
    );
    return document?.relativePath ?? null;
  }

  /**
   * Discovers Skills from the Home Repo and every configured external root
   * (ADR-0003). Home Repo Skills win a name collision and record exactly which
   * external files they shadow; no external file is ever written.
   */
  async discoverSkills(): Promise<{
    skills: SkillDocument[];
    externalSkillCount: number;
  }> {
    const external: SkillDocument[] = [];
    // A symlink in a read-only root may never resolve into a path Kuro writes:
    // discovery would then read (and later a mutation would rewrite or sweep)
    // the same bytes through two different names.
    const forbiddenRoots = [
      this.path,
      ...(this.stateDbPath ? [this.stateDbPath] : []),
      ...(this.worktreesRoot ? [this.worktreesRoot] : []),
    ];
    // Canonical realpaths already read, so two roots linked to one directory
    // (or a symlink cycle) can never make discovery loop or duplicate a Skill.
    const visited = new Set<string>();
    for (const directory of this.externalSkillsDirs) {
      external.push(
        ...(await discoverSkillsInRoot(directory, "external-readonly", {
          visited,
          forbiddenRoots,
        })),
      );
    }
    const home = await discoverSkillsInRoot(
      path.join(this.path, "skills"),
      "home-repo",
      // A Home Repo Skill is read from inside the Home Repo only: a symlinked
      // skill directory may never leak a file from outside it.
      { containmentRoot: this.path },
    );

    const externalByName = new Map<string, SkillDocument[]>();
    for (const skill of external) {
      const group = externalByName.get(skill.name);
      if (group) group.push(skill);
      else externalByName.set(skill.name, [skill]);
    }
    const homeNames = new Set(home.map((skill) => skill.name));

    const merged: SkillDocument[] = [];
    for (const skill of home) {
      const shadowed = externalByName.get(skill.name) ?? [];
      merged.push({
        ...skill,
        overridesExternal: shadowed.length > 0,
        overriddenExternalPaths: shadowed.map((entry) => entry.filePath),
      });
    }
    for (const skill of external) {
      if (homeNames.has(skill.name)) continue;
      merged.push(skill);
    }

    // Distinct names can still slug to the same id (for example `a b` and
    // `a-b`), so ids are made unique after the merge rather than per root. The
    // order is deterministic (name, then Home Repo precedence, then path) so a
    // collision always resolves to the same id across restarts.
    merged.sort(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        (a.origin === b.origin ? 0 : a.origin === "home-repo" ? -1 : 1) ||
        a.filePath.localeCompare(b.filePath),
    );
    const usedIds = new Set<string>();
    for (const skill of merged) {
      skill.id = uniqueId(skill.id, usedIds);
    }
    merged.sort((a, b) => a.name.localeCompare(b.name));
    return { skills: merged, externalSkillCount: external.length };
  }

  async listSkills(): Promise<SkillDocument[]> {
    return (await this.discoverSkills()).skills;
  }

  /** Markdown notes kept beside a Project binding, never in the business repo. */
  async listProjectNotes(
    project: Pick<ProjectBinding, "id">,
  ): Promise<ProjectNoteDocument[]> {
    // The binding's folder is whatever it was actually discovered in: a user may
    // rename `projects/<id>` while keeping the id in frontmatter.
    const directoryRelativePath =
      (await this.projectDirectoryRelativePath(project.id)) ??
      path.posix.join("projects", project.id);
    const root = path.join(this.path, ...directoryRelativePath.split("/"));
    const files = await listMarkdownFiles(root, this.path);
    const notes: ProjectNoteDocument[] = [];
    for (const file of files) {
      const relativePath = path.relative(root, file).split(path.sep).join("/");
      if (relativePath === "project.md") continue;
      const raw = await readFile(file, "utf8");
      let parsed: { data: Record<string, unknown>; body: string };
      try {
        parsed = parseMarkdownFrontmatter(file, raw);
      } catch {
        // A note with executable or malformed frontmatter is not knowledge
        // Kuro can render; it is skipped instead of poisoning the snapshot.
        continue;
      }
      const fallbackTitle = path.basename(file, ".md");
      const title =
        nonEmptyString(parsed.data.title) ??
        firstHeading(parsed.body) ??
        fallbackTitle;
      const updatedAt = await fileModifiedAt(file);
      notes.push({
        // The `.md` extension is kept: a note literally named `.md`, `..md`, or
        // `...md` would otherwise produce an empty, `.`, or `..` id — an id no
        // HTTP path or filesystem lookup can safely address.
        id: relativePath,
        projectId: project.id,
        title,
        filePath: file,
        relativePath,
        body: parsed.body,
        rawMarkdown: raw,
        updatedAt,
        locked: parsed.data.locked === true,
        revision: contentRevision(raw),
      });
    }
    return notes.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  }

  async findAgent(agentId: string): Promise<AgentDefinition | null> {
    const agents = await this.listAgents();
    return agents.find((agent) => agent.id === agentId) ?? null;
  }

  async findSquad(squadId: string): Promise<SquadDefinition | null> {
    return (await this.findSquadRecord(squadId))?.document ?? null;
  }

  /**
   * One Squad together with the file it was ACTUALLY discovered in. A user may
   * rename `squads/<id>.md` to anything at all; a reuse decision that trusted
   * the conventional path would either overwrite a user's renamed document or
   * regenerate a Solo Squad on top of a different file squatting on that path.
   */
  private async findSquadRecord(
    squadId: string,
  ): Promise<{ document: SquadDefinition; relativePath: string } | null> {
    const records = await this.squadRecords();
    return records.find((record) => record.document.id === squadId) ?? null;
  }

  /** Every discovered Squad document, with its real path and decoded fields. */
  private async squadRecords(): Promise<
    { document: SquadDefinition; relativePath: string }[]
  > {
    return (await this.squadDocuments()).map((document) => ({
      document: toSquadDefinitionFromDocument(document),
      relativePath: document.relativePath,
    }));
  }

  /** Raw discovered Squad files, before the reader's shape is applied. */
  private async squadDocuments(): Promise<
    HomeRepoDocumentFile<SquadFrontmatter>[]
  > {
    return this.readDocumentFiles("squads", squadFrontmatterSchema);
  }

  async findProject(projectId: string): Promise<ProjectBinding | null> {
    const projects = await this.listProjects();
    return projects.find((project) => project.id === projectId) ?? null;
  }

  async requireProject(projectId: string): Promise<ProjectBinding> {
    const project = await this.findProject(projectId);
    if (!project) throw new ProjectNotFoundError(projectId);
    return project;
  }

  /**
   * Reusable Agent CRUD (ADR-0006). Each mutation writes one document and
   * commits only that path, so unrelated user edits in the Home Repo stay
   * uncommitted and untouched.
   */
  async createAgent(input: AgentInput): Promise<AgentDefinition> {
    return this.enqueueWrite(() => this.createAgentUnlocked(input));
  }

  async updateAgent(
    agentId: string,
    input: UpdateAgentInput,
  ): Promise<AgentDefinition> {
    return this.enqueueWrite(() => this.updateAgentUnlocked(agentId, input));
  }

  async duplicateAgent(
    agentId: string,
    input: DuplicateAgentInput = {},
  ): Promise<AgentDefinition> {
    return this.enqueueWrite(() => this.duplicateAgentUnlocked(agentId, input));
  }

  async deleteAgent(
    agentId: string,
    expectedRevision?: string,
  ): Promise<void> {
    return this.enqueueWrite(() =>
      this.deleteAgentUnlocked(agentId, expectedRevision),
    );
  }

  async createSquad(input: SquadInput): Promise<SquadDefinition> {
    return this.enqueueWrite(() => this.createSquadUnlocked(input));
  }

  async updateSquad(
    squadId: string,
    input: UpdateSquadInput,
  ): Promise<SquadDefinition> {
    return this.enqueueWrite(() => this.updateSquadUnlocked(squadId, input));
  }

  async deleteSquad(
    squadId: string,
    expectedRevision?: string,
  ): Promise<void> {
    return this.enqueueWrite(() =>
      this.deleteSquadUnlocked(squadId, expectedRevision),
    );
  }

  /** Locking a Habit is a user action; autonomous RSI never edits locked rules. */
  async setHabitLocked(
    habitId: string,
    locked: boolean,
    expectedRevision?: string,
  ): Promise<HabitDocument> {
    return this.enqueueWrite(() =>
      this.setHabitLockedUnlocked(habitId, locked, expectedRevision),
    );
  }

  /**
   * Locks or unlocks a Project note. The same rules as a Habit apply: a stale
   * revision is refused, uncommitted manual edits are never swept into the
   * lock commit, and the Markdown body stays byte-identical.
   */
  async setProjectNoteLocked(
    projectId: string,
    noteId: string,
    locked: boolean,
    expectedRevision?: string,
  ): Promise<ProjectNoteDocument> {
    return this.enqueueWrite(() =>
      this.setProjectNoteLockedUnlocked(
        projectId,
        noteId,
        locked,
        expectedRevision,
      ),
    );
  }

  /**
   * Applies ONE evidence-backed incremental delta to a Habit or Agent document
   * and commits exactly that file (ADR-0005). The delta is judged by the shared
   * `@kuro/core` guardrails before a byte is written, the frontmatter stays
   * byte-identical, and an uncommitted user edit on the target refuses the
   * write instead of being swept into Kuro's commit.
   */
  async applyEvolution(
    input: ApplyEvolutionInput,
  ): Promise<ApplyEvolutionResult> {
    return this.enqueueWrite(() => this.applyEvolutionUnlocked(input));
  }

  /**
   * Archives ONE whole Habit document (`archived: true`) for a Dream action.
   * This is how a SINGLE-RULE Habit is consolidated without violating the
   * "never leave the body empty" invariant: the body stays intact, the Context
   * Compiler ignores the document, and `git revert` restores `archived: false`.
   */
  async archiveHabit(input: ArchiveHabitInput): Promise<ArchiveHabitResult> {
    return this.enqueueWrite(() => this.archiveHabitUnlocked(input));
  }

  private async archiveHabitUnlocked(
    input: ArchiveHabitInput,
  ): Promise<ArchiveHabitResult> {
    const target = await this.readEvolutionTarget("habit", input.habitId);
    if (!target) {
      throw new EvolutionTargetNotFoundError("habit", input.habitId);
    }
    if (target.locked || target.archived === true) {
      throw new EvolutionGuardrailError([
        {
          code: "locked_target",
          message: `"${target.title}" is locked or already archived; Dream may never touch it`,
        },
      ]);
    }
    await this.assertPathClean(target.relativePath);
    this.assertDreamLinesSafe(target, input.ruleText);
    // A whole-document archive must not retire a document that also carries a
    // user-protective heading or rule anywhere, even if the targeted rule
    // itself is benign.
    const hasProtection = analyzeMarkdownDocument(target.body).some(
      (entry) => entry.isProtected,
    );
    if (hasProtection) {
      throw new EvolutionGuardrailError([
        {
          code: "safety_guardrail",
          message:
            "Dream may never archive a Habit document that contains a safety, permission, or execution-scope guardrail",
        },
      ]);
    }
    // A whole-document archive is legal ONLY when the body still has exactly
    // the one planned substantive line: no short note, heading, fenced code, or
    // concurrent edit may be swept into the archive.
    const substantive = target.body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (
      substantive.length !== 1 ||
      normalizeRuleLineForMatch(substantive[0]!) !==
        normalizeRuleLineForMatch(input.ruleText)
    ) {
      throw new EvolutionGuardrailError([
        {
          code: "full_file_rewrite",
          message:
            "The Habit body no longer contains only the planned rule; Dream refuses a whole-document archive",
        },
      ]);
    }
    if (input.keptRule !== null && input.keptRule !== undefined) {
      await this.assertKeptRuleStillExists(
        input.keptRule,
        target,
        input.action,
        input.ruleText,
      );
    }
    const filePath = path.join(this.path, ...target.relativePath.split("/"));
    const content = withFrontmatterValues(filePath, target.raw, {
      archived: true,
    });
    assertAssembledDocument(filePath, content, habitFrontmatterSchema);
    const baseCommit = await gitHead(this.path);
    await input.preCommitGuard?.();
    await this.transact(
      [{ kind: "write", relativePath: target.relativePath, content }],
      archiveHabitCommitMessage(input, target),
    );
    const commitHash = await gitHead(this.path);
    if (commitHash === null || commitHash === baseCommit) {
      throw new Error(
        `Archived Habit commit did not change the Home Repo HEAD (${target.relativePath})`,
      );
    }
    const documents = await this.readDocumentFiles(
      "habits",
      habitFrontmatterSchema,
    );
    const document = documents.find(
      (entry) => entry.relativePath === target.relativePath,
    );
    const parsed = parseFrontmatter(target.raw);
    const frontmatterText =
      parsed.status === "frontmatter" ? parsed.block.frontmatterText : "";
    const existingArchived = /\barchived\s*:\s*(true|false)/i.exec(
      frontmatterText,
    );
    const diffLines: DiffLine[] =
      existingArchived?.[1]?.toLowerCase() === "false"
        ? [
            { type: "del", text: "archived: false" },
            { type: "add", text: "archived: true" },
          ]
        : [{ type: "add", text: "archived: true" }];
    return {
      baseCommit: baseCommit ?? commitHash,
      commitHash,
      relativePath: target.relativePath,
      diffLines,
      habit: {
        ...(document?.data ?? {
          id: target.id,
          title: target.title,
          scope: "global" as const,
          priority: "normal" as const,
          locked: false,
          archived: true,
          tags: [],
        }),
        body: document?.body ?? target.body,
        rawMarkdown: document?.raw ?? content,
        revision: contentRevision(document?.raw ?? content),
      },
    };
  }

  /**
   * Creates ONE new Habit document from an explicitly selected onboarding
   * finding and commits it atomically. The same guardrail boundary as an
   * Evolution applies: a rule that escalates permissions or weakens oversight
   * is refused before a byte is written, and the commit is a normal
   * `Kuro-Evolution-*` commit so the Timeline can inspect and revert it.
   */
  async seedHabit(input: SeedHabitInput): Promise<SeedHabitResult> {
    return this.enqueueWrite(() => this.seedHabitUnlocked(input));
  }

  private async seedHabitUnlocked(
    input: SeedHabitInput,
  ): Promise<SeedHabitResult> {
    const habitId = slugifyDocumentId(input.habitId).slice(
      0,
      MAX_DOCUMENT_ID_LENGTH,
    );
    if (habitId.length === 0) {
      throw new Error("A seeded Habit needs a non-empty document id");
    }
    // The write boundary redacts client/transcript-derived strings itself: a
    // caller that bypassed the onboarding service still cannot persist a secret.
    const titleRedaction = redactSensitiveText(input.title.trim());
    const ruleRedaction = redactSensitiveText(input.rule.trim());
    if (ruleRedaction.text !== input.rule.trim()) {
      throw new EvolutionGuardrailError([
        {
          code: "safety_guardrail",
          message:
            "A seeded Habit rule still contains sensitive content; nothing was written",
        },
      ]);
    }
    const rule = ruleRedaction.text;
    if (rule.length === 0 || rule.length > MAX_EVOLUTION_RULE_LENGTH) {
      throw new EvolutionGuardrailError([
        {
          code: "full_file_rewrite",
          message: `A seeded Habit rule must be one line of at most ${MAX_EVOLUTION_RULE_LENGTH} characters`,
        },
      ]);
    }
    if (/[\r\n]/.test(rule)) {
      throw new EvolutionGuardrailError([
        {
          code: "full_file_rewrite",
          message:
            "A seeded Habit is one durable rule line, never a multi-line document",
        },
      ]);
    }
    const gate = evaluateAuthorityGate(`${input.title}\n${rule}`);
    if (gate.permissionEscalation || gate.safetyGuardrail) {
      throw new EvolutionGuardrailError([
        {
          code: gate.permissionEscalation
            ? "permission_escalation"
            : "safety_guardrail",
          message:
            "An onboarding import may never write a rule that changes permissions or weakens human oversight",
        },
      ]);
    }
    const scope = input.scope ?? "global";
    const relativePath = `habits/${scope}/${habitId}.md`;
    const target = path.join(this.path, relativePath);
    if (await pathEntryExists(target)) {
      throw new HabitExistsError(habitId);
    }
    const frontmatter: HabitFrontmatter = {
      id: habitId,
      title: titleRedaction.text.slice(0, MAX_DOCUMENT_NAME_LENGTH),
      scope,
      priority: input.priority ?? "normal",
      locked: input.locked ?? false,
      archived: false,
      tags: [...new Set(input.tags ?? [])].slice(0, 8),
    };
    const content = serializeDocument(
      { ...frontmatter },
      rule,
    );
    assertAssembledDocument(target, content, habitFrontmatterSchema);
    const baseCommit = await gitHead(this.path);
    await this.transact(
      [{ kind: "write", relativePath, content }],
      seedHabitCommitMessage(input, relativePath),
    );
    const commitHash = await gitHead(this.path);
    if (commitHash === null || commitHash === baseCommit) {
      throw new Error(
        `Seeded Habit commit did not change the Home Repo HEAD (${relativePath})`,
      );
    }
    const documents = await this.readDocumentFiles(
      "habits",
      habitFrontmatterSchema,
    );
    const document = documents.find((entry) => entry.relativePath === relativePath);
    return {
      baseCommit: baseCommit ?? commitHash,
      commitHash,
      relativePath,
      habit: {
        ...(document?.data ?? frontmatter),
        body: document?.body ?? rule,
        rawMarkdown: document?.raw ?? content,
        revision: contentRevision(document?.raw ?? content),
      },
    };
  }

  /** Locks or unlocks a reusable Agent document (same rules as a Habit lock). */
  async setAgentLocked(
    agentId: string,
    locked: boolean,
    expectedRevision?: string,
  ): Promise<AgentDefinition> {
    return this.enqueueWrite(() =>
      this.setAgentLockedUnlocked(agentId, locked, expectedRevision),
    );
  }

  /**
   * Reverts one Evolution commit with real `git revert`, leaving a traceable
   * revert commit. The refined document must be clean (an uncommitted edit is
   * the user's, never Kuro's to rewrite), and the revert runs against an
   * isolated index so a pre-existing staged edit to ANY other Home Repo
   * document is neither committed nor discarded — on success or on conflict.
   */
  async revertEvolution(
    input: RevertEvolutionInput,
  ): Promise<RevertEvolutionResult> {
    return this.enqueueWrite(async () => {
      await this.assertPathClean(input.relativePath);
      // Auto-rollback must never mutate a Habit the user locked after the
      // autonomous commit. A manual Timeline Undo remains the user's call.
      if (input.auto === true) {
        await this.assertAutoRevertAllowed(
          input.relativePath,
          input.commitHash,
        );
      }
      const baseCommit = await gitHead(this.path);
      try {
        const commitHash = await gitRevert({
          cwd: this.path,
          commit: input.commitHash,
          paths: [input.relativePath],
          message: input.message,
        });
        return { baseCommit: baseCommit ?? input.commitHash, commitHash };
      } catch (error) {
        throw new EvolutionRevertConflictError(
          input.commitHash,
          error instanceof Error ? error.message : String(error),
        );
      }
    });
  }

  private async createAgentUnlocked(input: AgentInput): Promise<AgentDefinition> {
    const agentId = input.id ?? slugifyDocumentId(input.name);
    await this.assertAgentIdAvailable(agentId);
    const instructions = input.instructions.trim();
    const content = serializeAgentDocument({ ...input, id: agentId });
    const relativePath = agentDocumentPath(agentId);
    // A create failure must leave no half-created document and no staged path:
    // a retry then sees a clean Home Repo instead of a false `agent_exists`.
    await this.transact(
      [{ kind: "write", relativePath, content }],
      `feat: add Agent "${input.name}" to Home Repo`,
    );
    return toAgentDefinition({ ...input, id: agentId }, instructions, content);
  }

  private async updateAgentUnlocked(
    agentId: string,
    input: UpdateAgentInput,
  ): Promise<AgentDefinition> {
    const document = await this.findAgentDocument(agentId);
    if (!document) throw new AgentNotFoundError(agentId);
    this.assertRevision(agentId, document.raw, input.expectedRevision);
    const instructions = input.instructions.trim();
    const existing = parseMarkdownFrontmatter(
      document.filePath,
      document.raw,
    ).data;
    const content = serializeAgentDocument(
      { ...input, id: agentId },
      existing,
    );
    const revision = contentRevision(
      content === document.raw ? document.raw : content,
    );
    if (content !== document.raw) {
      // The shared transaction restores BOTH the previous bytes and the exact
      // prior index entry, so a staged version the user had built up survives a
      // failed commit instead of being reset to `HEAD`.
      await this.transact(
        [{ kind: "write", relativePath: document.relativePath, content }],
        `feat: update Agent "${input.name}" in Home Repo`,
      );
    }
    return toAgentDefinition(
      { ...input, id: agentId },
      instructions,
      content,
      revision,
    );
  }

  private async duplicateAgentUnlocked(
    sourceId: string,
    input: DuplicateAgentInput,
  ): Promise<AgentDefinition> {
    const source = await this.findAgentDocument(sourceId);
    if (!source) throw new AgentNotFoundError(sourceId);
    const agentId = input.id ?? (await this.nextCopyId(sourceId, "agent"));
    await this.assertAgentIdAvailable(agentId);
    const name = input.name ?? copyAgentName(source.data.name);
    const content = serializeAgentDocument({
      ...source.data,
      id: agentId,
      name,
      instructions: source.body,
    });
    const relativePath = agentDocumentPath(agentId);
    await this.transact(
      [{ kind: "write", relativePath, content }],
      `feat: duplicate Agent "${source.data.name}" as "${name}" in Home Repo`,
    );
    return toAgentDefinition(
      { ...source.data, id: agentId, name },
      source.body,
      content,
    );
  }

  private async deleteAgentUnlocked(
    agentId: string,
    expectedRevision?: string,
  ): Promise<void> {
    const document = await this.findAgentDocument(agentId);
    if (!document) throw new AgentNotFoundError(agentId);
    this.assertRevision(agentId, document.raw, expectedRevision);

    // `locked` protects a document from autonomous RSI, never from an explicit
    // user action. The only blocker here is a dangling Squad or Project binding.
    const [squads, projects] = await Promise.all([
      this.listSquads(),
      this.listProjects(),
    ]);
    const squad = squads.find(
      (candidate) =>
        candidate.leader === agentId || candidate.members.includes(agentId),
    );
    if (squad) throw new AgentInUseError(agentId, `Squad ${squad.id}`);
    const project = projects.find((candidate) => candidate.leader === agentId);
    if (project) throw new AgentInUseError(agentId, `Project ${project.id}`);

    // Deleting an untracked or dirty document would silently discard an
    // unversioned file without any Git commit to recover it from.
    await this.assertDeletable(document.relativePath);
    // A failed `git rm`/commit restores the deleted file (and its exact index
    // entry) so a retry finds the Agent again instead of a false 404.
    await this.transact(
      [{ kind: "delete", relativePath: document.relativePath }],
      `feat: remove Agent "${document.data.name}" from Home Repo`,
    );
  }

  private async createSquadUnlocked(input: SquadInput): Promise<SquadDefinition> {
    const squadId = input.id ?? slugifyDocumentId(input.name);
    await this.assertSquadIdAvailable(squadId);
    await this.validateSquadAgents(input.leader, input.members);
    const body = squadBody(input);
    const content = serializeSquadDocument({ ...input, id: squadId, body });
    const relativePath = squadDocumentPath(squadId);
    await this.transact(
      [{ kind: "write", relativePath, content }],
      `feat: add Squad "${input.name}" to Home Repo`,
    );
    return toSquadDefinition({ ...input, id: squadId, body }, content);
  }

  private async updateSquadUnlocked(
    squadId: string,
    input: UpdateSquadInput,
  ): Promise<SquadDefinition> {
    const document = await this.findSquadDocument(squadId);
    if (!document) throw new SquadNotFoundError(squadId);
    this.assertRevision(squadId, document.raw, input.expectedRevision);
    await this.validateSquadAgents(input.leader, input.members);

    // A body the caller did not supply is the existing Markdown, never a
    // regenerated description: editing metadata must not discard prose.
    const body = input.body?.trim() || document.body.trim() || squadBody(input);
    const existing = parseMarkdownFrontmatter(
      document.filePath,
      document.raw,
    ).data;
    // A user editing a generated Solo Squad takes ownership of it. Dropping the
    // marker means a later rebind allocates a fresh Solo Squad instead of
    // treating the user's committed prose as disposable Kuro output.
    if (existing.generated === true) delete existing.generated;
    const content = serializeSquadDocument(
      { ...input, id: squadId, body },
      existing,
    );

    // A Squad bound to one or more Projects keeps those bindings coherent:
    // the Leader and the Solo/Squad mode are written into every bound
    // `project.md` in the SAME commit, so a Project can never point at a Squad
    // whose shape contradicts it.
    const mode = input.members.length > 0 ? "squad" : "solo";
    const changes: DocumentChange[] = [];
    if (content !== document.raw) {
      changes.push({
        kind: "write",
        relativePath: document.relativePath,
        content,
      });
    }
    for (const project of await this.projectDocuments()) {
      if (project.data.squad !== squadId) continue;
      if (project.data.leader === input.leader && project.data.mode === mode) {
        continue;
      }
      // A bound binding with uncommitted edits is refused before anything is
      // written: sweeping a user's manual `setupHook` edit into a Squad commit
      // would silently destroy their work.
      await this.assertPathClean(project.relativePath);
      // Surgical frontmatter update: the user's comments, custom keys, and the
      // Markdown body stay byte-identical.
      const updated = withFrontmatterValues(project.filePath, project.raw, {
        leader: input.leader,
        mode,
      });
      assertAssembledDocument(
        project.filePath,
        updated,
        projectFrontmatterSchema,
      );
      changes.push({
        kind: "write",
        relativePath: project.relativePath,
        content: updated,
      });
    }

    if (changes.length > 0) {
      await this.transact(
        changes,
        `feat: update Squad "${input.name}" in Home Repo`,
      );
    }
    return toSquadDefinition({ ...input, id: squadId, body }, content);
  }

  private async deleteSquadUnlocked(
    squadId: string,
    expectedRevision?: string,
  ): Promise<void> {
    const document = await this.findSquadDocument(squadId);
    if (!document) throw new SquadNotFoundError(squadId);
    this.assertRevision(squadId, document.raw, expectedRevision);
    const project = (await this.listProjects()).find(
      (candidate) => candidate.squad === squadId,
    );
    if (project) {
      throw new SquadInUseError(
        squadId,
        `is referenced by Project ${project.id}; rebind that Project to another Squad or Solo Agent first (PATCH /api/projects/${project.id})`,
      );
    }
    await this.assertDeletable(document.relativePath);
    await this.transact(
      [{ kind: "delete", relativePath: document.relativePath }],
      `feat: remove Squad "${document.data.name}" from Home Repo`,
    );
  }

  /**
   * Resolves an Evolution target from the Home Repo itself, so the path that
   * will be written is the document's REAL discovered path (a user may keep a
   * Habit under `habits/global/` or `habits/scoped/`).
   */
  private async readEvolutionTarget(
    kind: EvolutionTargetKind,
    id: string,
  ): Promise<EvolutionTargetDocument | null> {
    const documents =
      kind === "habit"
        ? await this.readDocumentFiles("habits", habitFrontmatterSchema)
        : await this.readDocumentFiles("agents", agentFrontmatterSchema);
    const document = documents.find((entry) => entry.data.id === id);
    if (!document) return null;
    const title =
      kind === "habit"
        ? (document.data as HabitFrontmatter).title
        : (document.data as AgentFrontmatter).name;
    return {
      kind,
      id,
      relativePath: document.relativePath,
      locked: document.data.locked,
      archived:
        kind === "habit"
          ? (document.data as HabitFrontmatter).archived
          : false,
      raw: document.raw,
      body: document.body,
      title,
    };
  }

  private async applyEvolutionUnlocked(
    input: ApplyEvolutionInput,
  ): Promise<ApplyEvolutionResult> {
    const target = await this.readEvolutionTarget(
      input.targetKind,
      input.targetId,
    );
    if (!target) {
      throw new EvolutionTargetNotFoundError(
        input.targetKind,
        input.targetId,
      );
    }
    // The target's own uncommitted edits are never swept into an Evolution
    // commit, and an unrelated dirty file in the Home Repo is not this write's
    // business.
    await this.assertPathClean(target.relativePath);
    // The shared core guardrails run AGAIN here, immediately before the write:
    // the Daemon never trusts a delta that only passed a caller-side check.
    const plan = planEvolutionDelta({
      target,
      delta: input.delta,
      ...(input.authorityImpact !== undefined
        ? { authorityImpact: input.authorityImpact }
        : {}),
    });
    if (!plan.ok) throw new EvolutionGuardrailError(plan.violations);
    // Defence in depth for Dream: the shared protective classifier and the
    // kept-rule proof run again inside the Home Repo write lock, even though the
    // planner already applied them.
    if (input.origin === "dream") {
      if (input.delta.kind !== "append") {
        this.assertDreamLinesSafe(target, input.delta.target ?? "");
      }
      if (input.keptRule !== null && input.keptRule !== undefined) {
        await this.assertKeptRuleStillExists(
          input.keptRule,
          target,
          input.action,
          input.delta.target ?? "",
        );
      }
    }

    const content = replaceDocumentBody(target.raw, plan.body);
    const filePath = path.join(this.path, ...target.relativePath.split("/"));
    if (input.targetKind === "habit") {
      assertAssembledDocument(filePath, content, habitFrontmatterSchema);
    } else {
      assertAssembledDocument(filePath, content, agentFrontmatterSchema);
    }

    const baseCommit = await gitHead(this.path);
    await input.preCommitGuard?.();
    await this.transact(
      [{ kind: "write", relativePath: target.relativePath, content }],
      evolutionCommitMessage(input, target),
    );
    const commitHash = await gitHead(this.path);
    if (commitHash === null || commitHash === baseCommit) {
      throw new Error(
        `Evolution commit did not change the Home Repo HEAD (${target.relativePath})`,
      );
    }
    return {
      baseCommit: baseCommit ?? commitHash,
      commitHash,
      relativePath: target.relativePath,
      targetTitle: target.title,
      body: plan.body,
      diffLines: plan.diffLines,
      tokenDelta: plan.tokenDelta,
    };
  }

  /**
   * Refuses a Dream removal/archive when ANY matched line is a user-protective
   * rule. The planner filters these too, but the write boundary is the last
   * authority (ADR-0005): an unlocked safety rule is still immutable.
   */
  private assertDreamLinesSafe(
    target: EvolutionTargetDocument,
    ruleText: string,
  ): void {
    const wanted = normalizeRuleLineForMatch(ruleText);
    const matched = analyzeMarkdownDocument(target.body).filter(
      (entry) =>
        !entry.isStructural &&
        normalizeRuleLineForMatch(entry.text) === wanted,
    );
    if (matched.length === 0) {
      throw new EvolutionGuardrailError([
        {
          code: "delta_target_missing",
          message: `The expected rule line is no longer present in ${target.relativePath}; Dream refuses to act`,
        },
      ]);
    }
    if (matched.some((entry) => entry.isProtected)) {
      throw new EvolutionGuardrailError([
        {
          code: "safety_guardrail",
          message:
            "Dream may never delete, rewrite, or archive a user-protective rule or a rule in a safety/permission/scope section",
        },
      ]);
    }
  }

  /** Verifies the kept partner document/rule still exists inside the write lock. */
  private async assertKeptRuleStillExists(
    keptRule: { targetKind: "habit"; targetId: string; text: string },
    losingTarget: EvolutionTargetDocument,
    action: EvolutionAction | undefined,
    removedText: string,
  ): Promise<void> {
    const kept = await this.readEvolutionTarget(
      keptRule.targetKind,
      keptRule.targetId,
    );
    if (!kept) {
      throw new EvolutionGuardrailError([
        {
          code: "delta_target_missing",
          message: `The surviving rule's document ${keptRule.targetId} no longer exists; Dream refuses to delete knowledge`,
        },
      ]);
    }
    if (kept.locked || kept.archived === true) {
      throw new EvolutionGuardrailError([
        {
          code: "locked_target",
          message: `The surviving document ${keptRule.targetId} is locked or archived; Dream refuses to delete knowledge`,
        },
      ]);
    }
    const occurrences = matchingRuleLines(kept.body, keptRule.text).length;
    const sameDocument = kept.relativePath === losingTarget.relativePath;
    const sameRule =
      normalizeRuleLineForMatch(keptRule.text) ===
      normalizeRuleLineForMatch(removedText);
    if (sameDocument && action === "resolve-conflict" && sameRule) {
      throw new EvolutionGuardrailError([
        {
          code: "delta_target_missing",
          message:
            "A same-document conflict resolution must keep a DIFFERENT rule from the one it removes",
        },
      ]);
    }
    // Only a same-document merge of two identical lines needs a second copy;
    // a same-document conflict resolution keeps a distinct line that merely has
    // to exist once.
    const minimum = sameDocument && sameRule ? 2 : 1;
    if (occurrences < minimum) {
      throw new EvolutionGuardrailError([
        {
          code: "delta_target_missing",
          message: `The surviving rule is no longer present in ${keptRule.targetId}; Dream refuses to delete the only remaining copy`,
        },
      ]);
    }
    // The partner must be committed/clean as well, not merely present on disk.
    await this.assertPathClean(kept.relativePath);
  }

  /** Refuses an automatic revert of a Habit the user has since locked. */
  private async assertAutoRevertAllowed(
    relativePath: string,
    commitHash: string,
  ): Promise<void> {
    if (!relativePath.startsWith("habits/") || !relativePath.endsWith(".md")) {
      return;
    }
    const filePath = path.join(this.path, ...relativePath.split("/"));
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      // A missing target cannot be auto-reverted safely; let git report it.
      return;
    }
    const document = parseDocument(filePath, raw, habitFrontmatterSchema);
    if (document.data.locked) {
      throw new EvolutionRevertConflictError(
        commitHash,
        `"${document.data.title}" is locked by the user; automatic regression rollback is refused`,
      );
    }
  }

  private async setAgentLockedUnlocked(
    agentId: string,
    locked: boolean,
    expectedRevision?: string,
  ): Promise<AgentDefinition> {
    const documents = await this.readDocumentFiles(
      "agents",
      agentFrontmatterSchema,
    );
    const document = documents.find((entry) => entry.data.id === agentId);
    if (!document) throw new AgentNotFoundError(agentId);
    this.assertRevision(agentId, document.raw, expectedRevision);
    await this.assertPathClean(document.relativePath);
    if (document.data.locked === locked) {
      return toAgentDefinition(
        document.data,
        document.body,
        document.raw,
        contentRevision(document.raw),
      );
    }
    const content = withLockFlag(document.filePath, document.raw, locked);
    assertAssembledDocument(document.filePath, content, agentFrontmatterSchema);
    await this.transact(
      [{ kind: "write", relativePath: document.relativePath, content }],
      locked
        ? `chore: lock Agent "${document.data.name}" in Home Repo`
        : `chore: unlock Agent "${document.data.name}" in Home Repo`,
    );
    const parsed = parseMarkdownFrontmatter(document.filePath, content);
    return toAgentDefinition(
      { ...document.data, locked },
      parsed.body,
      content,
      contentRevision(content),
    );
  }

  private async setHabitLockedUnlocked(
    habitId: string,
    locked: boolean,
    expectedRevision?: string,
  ): Promise<HabitDocument> {
    const documents = await this.readDocumentFiles(
      "habits",
      habitFrontmatterSchema,
    );
    const document = documents.find((entry) => entry.data.id === habitId);
    if (!document) throw new HabitNotFoundError(habitId);
    this.assertRevision(habitId, document.raw, expectedRevision);
    // The target file's own uncommitted edits are never swept into a lock
    // commit. An unrelated dirty file in the Home Repo is not this document's
    // business and does not block the toggle.
    await this.assertPathClean(document.relativePath);
    if (document.data.locked === locked) {
      return {
        ...document.data,
        body: document.body,
        rawMarkdown: document.raw,
        revision: contentRevision(document.raw),
      };
    }
    // Only the `locked` scalar changes: YAML comments, key order and quoting,
    // unknown keys, and every byte of the Markdown body (including leading
    // code-block indentation) are preserved verbatim by the AST edit.
    const content = withLockFlag(document.filePath, document.raw, locked);
    // Validate the ASSEMBLED document before a byte reaches disk or Git: a
    // toggle must never commit a document the next Home Repo read rejects.
    assertAssembledDocument(document.filePath, content, habitFrontmatterSchema);
    await this.transact(
      [{ kind: "write", relativePath: document.relativePath, content }],
      locked
        ? `chore: lock Habit "${document.data.title}" in Home Repo`
        : `chore: unlock Habit "${document.data.title}" in Home Repo`,
    );
    const parsed = parseMarkdownFrontmatter(document.filePath, content);
    return {
      ...document.data,
      locked,
      body: parsed.body,
      rawMarkdown: content,
      revision: contentRevision(content),
    };
  }

  private async setProjectNoteLockedUnlocked(
    projectId: string,
    noteId: string,
    locked: boolean,
    expectedRevision?: string,
  ): Promise<ProjectNoteDocument> {
    const project = await this.requireProject(projectId);
    const notes = await this.listProjectNotes(project);
    const note =
      notes.find((entry) => entry.id === noteId) ??
      notes.find((entry) => entry.relativePath === noteId) ??
      null;
    if (!note) throw new ProjectNoteNotFoundError(projectId, noteId);
    this.assertRevision(`${projectId}/${noteId}`, note.rawMarkdown, expectedRevision);
    // A note's own `relativePath` is relative to its Project folder; Git and the
    // Home Repo write target need the full discovered `projects/<dir>/<note>`
    // path (the folder may have been renamed while keeping its id).
    const projectDirectory =
      (await this.projectDirectoryRelativePath(projectId)) ??
      path.posix.join("projects", projectId);
    const homeRelativePath = path.posix.join(
      projectDirectory,
      note.relativePath,
    );
    await this.assertPathClean(homeRelativePath);
    if (note.locked === locked) return note;

    // A note that has no frontmatter yet gets one clean block prepended; its
    // body bytes are otherwise untouched. A note that already has frontmatter
    // is updated surgically so comments, key order, and formatting survive.
    const content = withLockFlag(note.filePath, note.rawMarkdown, locked);
    // Notes have no Zod document contract of their own, so the assembled bytes
    // are still parsed here: invalid YAML must never reach disk.
    assertAssembledDocument(note.filePath, content);
    await this.transact(
      [{ kind: "write", relativePath: homeRelativePath, content }],
      locked
        ? `chore: lock Project note "${note.title}" in Home Repo`
        : `chore: unlock Project note "${note.title}" in Home Repo`,
    );
    const refreshed = await this.listProjectNotes(project);
    return (
      refreshed.find((entry) => entry.relativePath === note.relativePath) ?? note
    );
  }

  /**
   * Re-binds a Project to another reusable Squad or Solo Agent. The binding
   * document and a freshly generated Solo Squad land in ONE commit, and a
   * failure restores both files so the Project keeps its previous valid binding.
   */
  private async updateProjectBindingUnlocked(
    projectId: string,
    input: UpdateProjectBindingInput,
  ): Promise<ProjectBinding> {
    const project = await this.requireProject(projectId);
    // The binding folder may have been renamed by the user; always write back to
    // the discovered `project.md` instead of assuming `projects/<id>`.
    const projectRelativePath =
      (await this.projectDocumentRelativePath(projectId)) ??
      projectDocumentPath(projectId);
    const projectFilePath = path.join(
      this.path,
      ...projectRelativePath.split("/"),
    );
    const projectRaw =
      project.rawMarkdown ?? (await readFileIfExists(projectFilePath));
    if (projectRaw === null) throw new ProjectNotFoundError(projectId);

    let squadId = project.squad;
    let leader = project.leader;
    let mode = project.mode;
    const writes: DocumentChange[] = [];

    if (input.squadId !== undefined) {
      const squad = await this.findSquad(input.squadId);
      if (!squad) throw new UnknownSquadError(input.squadId);
      if (!(await this.findAgent(squad.leader))) {
        throw new UnknownAgentError(squad.leader);
      }
      for (const memberId of squad.members) {
        if (!(await this.findAgent(memberId))) {
          throw new UnknownAgentError(memberId);
        }
      }
      squadId = squad.id;
      leader = squad.leader;
      mode = squad.members.length > 0 ? "squad" : "solo";
    } else if (input.agentId !== undefined) {
      const agent = await this.findAgent(input.agentId);
      if (!agent) throw new UnknownAgentError(input.agentId);
      leader = agent.id;
      mode = "solo";
      // Only a Kuro-GENERATED, zero-member, exclusive, committed and clean Solo
      // Squad — discovered at its canonical path — may be rewritten in place. A
      // user-created reusable Squad (even one literally named
      // `squad-<projectId>`), a Squad with members, a Squad another Project
      // shares, a renamed generated Squad, and a generated Squad with
      // uncommitted edits all belong to the user: they are never overwritten and
      // never turned into a `400 project_squad_invalid`. A fresh generated Solo
      // Squad is allocated for this binding instead.
      const existingRecord = await this.findSquadRecord(project.squad);
      const reusable =
        existingRecord !== null &&
        (await this.isReusableGeneratedSoloSquad(project, existingRecord));
      if (reusable && existingRecord !== null) {
        squadId = existingRecord.document.id;
        if (existingRecord.document.leader !== agent.id) {
          writes.push({
            kind: "write",
            relativePath: existingRecord.relativePath,
            content: serializeSoloSquadDocument(
              project.name,
              squadId,
              agent.id,
            ),
          });
        }
      } else {
        squadId = await this.allocateGeneratedSoloSquadId(projectId);
        writes.push({
          kind: "write",
          relativePath: squadDocumentPath(squadId),
          content: serializeSoloSquadDocument(
            project.name,
            squadId,
            agent.id,
          ),
        });
      }
    }

    const setupHookUnchanged =
      input.setupHook === undefined ||
      (input.setupHook === null
        ? project.setupHook === undefined
        : project.setupHook === input.setupHook);
    if (
      project.squad !== squadId ||
      project.leader !== leader ||
      project.mode !== mode ||
      !setupHookUnchanged
    ) {
      // Surgical frontmatter update keeps YAML comments, key order, custom keys,
      // and the Markdown body byte-identical.
      const updates: Record<string, string | boolean | null> = {
        squad: squadId,
        leader,
        mode,
      };
      if (input.setupHook !== undefined) updates.setupHook = input.setupHook;
      const content = withFrontmatterValues(
        projectFilePath,
        projectRaw,
        updates,
      );
      assertAssembledDocument(
        projectFilePath,
        content,
        projectFrontmatterSchema,
      );
      writes.push({
        kind: "write",
        relativePath: projectRelativePath,
        content,
      });
    }
    if (writes.length === 0) return project;

    // Uncommitted manual edits to `project.md` (a hand-written `setupHook`, the
    // notes body) are NEVER swept into a rebind commit. The binding mutation is
    // refused before a single byte reaches disk or the index.
    if (
      writes.some((write) => write.relativePath === projectRelativePath)
    ) {
      await this.assertPathClean(projectRelativePath);
    }

    await this.transact(
      writes,
      input.agentId !== undefined
        ? `feat: rebind Project "${project.name}" to Solo Agent ${leader}`
        : input.squadId !== undefined
          ? `feat: rebind Project "${project.name}" to Squad ${squadId}`
          : `feat: update Project "${project.name}" binding`,
    );
    const updated = await this.findProject(projectId);
    if (!updated) throw new ProjectNotFoundError(projectId);
    return updated;
  }

  /**
   * A brand-new Squad id exclusively owned by one Project. `squad-<projectId>`
   * is preferred; when that id is already taken (a reusable Squad, a folder that
   * exists but is not a valid document, or a document committed in `HEAD` whose
   * working-tree file was deleted), a short random suffix keeps the allocation
   * unique without ever touching the taken document.
   */
  private async allocateGeneratedSoloSquadId(
    projectId: string,
  ): Promise<string> {
    const base = generatedSoloSquadId(projectId);
    if (!(await this.squadIdTaken(base))) return base;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const suffix = this.idFactory().replace(/[^\p{L}\p{N}]/gu, "").slice(0, 8);
      const candidate = `${base}-${suffix}`;
      if (candidate !== base && !(await this.squadIdTaken(candidate))) {
        return candidate;
      }
    }
    throw new Error(
      `Could not allocate an exclusive Solo Squad id for Project ${projectId}`,
    );
  }

  private async squadIdTaken(squadId: string): Promise<boolean> {
    if (await this.findSquad(squadId)) return true;
    const relativePath = squadDocumentPath(squadId);
    if (await pathEntryExists(path.join(this.path, relativePath))) return true;
    // A committed document whose working-tree file was deleted still owns its
    // id: regenerating it would resurrect a file the user deliberately removed.
    return (await gitPathsNotInHead(this.path, [relativePath])).length === 0;
  }

  /**
   * True only when a Project's current Squad is Kuro's own disposable generated
   * Solo Squad: explicitly `generated`, zero-member, discovered at the canonical
   * path, exclusive to this Project and the ONLY document with that id, and
   * committed in `HEAD` with no uncommitted edits on disk. Anything else
   * belongs to the user.
   */
  private async isReusableGeneratedSoloSquad(
    project: ProjectBinding,
    record: { document: SquadDefinition; relativePath: string },
  ): Promise<boolean> {
    const { document: squad, relativePath } = record;
    if (squad.generated !== true || squad.members.length > 0) return false;
    // A renamed generated file, or another file squatting on the conventional
    // path, is never rewritten: the caller allocates a fresh unused Solo Squad
    // id and leaves every existing file exactly as it is.
    if (relativePath !== squadDocumentPath(squad.id)) return false;
    // A duplicate id in a second document makes ownership ambiguous.
    const records = await this.squadRecords();
    if (
      records.filter((entry) => entry.document.id === squad.id).length !== 1
    ) {
      return false;
    }
    const projects = await this.listProjects();
    if (
      projects.some(
        (other) => other.id !== project.id && other.squad === squad.id,
      )
    ) {
      return false;
    }
    const [notInHead, changed] = await Promise.all([
      gitPathsNotInHead(this.path, [relativePath]),
      gitPathsChanged(this.path, [relativePath]),
    ]);
    return notInHead.length === 0 && !changed;
  }

  /** Refuses a stale read: the caller's revision must match the bytes on disk. */
  private assertRevision(
    documentId: string,
    raw: string,
    expectedRevision: string | undefined,
  ): void {
    if (expectedRevision === undefined) return;
    const actual = contentRevision(raw);
    if (actual !== expectedRevision) {
      throw new DocumentConflictError(documentId, expectedRevision, actual);
    }
  }

  /** Refuses to touch a document whose own bytes are uncommitted edits. */
  private async assertPathClean(relativePath: string): Promise<void> {
    if (await gitPathsChanged(this.path, [relativePath])) {
      throw new DocumentDirtyError(relativePath);
    }
  }

  /**
   * Deleting must never silently discard an unversioned document: the file has
   * to exist in `HEAD` AND be clean. Anything else is `409 document_dirty`.
   */
  private async assertDeletable(relativePath: string): Promise<void> {
    const [notInHead, changed] = await Promise.all([
      gitPathsNotInHead(this.path, [relativePath]),
      gitPathsChanged(this.path, [relativePath]),
    ]);
    if (notInHead.length > 0 || changed) {
      throw new DocumentDirtyError(relativePath);
    }
  }

  /**
   * Immutable snapshot of one path: its working-tree bytes (or absence), its
   * permission bits, its `assume-unchanged` flag, AND every exact Git index
   * entry. A directory or symlink squatting on the target is refused here,
   * before any byte of any touched path is written.
   */
  private async snapshotPath(relativePath: string): Promise<PathSnapshot> {
    const target = path.join(this.path, relativePath);
    let info;
    try {
      info = await lstat(target);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
      info = null;
    }
    if (info !== null && !info.isFile()) {
      throw new Error(
        `Home Repo write target is not a regular file: ${target}`,
      );
    }
    const [content, index, flags] = await Promise.all([
      info === null ? Promise.resolve(null) : readFile(target, "utf8"),
      gitIndexEntries(this.path, relativePath),
      gitIndexFlags(this.path, relativePath),
    ]);
    return {
      relativePath,
      content,
      mode: info === null ? null : info.mode & 0o777,
      assumeUnchanged: flags.assumeUnchanged,
      index,
    };
  }

  /**
   * Snapshots every path a mutation is about to touch. A path in the middle of
   * a merge conflict has no stage-0 entry; writing it would silently collapse
   * the user's conflict, so the whole mutation is refused BEFORE any disk or
   * index byte is touched.
   */
  private async snapshotPaths(
    relativePaths: readonly string[],
  ): Promise<PathSnapshot[]> {
    const snapshots: PathSnapshot[] = [];
    for (const relativePath of relativePaths) {
      const snapshot = await this.snapshotPath(relativePath);
      if (hasUnmergedEntries(snapshot.index)) {
        throw new DocumentDirtyError(relativePath);
      }
      snapshots.push(snapshot);
    }
    return snapshots;
  }

  /**
   * Restores one path to its snapshotted state: the exact working-tree bytes
   * (or removal of a file that did not exist), the exact permission bits, the
   * `assume-unchanged` flag, and every exact prior index entry (merge-conflict
   * stages included). A user's freshly staged version is never reset to `HEAD`,
   * and an untracked path is forced back out of the index even when the restored
   * bytes differ from both `HEAD` and what the failed mutation staged.
   */
  private async restorePathSnapshot(snapshot: PathSnapshot): Promise<void> {
    const target = path.join(this.path, snapshot.relativePath);
    if (snapshot.content === null) {
      await rm(target, { recursive: true, force: true });
    } else {
      await this.writeHomeRepoFile(snapshot.relativePath, snapshot.content);
      // A temp-file rename creates a fresh inode with the process umask, so an
      // executable document would silently degrade from 0755 to 0644 on
      // rollback. The snapshot's own mode is restored explicitly.
      if (snapshot.mode !== null) await chmod(target, snapshot.mode);
    }
    await gitRestoreIndexEntries(
      this.path,
      snapshot.relativePath,
      snapshot.index,
    );
    if (snapshot.assumeUnchanged) {
      await gitSetAssumeUnchanged(this.path, [snapshot.relativePath]);
    }
  }

  /**
   * Restores every snapshot after a failed mutation and rethrows the original
   * failure with any rollback failures attached, so the real cause survives.
   */
  private async rollbackSnapshots(
    snapshots: readonly PathSnapshot[],
    error: unknown,
  ): Promise<never> {
    const rollbackFailures: unknown[] = [];
    for (const snapshot of snapshots) {
      try {
        await this.restorePathSnapshot(snapshot);
      } catch (rollbackError) {
        rollbackFailures.push(rollbackError);
      }
    }
    if (rollbackFailures.length > 0 && error instanceof Error) {
      (error as Error & { rollbackFailures?: readonly unknown[] }).rollbackFailures =
        rollbackFailures;
    }
    throw error;
  }

  /**
   * The ONE Home Repo mutation transaction: every write, delete, `git add`,
   * `git rm`, and commit path goes through it.
   *
   * Before anything is written, each touched path is snapshotted with BOTH its
   * working-tree bytes (or absence) and its exact Git index entry. Any failure
   * during write, stage, remove, or commit restores both, so a failed mutation
   * leaves the user's working tree and staged index exactly as they were — a
   * pre-existing staged version of a file is preserved verbatim rather than
   * being reset to `HEAD`.
   */
  private async transact(
    changes: readonly DocumentChange[],
    message: string,
  ): Promise<void> {
    if (changes.length === 0) return;
    // Validate every target before a single byte is written, so a symlinked or
    // nested-repository target can never redirect part of the transaction.
    for (const change of changes) {
      await this.assertHomeRepoWriteTarget(
        path.join(this.path, change.relativePath),
      );
    }
    const snapshots = await this.snapshotPaths(
      changes.map((change) => change.relativePath),
    );
    const relativePaths = changes.map((change) => change.relativePath);
    try {
      const writtenPaths: string[] = [];
      const deletedPaths: string[] = [];
      for (const change of changes) {
        if (change.kind === "write") {
          await this.writeHomeRepoFile(change.relativePath, change.content);
          writtenPaths.push(change.relativePath);
        } else {
          deletedPaths.push(change.relativePath);
        }
      }
      if (writtenPaths.length > 0) {
        // `assume-unchanged` makes `git add` skip the working-tree file, which
        // would leave Kuro's write uncommitted and `HEAD` stale. The flag is
        // cleared before staging and restored by the rollback snapshot.
        const hidden = snapshots
          .filter(
            (snapshot) =>
              snapshot.assumeUnchanged &&
              writtenPaths.includes(snapshot.relativePath),
          )
          .map((snapshot) => snapshot.relativePath);
        await gitClearAssumeUnchanged(this.path, hidden);
        await gitAdd(this.path, writtenPaths);
      }
      if (deletedPaths.length > 0) {
        const tracked = new Set(
          await gitTrackedPaths(this.path, deletedPaths),
        );
        for (const relativePath of deletedPaths) {
          if (tracked.has(relativePath)) {
            // `git rm` removes the index entry and the working-tree file
            // together, and refuses a file with local modifications.
            await gitRm(this.path, [relativePath]);
          } else {
            await rm(path.join(this.path, relativePath), { force: true });
          }
        }
      }
      if (await gitPathsChanged(this.path, relativePaths)) {
        await gitCommit(this.path, message, relativePaths);
      }
    } catch (error) {
      // A rollback failure must never be swallowed: the primary failure is still
      // rethrown (so callers keep the real cause), with every failed restore
      // step attached so it is observable instead of silently lost.
      await this.rollbackSnapshots(snapshots, error);
    }
  }

  private async findAgentDocument(
    agentId: string,
  ): Promise<HomeRepoDocumentFile<AgentFrontmatter> | null> {
    const documents = await this.readDocumentFiles(
      "agents",
      agentFrontmatterSchema,
    );
    return documents.find((document) => document.data.id === agentId) ?? null;
  }

  private async findSquadDocument(
    squadId: string,
  ): Promise<HomeRepoDocumentFile<SquadFrontmatter> | null> {
    const documents = await this.readDocumentFiles(
      "squads",
      squadFrontmatterSchema,
    );
    return documents.find((document) => document.data.id === squadId) ?? null;
  }

  private async assertAgentIdAvailable(agentId: string): Promise<void> {
    const existing = await this.findAgentDocument(agentId);
    if (
      existing ||
      (await pathEntryExists(path.join(this.path, agentDocumentPath(agentId))))
    ) {
      throw new AgentExistsError(agentId);
    }
  }

  private async assertSquadIdAvailable(squadId: string): Promise<void> {
    const existing = await this.findSquadDocument(squadId);
    if (
      existing ||
      (await pathEntryExists(path.join(this.path, squadDocumentPath(squadId))))
    ) {
      throw new SquadExistsError(squadId);
    }
  }

  /** A Squad may only reference Agents that exist; the Leader is an Agent too. */
  private async validateSquadAgents(
    leaderId: string,
    memberIds: readonly string[],
  ): Promise<void> {
    if (!(await this.findAgent(leaderId))) {
      throw new UnknownAgentError(leaderId);
    }
    for (const memberId of memberIds) {
      if (!(await this.findAgent(memberId))) {
        throw new UnknownAgentError(memberId);
      }
    }
  }

  private async nextCopyId(sourceId: string, kind: "agent" | "squad"): Promise<string> {
    for (let index = 1; ; index += 1) {
      const suffix = index === 1 ? "-copy" : `-copy-${index}`;
      const candidate = copyDocumentId(sourceId, suffix);
      const taken =
        kind === "agent"
          ? await this.findAgentDocument(candidate)
          : await this.findSquadDocument(candidate);
      if (!taken) return candidate;
    }
  }

  /**
   * Binds a local Git repository to a Squad (or a Solo Agent). Solo is a
   * zero-member Squad (ADR-0006); a non-empty Squad runs in Squad mode and its
   * Leader receives the Commander MCP surface.
   */
  /**
   * Re-binds an existing Project to another Squad or Solo Agent. This is the
   * recovery path a user needs after a limited Squad gets bound to a Project.
   */
  async updateProjectBinding(
    projectId: string,
    input: UpdateProjectBindingInput,
  ): Promise<ProjectBinding> {
    return this.enqueueWrite(() =>
      this.updateProjectBindingUnlocked(projectId, input),
    );
  }

  async registerProject(
    options: RegisterProjectOptions,
  ): Promise<RegisterProjectResult> {
    return this.enqueueWrite(() => this.registerProjectUnlocked(options));
  }

  private async registerProjectUnlocked(
    options: RegisterProjectOptions,
  ): Promise<RegisterProjectResult> {
    const repoPath = await resolveRepositoryPath(options.path);

    // A Project must be a standalone business repository: never the Home Repo
    // itself or a checkout that contains it.
    if (pathsOverlap(repoPath, this.path)) {
      throw new ProjectPathConflictError(repoPath, this.path);
    }
    // The runtime store may never be swallowed by a Project repository: doing
    // so would mix disposable SQLite state into Git-tracked knowledge.
    if (this.stateDbPath !== null && isPathInside(this.stateDbPath, repoPath)) {
      throw new RuntimeStoreIsolationError(
        this.stateDbPath,
        repoPath,
        "registered Project",
      );
    }

    const existing = (await this.listProjects()).find(
      (project) => canonicalPath(project.path) === canonicalPath(repoPath),
    );
    if (existing) {
      const projectPath =
        (await this.projectDocumentRelativePath(existing.id)) ??
        projectDocumentPath(existing.id);
      // A reusable Squad is a user-owned document. A retried registration must
      // never regenerate, overwrite, or delete it: it only commits the Project
      // binding an interrupted attempt may have left behind. The index state is
      // snapshotted first, so a failed repair commit cannot leave the path
      // staged (or half-committed).
      if (isReusableSquadBinding(existing)) {
        const snapshots = await this.snapshotPaths([projectPath]);
        try {
          await this.commitPendingPaths(
            [projectPath],
            `fix: commit the interrupted registration of Project "${existing.name}"`,
          );
        } catch (error) {
          await this.rollbackSnapshots(snapshots, error);
        }
        return { project: existing, created: false };
      }
      // A Squad-bound Project already has a user-owned Squad document: there is
      // nothing Kuro could repair without risking an edit of the user's.
      if (existing.mode !== "solo") return { project: existing, created: false };
      // A crash between the binding writes and their commit leaves the documents
      // on disk but outside Git, so a retried registration repairs the Solo Squad
      // and then commits whatever the interrupted run left behind — both
      // documents in ONE commit, so the binding is never half-committed. The
      // whole repair runs under a snapshot: a failed commit restores the working
      // tree AND the index exactly, never leaving a freshly written Squad file
      // or a staged change behind.
      const squadPath = squadDocumentPath(existing.squad);
      const snapshots = await this.snapshotPaths([projectPath, squadPath]);
      try {
        const { regenerated } = await this.ensureSoloSquad(existing);
        // Both documents already in `HEAD` and untouched means nothing is
        // pending: a `project.md` or `squad-*.md` the user edited by hand is
        // never committed implicitly. A Squad this retry just wrote — or one an
        // interrupted retry regenerated on disk but never committed — is an
        // exception: it is Kuro's own write, so it is committed instead of left
        // dirty.
        await this.commitPendingPaths(
          [projectPath, squadPath],
          `fix: commit the interrupted registration of Project "${existing.name}"`,
          regenerated ? [squadPath] : [],
        );
      } catch (error) {
        await this.rollbackSnapshots(snapshots, error);
      }
      return { project: existing, created: false };
    }

    const projectId = this.idFactory();
    const binding = await this.resolveProjectBinding(options, projectId);
    const registeredAt = this.now().toISOString();
    const projectRelativePath = projectDocumentPath(projectId);
    const projectContent = serializeDocument(
      {
        id: projectId,
        name: options.name,
        path: repoPath,
        squad: binding.squadId,
        leader: binding.leaderId,
        mode: binding.mode,
        ...(options.setupHook ? { setupHook: options.setupHook } : {}),
        registeredAt,
      },
      binding.mode === "squad"
        ? `# ${options.name}\n\nBound to Squad \`${binding.squadName}\` led by \`${binding.leaderName}\` (${binding.leaderId}).\nKuro never writes configuration into this repository.`
        : `# ${options.name}\n\nBound to the Solo Agent \`${binding.leaderName}\` (${binding.leaderId}).\nKuro never writes configuration into this repository.`,
    );
    // A Squad the caller named already exists as a reusable document: it is
    // referenced, never regenerated as this Project's Solo Squad nor deleted on
    // rollback.
    const reusableSquad = options.squadId !== undefined;
    const squadRelativePath =
      binding.mode === "solo" && !reusableSquad
        ? squadDocumentPath(binding.squadId)
        : null;
    const squadContent =
      binding.mode === "solo" && !reusableSquad
        ? serializeSoloSquadDocument(
            options.name,
            binding.squadId,
            binding.leaderId,
          )
        : null;

    // Validate every target before writing either file: a pre-existing symlink
    // inside the Home Repo must never redirect a Project binding outside it.
    const targets = [
      projectRelativePath,
      ...(squadRelativePath ? [squadRelativePath] : []),
    ];
    for (const relativePath of targets) {
      await this.assertHomeRepoWriteTarget(path.join(this.path, relativePath));
    }
    // Only a directory this registration actually creates may be removed again
    // on rollback; a pre-existing one belongs to the user.
    const projectDirectoryPath = path.join(
      this.path,
      path.dirname(projectRelativePath),
    );
    const projectDirectoryExisted = await pathEntryExists(projectDirectoryPath);

    const changes: DocumentChange[] = [
      { kind: "write", relativePath: projectRelativePath, content: projectContent },
      ...(squadRelativePath !== null && squadContent !== null
        ? [
            {
              kind: "write" as const,
              relativePath: squadRelativePath,
              content: squadContent,
            },
          ]
        : []),
    ];
    try {
      await this.transact(
        changes,
        binding.mode === "squad"
          ? `feat: register project "${options.name}" with Squad ${binding.squadId}`
          : `feat: register project "${options.name}" with Solo Agent ${binding.leaderId}`,
      );
    } catch (error) {
      // The transaction restored both documents and their index entries. A
      // directory this registration created has no owner yet, so it is removed
      // too; a pre-existing directory is left exactly as it was.
      if (!projectDirectoryExisted) {
        await ignoreFailure(() =>
          rm(projectDirectoryPath, { recursive: true, force: true }),
        );
      }
      throw error;
    }

    const project = await this.findProject(projectId);
    if (!project) {
      throw new Error(`Project binding was not readable after commit: ${projectId}`);
    }
    return { project, created: true };
  }

  async snapshot(): Promise<HomeReposSnapshot> {
    const [headCommit, habits, agents, squads, projectBindings, discovery] =
      await Promise.all([
        this.headCommit(),
        this.listHabits(),
        this.listAgents(),
        this.listSquads(),
        this.listProjects(),
        this.discoverSkills(),
      ]);
    const projects: ProjectSnapshot[] = await Promise.all(
      projectBindings.map(async (project) => ({
        ...project,
        notes: await this.listProjectNotes(project),
      })),
    );
    return {
      homeRepoPath: this.path,
      headCommit,
      externalSkillsDirs: [...this.externalSkillsDirs],
      externalSkillCount: discovery.externalSkillCount,
      habits,
      skills: discovery.skills,
      agents,
      squads,
      projects,
    };
  }

  /**
   * Stages and commits exactly the paths this call is allowed to touch, then
   * leaves everything else untouched. A candidate is committed when `HEAD` does
   * not mention it yet; a forced path is committed even when `HEAD` does, because
   * the caller just wrote it itself.
   *
   * Shared by `init()` and re-registration so both repair paths agree on what a
   * Kuro commit may contain: an existing user edit to a tracked document is
   * neither a candidate outside `HEAD` nor forced, so it is never swept in.
   */
  private async commitPendingPaths(
    candidatePaths: readonly string[],
    message: string,
    forcedPaths: readonly string[] = [],
  ): Promise<void> {
    const toCommit = [
      ...new Set([
        ...(await gitPathsNotInHead(this.path, candidatePaths)),
        ...forcedPaths,
      ]),
    ];
    const pendingPaths = await existingPaths(this.path, toCommit);
    if (
      pendingPaths.length === 0 ||
      !(await gitPathsChanged(this.path, pendingPaths))
    ) {
      return;
    }
    await gitAdd(this.path, pendingPaths);
    await gitCommit(this.path, message, pendingPaths);
  }

  /**
   * Refuses a committed repository that is not a Kuro Home Repo. Only the
   * explicit `kuro-home.yaml` marker in `HEAD` proves ownership: a business
   * repository may legitimately contain an `agents/` directory of its own.
   */
  private async assertKuroHomeRepoInHead(): Promise<void> {
    const marker = await gitShowFile(this.path, `HEAD:${KURO_HOME_MARKER_PATH}`);
    if (marker !== null && isKuroHomeMarker(marker)) return;
    throw new HomeRepoForeignRepositoryError(this.path);
  }

  /**
   * Refuses a repository without commits that holds anything other than a
   * brand-new `git init`, an interrupted first Kuro boot's marker, and that
   * boot's starter or temp files. A business repository `git init`'d but not yet
   * committed would otherwise be seeded and committed by Kuro.
   *
   * The scan is deliberately raw: the directory walk used for knowledge never
   * enters a nested repository nor follows a symlink, so it would report an
   * unborn repository holding `agents/` as its own nested checkout as empty.
   * Ownership here is decided before a single write, so every entry is
   * inspected and a symlink or nested repository is foreign by definition.
   */
  private async assertInitializableRepository(): Promise<void> {
    const entries = await listRawHomeRepoEntries(this.path);
    if (entries.length === 0) return;
    const marker = await readFileIfExists(
      path.join(this.path, KURO_HOME_MARKER_PATH),
    );
    const hasMarker = marker !== null && isKuroHomeMarker(marker);
    // A boot can crash between writing the marker's temp file and renaming it
    // into place. A valid marker inside that temp file still proves ownership.
    if (!hasMarker && !(await hasValidMarkerTempFile(this.path))) {
      throw new HomeRepoForeignRepositoryError(this.path);
    }
    const starterPaths = new Set(Object.keys(starterFiles()));
    const foreign = entries.some(
      (relativePath) =>
        !starterPaths.has(relativePath) &&
        !isStarterTempFile(relativePath, starterPaths),
    );
    if (foreign) throw new HomeRepoForeignRepositoryError(this.path);
  }

  /**
   * Removes temp files an interrupted atomic write left inside the Home Repo, so
   * recovery never ends on a dirty working tree. Only names `writeHomeRepoFile()`
   * generates are candidates, and only while Git does not track them: a file the
   * user named, a committed file, a symlink, and anything inside Git metadata or
   * a nested repository belong to their owner and are never touched.
   */
  private async removeStaleTempFiles(): Promise<void> {
    const files: string[] = [];
    await walkRegularFiles(this.path, this.path, files);
    const relativePaths = files
      .filter((file) => TEMP_FILE_NAME.test(path.basename(file)))
      .map((file) => path.relative(this.path, file));
    if (relativePaths.length === 0) return;
    // `init()` always initializes the repository before this sweep, so `HEAD`
    // and the index are readable here.
    const tracked = new Set(await gitTrackedPaths(this.path, relativePaths));
    for (const relativePath of relativePaths) {
      if (tracked.has(relativePath)) continue;
      await rm(path.join(this.path, relativePath), { force: true });
    }
  }

  /**
   * Writes one Home Repo file atomically: the content goes to a temp file in the
   * same directory and is renamed onto the target, so an interrupted write can
   * never leave a truncated document behind for the next reader to parse — or
   * for the next `init()` to commit. The dedicated suffix makes leftovers
   * recognizable, and `init()` sweeps them.
   */
  private async writeHomeRepoFile(
    relativePath: string,
    content: string,
  ): Promise<void> {
    const target = path.join(this.path, relativePath);
    await this.assertHomeRepoWriteTarget(target);
    const directory = path.dirname(target);
    await mkdir(directory, { recursive: true });
    const temporary = path.join(
      directory,
      `${path.basename(target)}.${process.pid}.${randomUUID()}${TEMP_FILE_SUFFIX}`,
    );
    try {
      await writeFile(temporary, content, "utf8");
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {
        // A leftover temp file must never mask the original write failure.
      });
      throw error;
    }
  }

  /**
   * Rollback of a failed registration. Every step is best-effort and attempted
   * independently, so a cleanup failure — for example a directory squatting on
   * the Squad document's path — can never mask the write or commit error that
   * caused the rollback.
   */
  /**
   * Resolves the Squad (or Solo Agent) a new Project binding points at, and
   * validates every referenced Agent before a single document is written.
   * Solo keeps the zero-member Squad shape from ADR-0006.
   */
  private async resolveProjectBinding(
    options: RegisterProjectOptions,
    projectId: string,
  ): Promise<{
    mode: "solo" | "squad";
    squadId: string;
    squadName: string;
    leaderId: string;
    leaderName: string;
  }> {
    if (options.squadId) {
      const squad = await this.findSquad(options.squadId);
      if (!squad) throw new UnknownSquadError(options.squadId);
      const leader = await this.findAgent(squad.leader);
      if (!leader) throw new UnknownAgentError(squad.leader);
      for (const memberId of squad.members) {
        if (!(await this.findAgent(memberId))) {
          throw new UnknownAgentError(memberId);
        }
      }
      return {
        mode: squad.members.length > 0 ? "squad" : "solo",
        squadId: squad.id,
        squadName: squad.name,
        leaderId: leader.id,
        leaderName: leader.name,
      };
    }
    const agentId = options.agentId ?? DEFAULT_AGENT_ID;
    const agent = await this.findAgent(agentId);
    if (!agent) throw new UnknownAgentError(agentId);
    return {
      mode: "solo",
      squadId: generatedSoloSquadId(projectId),
      squadName: `${options.name} Solo`,
      leaderId: agent.id,
      leaderName: agent.name,
    };
  }

  /**
   * A Project binding without its zero-member Solo Squad is unusable: a crash
   * between the two registration writes can leave `project.md` on disk without
   * `squad-<id>.md`. The missing Squad is recreated on disk and reported as
   * `regenerated` so the caller can commit it together with the Project document
   * in one commit. A Squad that exists but has members is never overwritten — it
   * may hold the user's own edits — and the binding is reported as invalid
   * instead. A zero-member Squad whose content already equals Kuro's generated
   * Solo Squad is a regeneration an interrupted retry never committed, so it is
   * reported as `regenerated` too; a different content is the user's own edit and
   * is left uncommitted.
   */
  private async ensureSoloSquad(
    project: ProjectBinding,
  ): Promise<{ squadPath: string; regenerated: boolean }> {
    const squadRelativePath = squadDocumentPath(project.squad);
    const expectedContent = serializeSoloSquadDocument(
      project.name,
      project.squad,
      project.leader,
    );
    const squad = await this.findSquad(project.squad);
    if (squad) {
      if (squad.members.length === 0) {
        const onDisk = await readFileIfExists(
          path.join(this.path, squadRelativePath),
        );
        return {
          squadPath: squadRelativePath,
          regenerated: onDisk === expectedContent,
        };
      }
      throw new ProjectSquadInvalidError(
        project.id,
        project.squad,
        squad.members.length,
      );
    }

    await this.assertHomeRepoWriteTarget(
      path.join(this.path, squadRelativePath),
    );
    await this.writeHomeRepoFile(squadRelativePath, expectedContent);
    return { squadPath: squadRelativePath, regenerated: true };
  }

  /**
   * The starter paths whose on-disk content is byte-identical to what this boot
   * generates, excluding the ones it just wrote itself. These are regenerations
   * an interrupted earlier boot left behind uncommitted.
   */
  private async starterPathsMatchingDisk(
    files: Readonly<Record<string, string>>,
    alreadyWritten: readonly string[],
  ): Promise<string[]> {
    const written = new Set(alreadyWritten);
    const regenerated: string[] = [];
    for (const [relativePath, expectedContent] of Object.entries(files)) {
      if (written.has(relativePath)) continue;
      const onDisk = await readFileIfExists(
        path.join(this.path, relativePath),
      );
      if (onDisk === expectedContent) regenerated.push(relativePath);
    }
    return regenerated;
  }

  /**
   * True when a pre-existing seed still parses against its document schema.
   * Only consulted before the first commit, where nothing on disk can be user
   * history yet. The marker is validated as a marker, so an interrupted first
   * boot never commits an invalid ownership proof.
   */
  private async starterFileParses(
    target: string,
    relativePath: string,
  ): Promise<boolean> {
    if (relativePath === KURO_HOME_MARKER_PATH) {
      const marker = await readFileIfExists(target);
      return marker !== null && isKuroHomeMarker(marker);
    }
    const schema = starterSchemaFor(relativePath);
    if (!schema) return true;
    try {
      parseDocument(target, await readFile(target, "utf8"), schema);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Refuses any Home Repo write whose path traverses a symlink or a nested Git
   * repository. `lstat` is used for every existing segment so a pre-existing
   * symlinked subdirectory cannot redirect a write into a business repository,
   * and a nested checkout on the write path is never written into before Git
   * staging even runs.
   */
  private async assertHomeRepoWriteTarget(target: string): Promise<void> {
    const root = path.resolve(this.path);
    const resolvedTarget = path.resolve(target);
    const relative = path.relative(root, resolvedTarget);
    let current = root;
    for (const segment of relative.split(path.sep)) {
      if (segment === "" || segment === ".") continue;
      current = path.join(current, segment);
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if (isErrno(error, "ENOENT")) {
          // The remaining segments do not exist yet, so none of them can hold a
          // nested repository either.
          break;
        }
        throw error;
      }
      if (info.isSymbolicLink()) {
        throw new HomeRepoSymlinkEscapeError(root, target, current);
      }
    }

    const canonicalRoot = canonicalPath(root);
    const canonicalTarget = canonicalPath(target);
    const relativeCanonical = path.relative(canonicalRoot, canonicalTarget);
    if (
      relativeCanonical === "" ||
      relativeCanonical === ".." ||
      relativeCanonical.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativeCanonical)
    ) {
      throw new HomeRepoSymlinkEscapeError(root, target, target);
    }

    // The root is Kuro's own repository; every directory below it must be a plain
    // documentation directory rather than somebody's checkout.
    let directory = root;
    for (const segment of relative.split(path.sep)) {
      if (segment === "" || segment === ".") continue;
      directory = path.join(directory, segment);
      if (directory === resolvedTarget) break;
      if (await pathEntryExists(path.join(directory, ".git"))) {
        throw new HomeRepoNestedInRepositoryError(root, directory);
      }
    }
  }

  private async readDocumentFiles<TFrontmatter>(
    directory: string,
    schema: z.ZodType<TFrontmatter>,
    include: (file: string) => boolean = () => true,
  ): Promise<HomeRepoDocumentFile<TFrontmatter>[]> {
    const root = path.join(this.path, directory);
    const files = (await listMarkdownFiles(root, this.path)).filter(include);
    const documents: HomeRepoDocumentFile<TFrontmatter>[] = [];
    for (const file of files) {
      const raw = await readFile(file, "utf8");
      const { data, body } = parseDocument(file, raw, schema);
      documents.push({
        filePath: file,
        relativePath: path.relative(this.path, file).split(path.sep).join("/"),
        raw,
        data,
        body,
      });
    }
    return documents;
  }
}

interface HomeRepoDocumentFile<TFrontmatter> {
  filePath: string;
  relativePath: string;
  raw: string;
  data: TFrontmatter;
  body: string;
}

/** Committed Project binding document for a Project id. */
function projectDocumentPath(projectId: string): string {
  return path.posix.join("projects", projectId, "project.md");
}

/** Committed Agent document for an Agent id. */
function agentDocumentPath(agentId: string): string {
  return path.posix.join("agents", `${agentId}.md`);
}

/** Committed Squad document for a Squad id. */
function squadDocumentPath(squadId: string): string {
  return path.posix.join("squads", `${squadId}.md`);
}

/**
 * One canonical serialization for a reusable Agent document. Unrecognized
 * frontmatter keys already in the file are carried over verbatim, so an update
 * from the UI never silently drops a user's custom metadata.
 */
function serializeAgentDocument(
  input: AgentInput & { id: string },
  existing: Record<string, unknown> = {},
): string {
  const frontmatter: Record<string, unknown> = { ...existing };
  frontmatter.id = input.id;
  frontmatter.name = input.name;
  frontmatter.role = input.role;
  frontmatter.harness = input.harness;
  frontmatter.skills = [...input.skills];
  frontmatter.permissionMode = input.permissionMode;
  frontmatter.locked = input.locked;
  if (input.model) frontmatter.model = input.model;
  else delete frontmatter.model;
  if (input.args.length > 0) frontmatter.args = [...input.args];
  else delete frontmatter.args;
  // `auto` is the default, so omitting it keeps the document minimal while a
  // re-read still reports `auto`.
  if (input.worktreePreference !== "auto") {
    frontmatter.worktreePreference = input.worktreePreference;
  } else {
    delete frontmatter.worktreePreference;
  }
  return serializeDocument(frontmatter, input.instructions);
}

function toAgentDefinition(
  input: Omit<AgentInput, "instructions"> & { id: string },
  instructions: string,
  rawMarkdown: string,
  revision = contentRevision(rawMarkdown),
): AgentDefinition {
  return {
    id: input.id,
    name: input.name,
    role: input.role,
    harness: input.harness,
    skills: [...input.skills],
    permissionMode: input.permissionMode,
    locked: input.locked,
    ...(input.model ? { model: input.model } : {}),
    args: [...input.args],
    worktreePreference: input.worktreePreference,
    instructions,
    rawMarkdown,
    revision,
  };
}

/** A Squad body is the user's Markdown, or a readable default from metadata. */
function squadBody(input: SquadInput | UpdateSquadInput): string {
  const explicit = input.body?.trim();
  if (explicit) return explicit;
  const description = input.description.trim();
  return `# ${input.name}\n\n${description || "A reusable Squad in the Home Repo."}`;
}

function serializeSquadDocument(
  input: SquadInput & { id: string; body: string },
  existing: Record<string, unknown> = {},
): string {
  const frontmatter: Record<string, unknown> = { ...existing };
  frontmatter.id = input.id;
  frontmatter.name = input.name;
  frontmatter.leader = input.leader;
  frontmatter.members = [...input.members];
  frontmatter.description = input.description;
  return serializeDocument(frontmatter, input.body);
}

function toSquadDefinitionFromDocument(
  document: HomeRepoDocumentFile<SquadFrontmatter>,
): SquadDefinition {
  return {
    ...document.data,
    body: document.body,
    rawMarkdown: document.raw,
    revision: contentRevision(document.raw),
  };
}

function toSquadDefinition(
  input: SquadInput & { id: string; body: string },
  rawMarkdown: string,
): SquadDefinition {
  return {
    id: input.id,
    name: input.name,
    leader: input.leader,
    members: [...input.members],
    description: input.description,
    body: input.body,
    rawMarkdown,
    revision: contentRevision(rawMarkdown),
  };
}

/** The zero-member Squad a Solo Project generates for itself on registration. */
function generatedSoloSquadId(projectId: string): string {
  return `squad-${projectId}`;
}

/** The document name/id contracts both cap a value at 120 characters. */
const MAX_DOCUMENT_NAME_LENGTH = 120;
const MAX_DOCUMENT_ID_LENGTH = 120;

/**
 * Keeps `suffix` and truncates `base` (by code point, never mid-surrogate) so
 * `base + suffix` can never exceed `max` characters.
 */
function truncateForSuffix(
  base: string,
  suffix: string,
  max: number,
): string {
  const room = Math.max(0, max - suffix.length);
  return [...base].slice(0, room).join("");
}

/** `"Review Agent"` -> `"Review Agent Copy"`, always within the name contract. */
function copyAgentName(base: string): string {
  const suffix = " Copy";
  const truncated = truncateForSuffix(
    base,
    suffix,
    MAX_DOCUMENT_NAME_LENGTH,
  ).trimEnd();
  return `${truncated === "" ? "Agent" : truncated}${suffix}`;
}

/**
 * A duplicate's document id (`-copy`, `-copy-2`, …) clamped to the id contract.
 * The base is truncated before the suffix and any trailing hyphen it reveals is
 * trimmed, so the result always satisfies `documentIdSchema`.
 */
function copyDocumentId(base: string, suffix: string): string {
  const truncated = truncateForSuffix(
    base,
    suffix,
    MAX_DOCUMENT_ID_LENGTH,
  ).replace(/-+$/u, "");
  return `${truncated === "" ? "copy" : truncated}${suffix}`;
}

/**
 * True when a Project's Squad is a reusable Home Repo document rather than the
 * zero-member Squad Kuro generates for a Solo binding. Such a Squad belongs to
 * the user: registration and retry never rewrite or delete it.
 */
function isReusableSquadBinding(project: ProjectBinding): boolean {
  return project.squad !== generatedSoloSquadId(project.id);
}

/**
 * The one and only serialization of a Zero-member Solo Squad (ADR-0006).
 * Registration and repair both use it, so a Squad regenerated after a crash is
 * byte-identical to a freshly registered one and can be recognized as Kuro's
 * own write instead of the user's edit. `generated: true` is what marks it as
 * disposable; a hand-authored Squad never carries it.
 */
function serializeSoloSquadDocument(
  projectName: string,
  squadId: string,
  leaderId: string,
): string {
  return serializeDocument(
    {
      id: squadId,
      name: `${projectName} Solo`,
      leader: leaderId,
      members: [],
      description: `Zero-member Solo Squad for Project ${projectName}.`,
      generated: true,
    },
    `# ${projectName} Solo\n\nSolo execution: the Leader acts without subordinate members.`,
  );
}

/** A single skill body is bounded so a huge external file cannot exhaust memory. */
const MAX_SKILL_FILE_BYTES = 1024 * 1024;

/**
 * Discovers Skills in one root: `<root>/<skill>/SKILL.md` (the standard skill
 * layout) and `<root>/<skill>.md`.
 *
 * An external read-only root may legitimately use symlinked skill directories
 * and files (a dotfiles checkout linked into `~/.agents/skills`), so those are
 * followed while nothing is ever written. Canonical realpaths are tracked so a
 * link cycle cannot hang discovery. A Home Repo root is the opposite: it is
 * never allowed to follow a symlink, and every file it reads must canonically
 * live inside the Home Repo.
 */
async function discoverSkillsInRoot(
  root: string,
  origin: SkillDocument["origin"],
  options: {
    containmentRoot?: string;
    visited?: Set<string>;
    /** Writable Daemon paths a followed symlink may never resolve into. */
    forbiddenRoots?: readonly string[];
  } = {},
): Promise<SkillDocument[]> {
  const followSymlinks = origin === "external-readonly";
  const containmentRoot = options.containmentRoot
    ? canonicalPath(options.containmentRoot)
    : null;
  const forbiddenRoots = (options.forbiddenRoots ?? []).map((forbidden) =>
    canonicalPath(forbidden),
  );
  const visited = options.visited ?? new Set<string>();

  if (containmentRoot !== null) {
    // A symlinked `skills/` directory points outside the Home Repo: refuse the
    // whole root rather than reading through it.
    if (!isStrictlyInsideCanonical(root, containmentRoot)) return [];
  }

  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    // An unreadable or vanished external root is not a Mission failure: there
    // are simply no Skills to add from it.
    if (isSkippableFsError(error)) return [];
    throw error;
  }

  const skills: SkillDocument[] = [];
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const candidate = path.join(root, entry.name);
    if (!followSymlinks && entry.isSymbolicLink()) continue;
    let info;
    try {
      // `stat` follows a symlink for an external root; a Home Repo entry must
      // be a real file or directory and is resolved with `lstat` only.
      info = await (followSymlinks ? stat(candidate) : lstat(candidate));
    } catch (error) {
      // A dangling symlink, a vanished entry, or an unreadable one is simply
      // not a Skill; a single broken entry must never abort discovery.
      if (isSkippableFsError(error)) continue;
      throw error;
    }
    if (containmentRoot !== null && !isStrictlyInsideCanonical(candidate, containmentRoot)) {
      continue;
    }
    // A followed external symlink may not point into a path Kuro writes (the
    // Home Repo, the runtime store, or the managed worktree root).
    if (followSymlinks && overlapsAny(candidate, forbiddenRoots)) continue;
    const canonicalCandidate = canonicalPath(candidate);
    if (visited.has(canonicalCandidate)) continue;
    visited.add(canonicalCandidate);

    let filePath: string | null = null;
    let fallbackName = entry.name;
    if (info.isDirectory()) {
      const nested = path.join(candidate, "SKILL.md");
      let nestedInfo;
      try {
        nestedInfo = await (followSymlinks ? stat(nested) : lstat(nested));
      } catch (error) {
        if (isSkippableFsError(error)) continue;
        throw error;
      }
      if (!nestedInfo.isFile()) continue;
      if (
        containmentRoot !== null &&
        !isStrictlyInsideCanonical(nested, containmentRoot)
      ) {
        continue;
      }
      if (followSymlinks && overlapsAny(nested, forbiddenRoots)) continue;
      const canonicalFile = canonicalPath(nested);
      if (visited.has(canonicalFile)) continue;
      visited.add(canonicalFile);
      filePath = nested;
    } else if (info.isFile() && entry.name.endsWith(".md")) {
      filePath = candidate;
      fallbackName = entry.name.slice(0, -3);
    } else {
      continue;
    }

    let fileInfo;
    try {
      fileInfo = await (followSymlinks ? stat(filePath) : lstat(filePath));
    } catch (error) {
      if (isSkippableFsError(error)) continue;
      throw error;
    }
    if (!fileInfo.isFile() || fileInfo.size > MAX_SKILL_FILE_BYTES) continue;

    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      // A file that vanishes between `stat` and `read`, or that the Daemon
      // cannot read, is skipped: one unreadable Skill must not abort a Mission.
      if (isSkippableFsError(error)) continue;
      throw error;
    }
    let parsed: { data: Record<string, unknown>; body: string };
    try {
      parsed = parseMarkdownFrontmatter(filePath, raw);
    } catch {
      // An external file with executable or malformed frontmatter is never
      // rendered by Kuro; it is skipped rather than failing discovery.
      continue;
    }
    const name = nonEmptyString(parsed.data.name) ?? fallbackName;
    const description =
      nonEmptyString(parsed.data.description) ?? firstParagraph(parsed.body);
    skills.push({
      id: slugifyDocumentId(name),
      name,
      description,
      origin,
      filePath,
      relativePath: path.relative(root, filePath).split(path.sep).join("/"),
      sourceRoot: root,
      body: parsed.body,
      rawMarkdown: raw,
      overridesExternal: false,
      overriddenExternalPaths: [],
    });
  }
  return skills;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function firstHeading(body: string): string | null {
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("# ")) return trimmed.slice(2).trim() || null;
  }
  return null;
}

function firstParagraph(body: string): string {
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---") continue;
    return trimmed.length > 300 ? `${trimmed.slice(0, 297)}...` : trimmed;
  }
  return "";
}

function uniqueId(base: string, used: Set<string>): string {
  let candidate = base;
  let index = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${index}`;
    index += 1;
  }
  used.add(candidate);
  return candidate;
}

async function fileModifiedAt(filePath: string): Promise<string | null> {
  try {
    return (await lstat(filePath)).mtime.toISOString();
  } catch {
    return null;
  }
}

/** True for a real directory: a symlink is never a Home Repo container. */
async function isRealDirectory(target: string): Promise<boolean> {
  try {
    return (await lstat(target)).isDirectory();
  } catch {
    return false;
  }
}

/** True for a real regular file: a symlink is never a Home Repo document. */
async function isRealFile(target: string): Promise<boolean> {
  try {
    return (await lstat(target)).isFile();
  } catch {
    return false;
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function resolveRepositoryPath(projectPath: string): Promise<string> {
  try {
    const topLevel = await gitTopLevel(path.resolve(projectPath));
    return path.resolve(topLevel);
  } catch {
    throw new ProjectPathNotRepositoryError(projectPath);
  }
}

/** True when either path equals or contains the other after canonicalization. */
function pathsOverlap(candidate: string, other: string): boolean {
  return (
    canonicalPath(candidate) === canonicalPath(other) ||
    isPathInside(candidate, other) ||
    isPathInside(other, candidate)
  );
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

/**
 * Filesystem failures that mean "this entry is not readable knowledge" rather
 * than "the Daemon is broken". Discovery skips them instead of aborting a
 * Mission because one external Skill file is unreadable or vanished.
 */
function isSkippableFsError(error: unknown): boolean {
  return (
    isErrno(error, "ENOENT") ||
    isErrno(error, "EACCES") ||
    isErrno(error, "EPERM") ||
    isErrno(error, "ENOTDIR") ||
    isErrno(error, "EISDIR") ||
    isErrno(error, "ELOOP")
  );
}

/** True when `candidate` equals, contains, or lives inside any forbidden path. */
function overlapsAny(
  candidate: string,
  forbiddenPaths: readonly string[],
): boolean {
  return forbiddenPaths.some((forbidden) => pathsOverlap(candidate, forbidden));
}

/** Runs a best-effort cleanup step whose failure must not mask another error. */
async function ignoreFailure(step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch {
    // Best effort: the error that caused the rollback is the one that matters.
  }
}

/** Document schema for a starter seed path, or `null` for plain files. */
function starterSchemaFor(relativePath: string): z.ZodType | null {
  const [directory] = relativePath.split("/");
  switch (directory) {
    case "habits":
      return habitFrontmatterSchema;
    case "agents":
      return agentFrontmatterSchema;
    case "squads":
      return squadFrontmatterSchema;
    case "projects":
      return projectFrontmatterSchema;
    default:
      return null;
  }
}

/**
 * Markdown files under `root`, restricted to real files that canonically live
 * inside `homeRoot`. Dirent-based recursion never follows a symlinked
 * directory, and the canonical check refuses a file whose own path escapes the
 * Home Repo, so a symlink planted under `skills/` or a Project folder can never
 * leak an outside file into a rendered document.
 */
async function listMarkdownFiles(
  root: string,
  homeRoot: string,
): Promise<string[]> {
  if (!(await isRealDirectory(root))) return [];
  const canonicalHome = canonicalPath(homeRoot);
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    if (!entry.name.endsWith(".md")) continue;
    const file = path.join(entry.parentPath, entry.name);
    if (!isStrictlyInsideCanonical(file, canonicalHome)) continue;
    files.push(file);
  }
  return files.sort();
}

/** True for a real regular file; a symlink is never a Home Repo document. */
async function fileExists(target: string): Promise<boolean> {
  return isRealFile(target);
}

/**
 * True when `candidate` canonically lives strictly below `canonicalRoot`.
 * Both sides are canonicalized, so a symlinked ancestor cannot smuggle a path
 * across the boundary.
 */
function isStrictlyInsideCanonical(
  candidate: string,
  canonicalRoot: string,
): boolean {
  const relative = path.relative(canonicalRoot, canonicalPath(candidate));
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** File contents, or `null` when the file does not exist. */
async function readFileIfExists(target: string): Promise<string | null> {
  try {
    return await readFile(target, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
}

/** True when `relativePath` is a Kuro temp file named after a starter path. */
function isStarterTempFile(
  relativePath: string,
  starterPaths: ReadonlySet<string>,
): boolean {
  const directory = path.posix.dirname(relativePath);
  const match = TEMP_FILE_NAME.exec(path.posix.basename(relativePath));
  const base = match?.[1];
  if (!base) return false;
  const starterRelativePath = directory === "." ? base : `${directory}/${base}`;
  return starterPaths.has(starterRelativePath);
}

/**
 * True when the root holds a marker temp file whose content is a valid Kuro
 * marker: a first boot that crashed between writing the marker's temp file and
 * renaming it into place still proves ownership of the repository.
 */
async function hasValidMarkerTempFile(root: string): Promise<boolean> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
  for (const name of names) {
    if (TEMP_FILE_NAME.exec(name)?.[1] !== KURO_HOME_MARKER_PATH) continue;
    const content = await readFileIfExists(path.join(root, name));
    if (content !== null && isKuroHomeMarker(content)) return true;
  }
  return false;
}

/**
 * Every entry under `root` except the root `.git` itself, relative to `root`.
 * Nothing is skipped or followed: a symlink anywhere and a nested repository
 * anywhere make the directory foreign, so the caller can refuse to adopt it.
 */
async function listRawHomeRepoEntries(root: string): Promise<string[]> {
  const entries: string[] = [];
  await walkRawEntries(root, root, entries);
  return entries.sort();
}

async function walkRawEntries(
  root: string,
  directory: string,
  into: string[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isErrno(error, "ENOENT")) return;
    throw error;
  }
  if (
    directory !== root &&
    entries.some((entry) => entry.name === ".git")
  ) {
    throw new HomeRepoForeignRepositoryError(root);
  }
  for (const entry of entries) {
    if (directory === root && entry.name === ".git") continue;
    const target = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new HomeRepoForeignRepositoryError(root);
    }
    if (entry.isDirectory()) {
      await walkRawEntries(root, target, into);
      continue;
    }
    into.push(path.relative(root, target));
  }
}

/** True when `target` exists at all, whatever its type. */
async function pathEntryExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}

/**
 * Regular files under `root`, relative to it and sorted. Git metadata and nested
 * repositories are never entered: their contents belong to their own owner, so
 * Kuro neither inspects nor stages nor deletes anything inside them.
 */
async function walkRegularFiles(
  root: string,
  directory: string,
  into: string[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isErrno(error, "ENOENT")) return;
    throw error;
  }
  if (directory !== root && entries.some((entry) => entry.name === ".git")) {
    return;
  }
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await walkRegularFiles(root, target, into);
      continue;
    }
    // A symlink is reported as neither a file nor a directory: it is left to
    // its owner instead of being followed out of the Home Repo.
    if (entry.isFile()) into.push(target);
  }
}

/**
 * Keeps only the relative paths that still exist on disk, so a document deleted
 * from the Home Repo is never staged by a repair commit (Git would refuse a
 * pathspec that matches no file).
 */
async function existingPaths(
  root: string,
  relativePaths: readonly string[],
): Promise<string[]> {
  const results = await Promise.all(
    relativePaths.map(async (relativePath) =>
      (await fileExists(path.join(root, relativePath))) ? relativePath : null,
    ),
  );
  return results.filter((relativePath): relativePath is string =>
    relativePath !== null,
  );
}
