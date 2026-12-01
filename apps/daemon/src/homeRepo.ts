import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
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
  projectFrontmatterSchema,
  slugifyDocumentId,
  squadFrontmatterSchema,
} from "@kuro/core";
import type {
  AgentDefinition,
  AgentFrontmatter,
  AgentInput,
  DuplicateAgentInput,
  HabitDocument,
  HarnessId,
  HomeReposSnapshot,
  ProjectBinding,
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
import { parseDocument, parseMarkdownFrontmatter, serializeDocument } from "./documents.ts";
import {
  gitAdd,
  gitCommit,
  gitEnclosingRepository,
  gitHead,
  gitInit,
  gitPathInHistory,
  gitPathsChanged,
  gitPathsNotInHead,
  gitResetPaths,
  gitRm,
  gitShowFile,
  gitTopLevel,
  gitTrackedPaths,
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

/** Cross-process mutation lock, kept inside `.git/` so it is never tracked. */
const PROCESS_LOCK_FILE = "kuro-home.lock";
const PROCESS_LOCK_TIMEOUT_MS = 15_000;
const PROCESS_LOCK_INITIAL_BACKOFF_MS = 10;
const PROCESS_LOCK_MAX_BACKOFF_MS = 200;
/** A lock older than this is reclaimed even if its PID still looks alive. */
const PROCESS_LOCK_STALE_MS = 2 * 60 * 1000;
/**
 * A lock file whose owner metadata is still empty is being written right now
 * (`open(...,"wx")` then `writeFile`). It is only treated as abandoned once it
 * has stayed unreadable for this grace, so two Daemons cannot both win a
 * freshly created lock.
 */
const PROCESS_LOCK_UNREADABLE_GRACE_MS = 5_000;

/** One path's bytes before a mutation, or `null` when it did not exist. */
interface FileSnapshot {
  relativePath: string;
  content: string | null;
}

/**
 * Deterministic document revision: sha256 of the exact file bytes. Any edit
 * changes it, so `expectedRevision` detects a stale read without keeping a
 * second piece of metadata in sync.
 */
function contentRevision(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

/**
 * Updates only the `locked` scalar inside a document's YAML frontmatter.
 *
 * The rest of the frontmatter (including YAML comments and unknown keys) and
 * every byte of the Markdown body are preserved verbatim: re-serializing the
 * document would drop comments and re-indent fenced code. A document without
 * frontmatter gets a clean `locked` block prepended.
 */
function withLockFlag(raw: string, locked: boolean): string {
  const lines = raw.split("\n");
  const opener = lines[0]?.replace(/\r$/, "");
  if (opener !== "---" && opener !== "---yaml") {
    return `---\nlocked: ${locked}\n---\n\n${raw}`;
  }
  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.replace(/\r$/, "") === "---") {
      closing = index;
      break;
    }
  }
  if (closing === -1) {
    // Malformed (unterminated) frontmatter: close it before the body so the
    // update cannot swallow the whole document.
    return `---\nlocked: ${locked}\n---\n\n${lines.slice(1).join("\n")}`;
  }
  for (let index = 1; index < closing; index += 1) {
    const line = lines[index] ?? "";
    const match = /^locked:(\s*)([^#]*?)(\s*#.*)?\s*$/.exec(line.replace(/\r$/, ""));
    if (!match) continue;
    const comment = match[3] ?? "";
    lines[index] = `locked:${match[1]}${locked}${comment}`;
    return lines.join("\n");
  }
  lines.splice(closing, 0, `locked: ${locked}`);
  return lines.join("\n");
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
 * The target document has uncommitted edits on disk. Committing a lock toggle
 * would sweep those manual edits into Kuro's commit, so the toggle is refused
 * and the working tree is left exactly as the user wrote it.
 */
export class DocumentDirtyError extends Error {
  readonly relativePath: string;

  constructor(relativePath: string) {
    super(
      `Document ${relativePath} has uncommitted changes on disk; commit or revert them before changing its lock`,
    );
    this.name = "DocumentDirtyError";
    this.relativePath = relativePath;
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
}

export interface HomeRepoInitOptions {
  /** Locally usable Harnesses used to pick starter Agent bindings. */
  availableHarnesses?: readonly HarnessId[];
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
  }

  /**
   * A read-only Skill root must be disjoint from every path Kuro writes. If it
   * equals, encloses, or is enclosed by the Home Repo — or encloses the runtime
   * store or the managed worktree root — discovery could scan files that a
   * later mutation deletes or rewrites.
   */
  private assertExternalSkillRootsSafe(): void {
    for (const directory of this.externalSkillsDirs) {
      const canonicalDir = canonicalPath(directory);
      const canonicalHome = canonicalPath(this.path);
      if (
        canonicalDir === canonicalHome ||
        isPathInside(canonicalDir, canonicalHome) ||
        isPathInside(canonicalHome, canonicalDir)
      ) {
        throw new ExternalSkillsPathConflictError(
          directory,
          this.path,
          "equals, encloses, or is enclosed by the Home Repo",
        );
      }
      for (const [writablePath, description] of [
        [this.stateDbPath, "encloses the runtime store"],
        [this.worktreesRoot, "encloses the managed worktree root"],
      ] as const) {
        if (writablePath === null) continue;
        const canonicalWritable = canonicalPath(writablePath);
        if (
          canonicalDir === canonicalWritable ||
          isPathInside(canonicalWritable, canonicalDir)
        ) {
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
   * Cross-process mutual exclusion through a lock file inside `.git/`, so it is
   * never part of the working tree, never staged, and never committed. A lock
   * left by a killed process is reclaimed once its PID is gone or it is older
   * than the stale bound; acquisition is bounded and every failure path releases
   * the lock it owns.
   */
  private async withProcessLock<T>(operation: () => Promise<T>): Promise<T> {
    const release = await this.acquireProcessLock();
    try {
      return await operation();
    } finally {
      await release();
    }
  }

  private async acquireProcessLock(): Promise<() => Promise<void>> {
    const gitDirectory = path.join(this.path, ".git");
    if (!(await isRealDirectory(gitDirectory))) {
      // Not a repository (yet): there is no shared index to protect and no
      // `.git/` to hold a lock file, so the in-process queue is sufficient.
      return async () => {};
    }
    const lockPath = path.join(gitDirectory, PROCESS_LOCK_FILE);
    const deadline = Date.now() + PROCESS_LOCK_TIMEOUT_MS;
    let delay = PROCESS_LOCK_INITIAL_BACKOFF_MS;
    for (;;) {
      try {
        const handle = await open(lockPath, "wx");
        try {
          await handle.writeFile(
            JSON.stringify({
              pid: process.pid,
              createdAt: new Date().toISOString(),
            }),
            "utf8",
          );
        } finally {
          await handle.close();
        }
        return async () => {
          await ignoreFailure(() => unlink(lockPath));
        };
      } catch (error) {
        if (!isErrno(error, "EEXIST")) throw error;
        await this.reclaimStaleProcessLock(lockPath);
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

  /** Removes a lock whose owner is demonstrably gone or far too old. */
  private async reclaimStaleProcessLock(lockPath: string): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(lockPath, "utf8");
    } catch {
      return;
    }
    let owner: { pid?: unknown } | null = null;
    try {
      const parsed: unknown = JSON.parse(raw);
      owner =
        typeof parsed === "object" && parsed !== null
          ? (parsed as { pid?: unknown })
          : null;
    } catch {
      owner = null;
    }
    if (owner === null) {
      // Metadata not written yet (or corrupt): only a lock that has stayed
      // unreadable past the grace period is reclaimed.
      if (await isLockFileOlderThan(lockPath, PROCESS_LOCK_UNREADABLE_GRACE_MS)) {
        await ignoreFailure(() => unlink(lockPath));
      }
      return;
    }
    const pid = typeof owner.pid === "number" ? owner.pid : null;
    const stale =
      pid === null || !isProcessAlive(pid) || (await isLockFileTooOld(lockPath));
    if (!stale) return;
    await ignoreFailure(() => unlink(lockPath));
  }

  async init(options: HomeRepoInitOptions = {}): Promise<void> {
    // A misconfigured read-only root could make Skill discovery read inside the
    // Home Repo (or the runtime store) and then be mutated by a later write.
    this.assertExternalSkillRootsSafe();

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

    const hadHead = (await gitHead(this.path)) !== null;
    if (enclosing !== null) {
      // The root of an existing repository is adopted only when it proves it is
      // Kuro's own repository: a committed repository must carry the marker in
      // `HEAD`, and one without commits must still be provably empty or an
      // interrupted first Kuro boot. Anything else is a business repository and
      // is refused before a starter file or a temp file is written into it.
      if (hadHead) {
        await this.assertKuroHomeRepoInHead();
      } else {
        await this.assertInitializableRepository();
      }
    }
    // A crashed rename can leave a temp file behind. It is never knowledge, so
    // it is removed before the repair commit so recovery ends on a clean tree.
    await this.removeStaleTempFiles(enclosing !== null);

    const files = starterFiles({
      availableHarnesses: options.availableHarnesses,
    });
    const allStarterPaths = Object.keys(files);

    // Validate every pending target before any write so a symlinked seed
    // directory can never redirect a partial Home Repo seed into a business
    // repository. Before the first commit an existing seed that no longer parses
    // is treated as pending too: an interrupted first boot can leave a truncated
    // document on disk, which must be repaired rather than committed broken.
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

    if (enclosing === null) {
      await gitInit(this.path);
    }

    const written: string[] = [];
    for (const { relativePath, content } of pending) {
      await this.writeHomeRepoFile(relativePath, content);
      written.push(relativePath);
    }

    // A boot interrupted between regenerating a starter file and committing it
    // leaves the file on disk with exactly Kuro's generated content while `HEAD`
    // still records an older version (or a tracked customisation). Such a file
    // is Kuro's own write and must end committed. A file the user edited by hand
    // differs from the generated content, so it is never forced and stays
    // uncommitted for review.
    const regenerated = await this.starterPathsMatchingDisk(files, written);

    // A boot interrupted before its first commit can leave the seeds on disk
    // with no HEAD; commit every starter path then so `init()` always ends on a
    // clean initial commit. Once a HEAD exists, only the starter paths this boot
    // wrote or regenerated, and those an earlier interrupted boot left outside
    // HEAD, are staged: a tracked seed the user has since edited stays
    // uncommitted.
    await this.commitPendingPaths(
      hadHead ? [...new Set([...written, ...allStarterPaths])] : allStarterPaths,
      hadHead
        ? "chore: add missing starter Home Repo assets"
        : "chore: initialize Kuro Home Repo",
      // Seeding this boot rewrote or regenerated these files, so they are Kuro's
      // own writes even when `HEAD` already mentions them: a starter deleted from
      // the working tree and regenerated must end committed, not dirty.
      [...new Set([...written, ...regenerated])],
    );

    // Pre-existing user changes are never committed implicitly: only the seed
    // files above are staged, so a dirty Home Repo keeps the user's work intact.
  }

  async headCommit(): Promise<string | null> {
    return gitHead(this.path);
  }

  async listHabits(): Promise<HabitDocument[]> {
    const documents = await this.readDocumentFiles(
      "habits",
      habitFrontmatterSchema,
    );
    return documents.map(({ data, body, raw }) => ({
      ...data,
      body,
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
    const documents = await this.readDocumentFiles(
      "squads",
      squadFrontmatterSchema,
    );
    return documents.map(({ data, body, raw }) => ({
      ...data,
      body,
      rawMarkdown: raw,
      revision: contentRevision(raw),
    }));
  }

  async listProjects(): Promise<ProjectBinding[]> {
    // A Project binding is only ever `projects/<id>/project.md`. Walking the
    // tree recursively would also pick up `projects/<id>/notes/project.md` and
    // turn a human note into a second Project with the same id.
    const root = path.join(this.path, "projects");
    if (!(await isRealDirectory(root))) return [];
    const entries = await readdir(root, { withFileTypes: true });
    const documents: HomeRepoDocumentFile<z.infer<typeof projectFrontmatterSchema>>[] =
      [];
    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      // A symlinked Project folder is never followed: it could point anywhere.
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const file = path.join(root, entry.name, "project.md");
      if (!(await isRealFile(file))) continue;
      const raw = await readFile(file, "utf8");
      const { data, body } = parseDocument(file, raw, projectFrontmatterSchema);
      documents.push({
        filePath: file,
        relativePath: path.relative(this.path, file).split(path.sep).join("/"),
        raw,
        data,
        body,
      });
    }
    return documents.map(({ data, body, raw }) => ({
      ...data,
      body,
      rawMarkdown: raw,
    }));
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
    // Canonical realpaths already read, so two roots linked to one directory
    // (or a symlink cycle) can never make discovery loop or duplicate a Skill.
    const visited = new Set<string>();
    for (const directory of this.externalSkillsDirs) {
      external.push(
        ...(await discoverSkillsInRoot(directory, "external-readonly", {
          visited,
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
    // `a-b`), so ids are made unique after the merge rather than per root.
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
    const root = path.join(this.path, "projects", project.id);
    const files = await listMarkdownFiles(root, this.path);
    const notes: ProjectNoteDocument[] = [];
    for (const file of files) {
      if (path.relative(root, file) === "project.md") continue;
      const raw = await readFile(file, "utf8");
      let parsed: { data: Record<string, unknown>; body: string };
      try {
        parsed = parseMarkdownFrontmatter(file, raw);
      } catch {
        // A note with executable or malformed frontmatter is not knowledge
        // Kuro can render; it is skipped instead of poisoning the snapshot.
        continue;
      }
      const relativePath = path.relative(root, file);
      const fallbackTitle = path.basename(file, ".md");
      const title =
        nonEmptyString(parsed.data.title) ??
        firstHeading(parsed.body) ??
        fallbackTitle;
      const updatedAt = await fileModifiedAt(file);
      notes.push({
        id: relativePath.replace(/\.md$/, ""),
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
    const squads = await this.listSquads();
    return squads.find((squad) => squad.id === squadId) ?? null;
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

  private async createAgentUnlocked(input: AgentInput): Promise<AgentDefinition> {
    const agentId = input.id ?? slugifyDocumentId(input.name);
    await this.assertAgentIdAvailable(agentId);
    const instructions = input.instructions.trim();
    const content = serializeAgentDocument({ ...input, id: agentId });
    const relativePath = agentDocumentPath(agentId);
    // A create failure must leave no half-created document and no staged path:
    // a retry then sees a clean Home Repo instead of a false `agent_exists`.
    const snapshot = await this.snapshotPath(relativePath);
    try {
      await this.writeHomeRepoFile(relativePath, content);
      await this.commitDocument(
        relativePath,
        `feat: add Agent "${input.name}" to Home Repo`,
      );
    } catch (error) {
      await this.rollbackSnapshot(snapshot);
      throw error;
    }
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
      const snapshot = await this.snapshotPath(document.relativePath);
      try {
        await this.writeHomeRepoFile(document.relativePath, content);
        await this.commitDocument(
          document.relativePath,
          `feat: update Agent "${input.name}" in Home Repo`,
        );
      } catch (error) {
        // Restore the previous bytes and drop the staged path so the document
        // the user had is exactly the document that survives the failure.
        await this.rollbackSnapshot(snapshot);
        throw error;
      }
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
    const name = input.name ?? `${source.data.name} Copy`;
    const content = serializeAgentDocument({
      ...source.data,
      id: agentId,
      name,
      instructions: source.body,
    });
    const relativePath = agentDocumentPath(agentId);
    const snapshot = await this.snapshotPath(relativePath);
    try {
      await this.writeHomeRepoFile(relativePath, content);
      await this.commitDocument(
        relativePath,
        `feat: duplicate Agent "${source.data.name}" as "${name}" in Home Repo`,
      );
    } catch (error) {
      await this.rollbackSnapshot(snapshot);
      throw error;
    }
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

    // A failed `git rm`/commit restores the deleted file so a retry finds the
    // Agent again instead of a false 404.
    const snapshot = await this.snapshotPath(document.relativePath);
    try {
      await this.deleteDocument(
        document.relativePath,
        `feat: remove Agent "${document.data.name}" from Home Repo`,
      );
    } catch (error) {
      await this.rollbackSnapshot(snapshot);
      throw error;
    }
  }

  private async createSquadUnlocked(input: SquadInput): Promise<SquadDefinition> {
    const squadId = input.id ?? slugifyDocumentId(input.name);
    await this.assertSquadIdAvailable(squadId);
    await this.validateSquadAgents(input.leader, input.members);
    const body = squadBody(input);
    const content = serializeSquadDocument({ ...input, id: squadId, body });
    const relativePath = squadDocumentPath(squadId);
    const snapshot = await this.snapshotPath(relativePath);
    try {
      await this.writeHomeRepoFile(relativePath, content);
      await this.commitDocument(
        relativePath,
        `feat: add Squad "${input.name}" to Home Repo`,
      );
    } catch (error) {
      await this.rollbackSnapshot(snapshot);
      throw error;
    }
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
    const content = serializeSquadDocument(
      { ...input, id: squadId, body },
      existing,
    );

    // A Squad bound to one or more Projects keeps those bindings coherent:
    // the Leader and the Solo/Squad mode are written into every bound
    // `project.md` in the SAME commit, so a Project can never point at a Squad
    // whose shape contradicts it.
    const mode = input.members.length > 0 ? "squad" : "solo";
    const writes: { relativePath: string; content: string }[] = [];
    if (content !== document.raw) {
      writes.push({ relativePath: document.relativePath, content });
    }
    for (const project of await this.listProjects()) {
      if (project.squad !== squadId) continue;
      if (project.leader === input.leader && project.mode === mode) continue;
      const projectRelativePath = projectDocumentPath(project.id);
      const projectRaw =
        project.rawMarkdown ??
        (await readFileIfExists(path.join(this.path, projectRelativePath)));
      if (projectRaw === null) continue;
      const parsed = parseMarkdownFrontmatter(
        path.join(this.path, projectRelativePath),
        projectRaw,
      );
      writes.push({
        relativePath: projectRelativePath,
        content: serializeDocument(
          { ...parsed.data, leader: input.leader, mode },
          parsed.body,
        ),
      });
    }

    if (writes.length > 0) {
      await this.writeManyAndCommit(
        writes,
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
    const snapshot = await this.snapshotPath(document.relativePath);
    try {
      await this.deleteDocument(
        document.relativePath,
        `feat: remove Squad "${document.data.name}" from Home Repo`,
      );
    } catch (error) {
      await this.rollbackSnapshot(snapshot);
      throw error;
    }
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
    // Only the `locked` scalar changes: YAML comments, unknown keys, and every
    // byte of the Markdown body (including leading code-block indentation) are
    // preserved verbatim instead of being re-serialized.
    const content = withLockFlag(document.raw, locked);
    const snapshot = await this.snapshotPath(document.relativePath);
    try {
      await this.writeHomeRepoFile(document.relativePath, content);
      await this.commitDocument(
        document.relativePath,
        locked
          ? `chore: lock Habit "${document.data.title}" in Home Repo`
          : `chore: unlock Habit "${document.data.title}" in Home Repo`,
      );
    } catch (error) {
      await this.rollbackSnapshot(snapshot);
      throw error;
    }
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
    // Home Repo write target need the full `projects/<id>/<note>` path.
    const homeRelativePath = path.posix.join(
      "projects",
      projectId,
      note.relativePath,
    );
    await this.assertPathClean(homeRelativePath);
    if (note.locked === locked) return note;

    // A note that has no frontmatter yet gets one clean block prepended; its
    // body bytes are otherwise untouched. A note that already has frontmatter
    // is updated surgically so comments and formatting survive.
    const content = withLockFlag(note.rawMarkdown, locked);
    const snapshot = await this.snapshotPath(homeRelativePath);
    try {
      await this.writeHomeRepoFile(homeRelativePath, content);
      await this.commitDocument(
        homeRelativePath,
        locked
          ? `chore: lock Project note "${note.title}" in Home Repo`
          : `chore: unlock Project note "${note.title}" in Home Repo`,
      );
    } catch (error) {
      await this.rollbackSnapshot(snapshot);
      throw error;
    }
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
    const projectRelativePath = projectDocumentPath(projectId);
    const projectRaw =
      project.rawMarkdown ??
      (await readFileIfExists(path.join(this.path, projectRelativePath)));
    if (projectRaw === null) throw new ProjectNotFoundError(projectId);

    let squadId = project.squad;
    let leader = project.leader;
    let mode = project.mode;
    const writes: { relativePath: string; content: string }[] = [];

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
      squadId = generatedSoloSquadId(projectId);
      leader = agent.id;
      mode = "solo";
      const existingSquad = await this.findSquad(squadId);
      if (existingSquad && existingSquad.members.length > 0) {
        throw new ProjectSquadInvalidError(
          projectId,
          squadId,
          existingSquad.members.length,
        );
      }
      if (!existingSquad || existingSquad.leader !== agent.id) {
        writes.push({
          relativePath: squadDocumentPath(squadId),
          content: serializeSoloSquadDocument(
            project.name,
            squadId,
            agent.id,
          ),
        });
      }
    }

    const parsed = parseMarkdownFrontmatter(
      path.join(this.path, projectRelativePath),
      projectRaw,
    );
    const frontmatter: Record<string, unknown> = {
      ...parsed.data,
      squad: squadId,
      leader,
      mode,
    };
    if (input.setupHook === null) {
      delete frontmatter.setupHook;
    } else if (input.setupHook !== undefined) {
      frontmatter.setupHook = input.setupHook;
    }
    const content = serializeDocument(frontmatter, parsed.body);
    if (content !== projectRaw) {
      writes.push({ relativePath: projectRelativePath, content });
    }
    if (writes.length === 0) return project;

    await this.writeManyAndCommit(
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

  /** Immutable snapshot of one path's bytes, or `null` when it is absent. */
  private async snapshotPath(relativePath: string): Promise<FileSnapshot> {
    return {
      relativePath,
      content: await readFileIfExists(path.join(this.path, relativePath)),
    };
  }

  /** Best-effort restore of one path, then drop it from the index. */
  private async rollbackSnapshot(snapshot: FileSnapshot): Promise<void> {
    await ignoreFailure(() => this.restoreSnapshot(snapshot));
    await gitResetPaths(this.path, [snapshot.relativePath]);
  }

  /** Restores a snapshot; a path that did not exist before is removed again. */
  private async restoreSnapshot(snapshot: FileSnapshot): Promise<void> {
    const target = path.join(this.path, snapshot.relativePath);
    if (snapshot.content === null) {
      await rm(target, { force: true });
      return;
    }
    await this.writeHomeRepoFile(snapshot.relativePath, snapshot.content);
  }

  /**
   * Writes several documents and commits exactly them in one commit. Every
   * target is snapshotted first, so a failed write or Git step restores all of
   * them and leaves no staged path behind.
   */
  private async writeManyAndCommit(
    writes: readonly { relativePath: string; content: string }[],
    message: string,
  ): Promise<void> {
    const snapshots: FileSnapshot[] = [];
    for (const write of writes) {
      await this.assertHomeRepoWriteTarget(path.join(this.path, write.relativePath));
      snapshots.push(await this.snapshotPath(write.relativePath));
    }
    const relativePaths = writes.map((write) => write.relativePath);
    try {
      for (const write of writes) {
        await this.writeHomeRepoFile(write.relativePath, write.content);
      }
      await gitAdd(this.path, relativePaths);
      await gitCommit(this.path, message, relativePaths);
    } catch (error) {
      for (const snapshot of snapshots) {
        await ignoreFailure(() => this.restoreSnapshot(snapshot));
      }
      await gitResetPaths(this.path, relativePaths);
      throw error;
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
      const candidate = `${sourceId}-copy${index === 1 ? "" : `-${index}`}`;
      const taken =
        kind === "agent"
          ? await this.findAgentDocument(candidate)
          : await this.findSquadDocument(candidate);
      if (!taken) return candidate;
    }
  }

  /** Writes one path and commits only that path. */
  private async commitDocument(relativePath: string, message: string): Promise<void> {
    await gitAdd(this.path, [relativePath]);
    await gitCommit(this.path, message, [relativePath]);
  }

  /**
   * Deletes one tracked document and commits only that path. A document the
   * user never committed is removed without inventing an empty commit.
   */
  private async deleteDocument(
    relativePath: string,
    message: string,
  ): Promise<void> {
    await this.assertHomeRepoWriteTarget(path.join(this.path, relativePath));
    const tracked = await gitTrackedPaths(this.path, [relativePath]);
    if (tracked.length === 0) {
      await rm(path.join(this.path, relativePath), { force: true });
      return;
    }
    await gitRm(this.path, [relativePath]);
    await gitCommit(this.path, message, [relativePath]);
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
      const projectPath = projectDocumentPath(existing.id);
      // A reusable Squad is a user-owned document. A retried registration must
      // never regenerate, overwrite, or delete it: it only commits the Project
      // binding an interrupted attempt may have left behind.
      if (isReusableSquadBinding(existing)) {
        await this.commitPendingPaths(
          [projectPath],
          `fix: commit the interrupted registration of Project "${existing.name}"`,
        );
        return { project: existing, created: false };
      }
      // A Squad-bound Project already has a user-owned Squad document: there is
      // nothing Kuro could repair without risking an edit of the user's.
      if (existing.mode !== "solo") return { project: existing, created: false };
      // A crash between the binding writes and their commit leaves the documents
      // on disk but outside Git, so a retried registration repairs the Solo Squad
      // and then commits whatever the interrupted run left behind — both
      // documents in ONE commit, so the binding is never half-committed.
      const { squadPath, regenerated } = await this.ensureSoloSquad(existing);
      // Both documents already in `HEAD` and untouched means nothing is
      // pending: a `project.md` or `squad-*.md` the user edited by hand is never
      // committed implicitly. A Squad this retry just wrote — or one an
      // interrupted retry regenerated on disk but never committed — is an
      // exception: it is Kuro's own write, so it is committed instead of left
      // dirty.
      await this.commitPendingPaths(
        [projectPath, squadPath],
        `fix: commit the interrupted registration of Project "${existing.name}"`,
        regenerated ? [squadPath] : [],
      );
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
    const targets = [projectRelativePath, ...(squadRelativePath ? [squadRelativePath] : [])];
    for (const relativePath of targets) {
      await this.assertHomeRepoWriteTarget(path.join(this.path, relativePath));
    }

    try {
      await this.writeHomeRepoFile(projectRelativePath, projectContent);
      if (squadRelativePath && squadContent) {
        await this.writeHomeRepoFile(squadRelativePath, squadContent);
      }
      await gitAdd(this.path, targets);
      await gitCommit(
        this.path,
        binding.mode === "squad"
          ? `feat: register project "${options.name}" with Squad ${binding.squadId}`
          : `feat: register project "${options.name}" with Solo Agent ${binding.leaderId}`,
        targets,
      );
    } catch (error) {
      // A failed second write or Git step must never leave an orphaned binding:
      // both files and the directory created for them are rolled back together.
      await this.rollbackProjectWrite(projectRelativePath, squadRelativePath);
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
  private async removeStaleTempFiles(isRepository: boolean): Promise<void> {
    const files: string[] = [];
    await walkRegularFiles(this.path, this.path, files);
    const relativePaths = files
      .filter((file) => TEMP_FILE_NAME.test(path.basename(file)))
      .map((file) => path.relative(this.path, file));
    if (relativePaths.length === 0) return;
    const tracked = new Set(
      isRepository ? await gitTrackedPaths(this.path, relativePaths) : [],
    );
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

  private async rollbackProjectWrite(
    projectRelativePath: string,
    squadRelativePath: string | null,
  ): Promise<void> {
    await ignoreFailure(() =>
      rm(path.join(this.path, path.dirname(projectRelativePath)), {
        recursive: true,
        force: true,
      }),
    );
    if (squadRelativePath) {
      await ignoreFailure(() =>
        rm(path.join(this.path, squadRelativePath), { force: true }),
      );
    }
    await gitResetPaths(this.path, [
      projectRelativePath,
      ...(squadRelativePath ? [squadRelativePath] : []),
    ]);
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
 * own write instead of the user's edit.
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
  } = {},
): Promise<SkillDocument[]> {
  const followSymlinks = origin === "external-readonly";
  const containmentRoot = options.containmentRoot
    ? canonicalPath(options.containmentRoot)
    : null;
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
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return [];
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
    } catch {
      // A dangling symlink or a vanished entry is simply not a Skill.
      continue;
    }
    if (containmentRoot !== null && !isStrictlyInsideCanonical(candidate, containmentRoot)) {
      continue;
    }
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
      } catch {
        continue;
      }
      if (!nestedInfo.isFile()) continue;
      if (
        containmentRoot !== null &&
        !isStrictlyInsideCanonical(nested, containmentRoot)
      ) {
        continue;
      }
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
    } catch {
      continue;
    }
    if (!fileInfo.isFile() || fileInfo.size > MAX_SKILL_FILE_BYTES) continue;

    const raw = await readFile(filePath, "utf8");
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

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrno(error, "ESRCH");
  }
}

async function isLockFileTooOld(lockPath: string): Promise<boolean> {
  return isLockFileOlderThan(lockPath, PROCESS_LOCK_STALE_MS);
}

async function isLockFileOlderThan(
  lockPath: string,
  ageMs: number,
): Promise<boolean> {
  try {
    const info = await lstat(lockPath);
    return Date.now() - info.mtimeMs > ageMs;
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

async function directoryExists(target: string): Promise<boolean> {
  // `lstat` (not `stat`): a symlinked directory inside the Home Repo is not a
  // knowledge container Kuro may read through.
  return isRealDirectory(target);
}
