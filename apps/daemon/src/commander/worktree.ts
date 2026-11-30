import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import type { ChangeSetRecord } from "@kuro/core";
import { git, gitCommit, gitEnvironment, gitHead, gitTopLevel } from "../git.ts";
import { canonicalPath, isPathInside } from "../paths.ts";

/** The Daemon-owned directory tree a worktree checkout may live in. */
export class WorktreeIsolationError extends Error {
  readonly worktreePath: string;
  readonly repositoryPath: string;

  constructor(worktreePath: string, repositoryPath: string) {
    super(
      `Worktree ${worktreePath} must not live inside the target repository ${repositoryPath}`,
    );
    this.name = "WorktreeIsolationError";
    this.worktreePath = worktreePath;
    this.repositoryPath = repositoryPath;
  }
}

/**
 * A directory that is not, or may no longer be, a Daemon-owned worktree root.
 * Sweeping an arbitrary directory would delete a user's files, so ownership is
 * proven by a marker file before anything below it is removed.
 */
export class WorktreeRootError extends Error {
  readonly root: string;
  readonly detail: string;

  constructor(root: string, detail: string) {
    super(`Worktrees root ${root} is unusable: ${detail}`);
    this.name = "WorktreeRootError";
    this.root = root;
    this.detail = detail;
  }
}

/** A per-Project worktree setup hook could not be executed successfully. */
export class WorktreeSetupError extends Error {
  readonly worktreePath: string;
  readonly hook: string;
  readonly output: string;

  constructor(worktreePath: string, hook: string, output: string) {
    super(
      `Worktree setup hook failed in ${worktreePath}: ${hook}${
        output ? `\n${output.trim()}` : ""
      }`,
    );
    this.name = "WorktreeSetupError";
    this.worktreePath = worktreePath;
    this.hook = hook;
    this.output = output;
  }
}

/** A Worker Run left its checkout on the wrong branch or rewrote history. */
export class WorkerBranchError extends Error {
  readonly worktreePath: string;
  readonly detail: string;

  constructor(worktreePath: string, detail: string) {
    super(`Worker Run worktree ${worktreePath} is unusable: ${detail}`);
    this.name = "WorkerBranchError";
    this.worktreePath = worktreePath;
    this.detail = detail;
  }
}

/** A working-tree entry and the bytes it held when it was observed. */
export interface WorktreeArtifact {
  path: string;
  fingerprint: string;
}

/** An isolated checkout the Daemon prepared for one writable Worker Run. */
export interface WorktreeProvision {
  /** The Project repository the checkout belongs to. */
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
  /**
   * Non-ignored files and symlinks the setup hook created or modified. They are
   * the hook's work, not the Agent's, so an untouched entry is never staged
   * into the Worker Run's ChangeSet.
   */
  setupArtifacts: readonly WorktreeArtifact[];
}

export interface WorktreeCommit {
  headCommit: string;
  changedFiles: string[];
  diffStat: ChangeSetRecord["diffStat"];
  patch: string;
}

/** One interrupted Worker Run whose checkout and branch must be reclaimed. */
export interface AbandonedWorktree {
  repoPath: string;
  worktreePath: string;
  branch: string;
}

export interface WorktreeManagerOptions {
  /** Daemon-owned root; never inside a Project repository. */
  root: string;
  setupTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_SETUP_TIMEOUT_MS = 120_000;
const SETUP_KILL_ESCALATION_MS = 2_000;

/** Marker proving a directory tree is Daemon-owned and safe to sweep. */
export const WORKTREES_ROOT_MARKER = ".kuro-worktrees-root";
const WORKTREES_ROOT_MARKER_CONTENT = "kuro-worktrees-root\nversion: 1\n";

/** `git worktree add` must never run a repository's `post-checkout` hook. */
const SUPPRESS_REPOSITORY_HOOKS = `core.hooksPath=${devNull}`;

/**
 * The default Daemon-owned worktree root for one runtime store. It is derived
 * from the SQLite file itself, so two Daemons in the same state directory (for
 * example two profiles) never share — or sweep — each other's checkouts.
 */
export function defaultWorktreesRoot(stateDbPath: string): string {
  const directory = path.dirname(stateDbPath);
  const name = path.basename(stateDbPath);
  const storeName = name.endsWith(".db") ? name.slice(0, -".db".length) : name;
  return path.join(directory, "worktrees", storeName);
}

/** A branch component must be a valid, shell-safe Git ref segment. */
function refComponent(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 60) || "worker-run"
  );
}

/**
 * Owns Git worktrees for writable Worker Runs (ADR-0007). Every checkout is
 * keyed by `workerRunId` under the Mission, so two Tasks dispatched to the same
 * Agent — even concurrently — can never share or overwrite a tree, a branch, or
 * an index. The target repository's own working tree is only ever read.
 */
export class WorktreeManager {
  readonly root: string;
  private readonly setupTimeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: WorktreeManagerOptions) {
    this.root = path.resolve(options.root);
    this.setupTimeoutMs = options.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS;
    this.env = options.env ?? process.env;
  }

  /** The Mission-scoped worktree tree, so parallel Missions never overlap. */
  missionRoot(missionId: string): string {
    return path.join(this.root, refComponent(missionId));
  }

  /** The one checkout directory owned by a single Worker Run attempt. */
  worktreePathFor(missionId: string, workerRunId: string): string {
    return path.join(this.missionRoot(missionId), refComponent(workerRunId));
  }

  /** The one branch owned by a single Worker Run attempt. */
  branchFor(missionId: string, workerRunId: string): string {
    return `kuro/${refComponent(missionId)}/${refComponent(workerRunId)}`;
  }

  /**
   * Refuses a root that is, contains, or lives inside any knowledge repository.
   * A worktree root inside a Project could be committed or wiped by Git; one
   * that contains a Project could be swept by the Daemon. Both are fatal.
   */
  assertSafeRoot(protectedPaths: readonly string[]): void {
    const canonicalRoot = canonicalPath(this.root);
    for (const protectedPath of protectedPaths) {
      const canonicalProtected = canonicalPath(protectedPath);
      if (canonicalRoot === canonicalProtected) {
        throw new WorktreeIsolationError(this.root, canonicalProtected);
      }
      if (isPathInside(canonicalRoot, canonicalProtected)) {
        throw new WorktreeIsolationError(this.root, canonicalProtected);
      }
      if (isPathInside(canonicalProtected, canonicalRoot)) {
        throw new WorktreeIsolationError(canonicalProtected, canonicalRoot);
      }
    }
  }

  /**
   * Creates the Daemon-owned root and stamps it with the ownership marker. A
   * pre-existing directory without the marker is refused rather than adopted:
   * sweeping it later would delete files Kuro did not create.
   */
  async ensureManagedRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const markerPath = path.join(this.root, WORKTREES_ROOT_MARKER);
    let marker: string | null = null;
    try {
      marker = await readFile(markerPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (marker !== null) {
      if (marker !== WORKTREES_ROOT_MARKER_CONTENT) {
        throw new WorktreeRootError(
          this.root,
          `marker ${WORKTREES_ROOT_MARKER} is not Kuro's`,
        );
      }
      return;
    }
    // A non-empty directory without the marker is somebody else's. Adopting it
    // would let a later sweep delete files Kuro never created.
    const entries = await readdir(this.root);
    if (entries.length > 0) {
      throw new WorktreeRootError(
        this.root,
        `directory is not empty and has no ${WORKTREES_ROOT_MARKER} marker`,
      );
    }
    await writeFile(markerPath, WORKTREES_ROOT_MARKER_CONTENT, { flag: "wx" });
  }

  /**
   * Creates `kuro/<mission>/<workerRun>` from the Project's current HEAD, runs
   * the Project's setup hook inside the fresh checkout, and records what the
   * hook itself produced.
   */
  async provision(input: {
    repoPath: string;
    missionId: string;
    workerRunId: string;
    setupHook?: string;
    signal?: AbortSignal;
  }): Promise<WorktreeProvision> {
    const worktreePath = this.worktreePathFor(input.missionId, input.workerRunId);
    const branch = this.branchFor(input.missionId, input.workerRunId);

    // Git may only ever operate on the registered Project repository itself. A
    // Project path that is a subdirectory of an enclosing checkout must never
    // have its worktrees (or branches) created in the enclosing repository.
    const repoRoot = await this.assertRepositoryIdentity(input.repoPath);
    this.assertSafeRoot([repoRoot]);
    await this.assertProvisionableWorktreePath(worktreePath, repoRoot);
    await this.ensureManagedRoot();

    const baseCommit = (await gitHead(repoRoot)) ?? null;
    if (baseCommit === null) {
      throw new Error(
        `Project repository has no HEAD commit to branch a worktree from: ${repoRoot}`,
      );
    }

    await mkdir(path.dirname(worktreePath), { recursive: true });
    // A reused workerRunId (restored runtime store) must never inherit a
    // half-cleaned checkout from an interrupted boot.
    await this.removeCheckoutPath(repoRoot, worktreePath);
    await this.deleteBranchIfPresent(repoRoot, branch);

    try {
      await git(repoRoot, [
        "-c",
        SUPPRESS_REPOSITORY_HOOKS,
        "worktree",
        "add",
        "--force",
        "-b",
        branch,
        worktreePath,
        baseCommit,
      ]);
    } catch (error) {
      // A partial `worktree add` can leave the checkout directory and the branch
      // ref behind; roll both back so no half-prepared attempt is observable.
      await this.removeCheckoutPath(repoRoot, worktreePath);
      await this.deleteBranchIfPresent(repoRoot, branch);
      throw error;
    }

    let setupArtifacts: readonly WorktreeArtifact[] = [];
    if (input.setupHook) {
      try {
        await this.runSetupHook(worktreePath, input.setupHook, input.signal);
        setupArtifacts = await this.snapshotWorkingTree(worktreePath);
      } catch (error) {
        // A hook that fails must not leave a half-prepared checkout or branch:
        // the attempt never reaches the Agent, so nothing here is a delivery.
        await this.discard({ repoPath: repoRoot, worktreePath, branch });
        throw error;
      }
    }

    return {
      repoPath: repoRoot,
      worktreePath,
      branch,
      baseCommit,
      setupArtifacts,
    };
  }

  /**
   * Commits what the Agent itself wrote on its dedicated branch, then returns
   * the ChangeSet-shaped delivery. Returns `null` only when the branch still
   * points at `baseCommit`: an Agent that committed its own edits produces a
   * ChangeSet even though its working tree is clean.
   */
  async commit(
    provision: WorktreeProvision,
    message: string,
  ): Promise<WorktreeCommit | null> {
    const repoRoot = await this.assertRepositoryIdentity(provision.repoPath);
    if (repoRoot !== provision.repoPath) {
      throw new WorkerBranchError(
        provision.worktreePath,
        `repository root changed to ${repoRoot}`,
      );
    }

    const branch = await git(provision.worktreePath, [
      "symbolic-ref",
      "--short",
      "HEAD",
    ]);
    if (branch !== provision.branch) {
      throw new WorkerBranchError(
        provision.worktreePath,
        `expected branch ${provision.branch} but HEAD is on ${branch}`,
      );
    }
    try {
      await git(provision.worktreePath, [
        "merge-base",
        "--is-ancestor",
        provision.baseCommit,
        "HEAD",
      ]);
    } catch {
      throw new WorkerBranchError(
        provision.worktreePath,
        `base commit ${provision.baseCommit} is no longer an ancestor of HEAD`,
      );
    }

    const workerPaths = await this.workerOwnedPaths(provision);
    let headCommit = (await gitHead(provision.worktreePath)) ?? provision.baseCommit;
    if (workerPaths.length > 0) {
      await git(provision.worktreePath, ["add", "--all", "--", ...workerPaths]);
      headCommit = await gitCommit(
        provision.worktreePath,
        message,
        workerPaths,
      );
    }

    if (headCommit === provision.baseCommit) return null;

    const base = provision.baseCommit;
    const listed = await git(
      provision.worktreePath,
      ["diff", "--name-only", "-z", base, headCommit],
      { trim: false },
    );
    const changedFiles = listed.split("\0").filter((entry) => entry !== "");

    const numstat = await git(
      provision.worktreePath,
      ["diff", "--numstat", base, headCommit],
      { trim: false },
    );
    let insertions = 0;
    let deletions = 0;
    for (const line of numstat.split("\n")) {
      const [added, removed] = line.split("\t");
      if (added === undefined || removed === undefined) continue;
      insertions += Number.parseInt(added, 10) || 0;
      deletions += Number.parseInt(removed, 10) || 0;
    }

    // `--no-ext-diff` bypasses any configured diff helper and `--binary` keeps
    // binary edits reproducible instead of reducing them to "Binary files differ".
    const patch = await git(
      provision.worktreePath,
      ["diff", "--no-ext-diff", "--binary", base, headCommit],
      { trim: false },
    );

    return {
      headCommit,
      changedFiles,
      diffStat: {
        filesChanged: changedFiles.length,
        insertions,
        deletions,
      },
      patch,
    };
  }

  /**
   * Removes the disposable checkout but keeps the branch, so a committed
   * ChangeSet stays verifiable in the target repository's object store.
   */
  async release(input: {
    repoPath: string;
    worktreePath: string;
  }): Promise<void> {
    const repoRoot = await this.assertRepositoryIdentity(input.repoPath);
    await this.removeCheckoutPath(repoRoot, input.worktreePath);
  }

  /**
   * Removes a failed, cancelled, or timed-out checkout together with its branch,
   * so no half-finished work is ever mistaken for a deliverable.
   */
  async discard(input: {
    repoPath: string;
    worktreePath: string;
    branch: string;
  }): Promise<void> {
    const repoRoot = await this.assertRepositoryIdentity(input.repoPath);
    await this.removeCheckoutPath(repoRoot, input.worktreePath);
    await this.deleteBranchIfPresent(repoRoot, input.branch);
  }

  /**
   * Boot-time housekeeping (ADR-0009). Only managed subdirectories inside a
   * verified Daemon-owned root are removed, and interrupted Worker Runs recorded
   * in SQLite are reclaimed first: their checkout, their branch, and the Git
   * registration for that exact path. A blanket `git worktree prune` would also
   * delete the user's own unrelated worktree registrations, so it is never run.
   */
  async sweep(input: {
    projectPaths: readonly string[];
    abandoned?: readonly AbandonedWorktree[];
  }): Promise<void> {
    // Defense in depth: a root that overlaps a knowledge repository is never
    // swept, whatever the caller believes about it.
    this.assertSafeRoot(input.projectPaths);
    for (const abandoned of input.abandoned ?? []) {
      let repoRoot: string;
      try {
        repoRoot = await this.assertRepositoryIdentity(abandoned.repoPath);
      } catch {
        // The Project is no longer a repository; its checkout is still removable.
        await rm(abandoned.worktreePath, { recursive: true, force: true }).catch(
          () => {
            // Already gone; nothing to reclaim.
          },
        );
        continue;
      }
      await this.removeCheckoutPath(repoRoot, abandoned.worktreePath);
      await this.deleteBranchIfPresent(repoRoot, abandoned.branch);
    }

    if (!(await directoryExists(this.root))) return;
    try {
      await this.assertManagedRoot();
    } catch (error) {
      // An unmarked directory is not Kuro's, so it is left exactly as it is.
      if (error instanceof WorktreeRootError) return;
      throw error;
    }
    const entries = await readdir(this.root, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === WORKTREES_ROOT_MARKER) continue;
      await rm(path.join(this.root, entry.name), {
        recursive: true,
        force: true,
      });
    }
  }

  /** Refuses a root that lost its marker between boot phases. */
  private async assertManagedRoot(): Promise<void> {
    const marker = await readFile(
      path.join(this.root, WORKTREES_ROOT_MARKER),
      "utf8",
    ).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (marker === null) {
      throw new WorktreeRootError(
        this.root,
        `marker ${WORKTREES_ROOT_MARKER} is missing`,
      );
    }
    if (marker !== WORKTREES_ROOT_MARKER_CONTENT) {
      throw new WorktreeRootError(
        this.root,
        `marker ${WORKTREES_ROOT_MARKER} is not Kuro's`,
      );
    }
  }

  /**
   * Proves the checkout lives inside the managed root and outside the Project
   * repository. Both directions matter: a checkout inside the business repo
   * would appear as untracked work, and one outside the managed root could not
   * be swept safely.
   */
  private async assertProvisionableWorktreePath(
    worktreePath: string,
    repoRoot: string,
  ): Promise<void> {
    const canonicalManagedRoot = canonicalPath(this.root);
    const canonicalWorktree = canonicalPath(worktreePath);
    const canonicalRepo = canonicalPath(repoRoot);
    if (!isPathInside(canonicalWorktree, canonicalManagedRoot)) {
      throw new WorktreeIsolationError(worktreePath, canonicalManagedRoot);
    }
    if (
      canonicalWorktree === canonicalRepo ||
      isPathInside(canonicalWorktree, canonicalRepo)
    ) {
      throw new WorktreeIsolationError(worktreePath, canonicalRepo);
    }
  }

  /** The registered Project repository, proven by Git's own toplevel answer. */
  private async assertRepositoryIdentity(repoPath: string): Promise<string> {
    const toplevel = canonicalPath(await gitTopLevel(repoPath));
    const expected = canonicalPath(repoPath);
    if (toplevel !== expected) {
      throw new WorktreeIsolationError(repoPath, toplevel);
    }
    return toplevel;
  }

  /**
   * Removes one managed checkout and its Git registration. `git worktree prune`
   * is never used: it would also drop unrelated registrations inside the user's
   * repository.
   */
  private async removeCheckoutPath(
    repoRoot: string,
    worktreePath: string,
  ): Promise<void> {
    await git(repoRoot, [
      "worktree",
      "remove",
      "--force",
      worktreePath,
    ]).catch(() => {
      // Already released by an interrupted cleanup: nothing left to remove.
    });
    await rm(worktreePath, { recursive: true, force: true }).catch(() => {
      // Best effort; the branch is what carries the delivery.
    });
  }

  private async deleteBranchIfPresent(
    repoPath: string,
    branch: string,
  ): Promise<void> {
    await git(repoPath, ["branch", "-D", branch]).catch(() => {
      // The branch did not exist (first attempt) or is already gone.
    });
  }

  /**
   * The working-tree entries the Agent itself produced: everything dirty now,
   * minus setup artifacts whose bytes are still exactly what the hook wrote.
   */
  private async workerOwnedPaths(
    provision: WorktreeProvision,
  ): Promise<string[]> {
    const current = await this.snapshotWorkingTree(provision.worktreePath);
    const baseline = new Map(
      provision.setupArtifacts.map((artifact) => [
        artifact.path,
        artifact.fingerprint,
      ]),
    );
    return current
      .filter((artifact) => baseline.get(artifact.path) !== artifact.fingerprint)
      .map((artifact) => artifact.path);
  }

  /** Every non-ignored dirty entry, with a fingerprint of its current bytes. */
  private async snapshotWorkingTree(
    worktreePath: string,
  ): Promise<WorktreeArtifact[]> {
    const status = await git(worktreePath, ["status", "--porcelain", "-z"], {
      trim: false,
    });
    const artifacts: WorktreeArtifact[] = [];
    for (const entry of parsePorcelainEntries(status)) {
      artifacts.push({
        path: entry.path,
        fingerprint: await fingerprintPath(worktreePath, entry.path),
      });
    }
    return artifacts;
  }

  /**
   * Runs the Project's setup hook inside the fresh checkout in its own process
   * group, with the sanitized Git environment Kuro uses everywhere else: a hook
   * that shells out to Git can never be redirected into another repository, and
   * a descendant it spawns can never outlive the timeout. Output is captured as
   * structured failure evidence instead of leaking to the Daemon's console.
   */
  private async runSetupHook(
    worktreePath: string,
    hook: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) throw new WorktreeSetupError(worktreePath, hook, "");
    const env: NodeJS.ProcessEnv = {
      ...gitEnvironment(this.env),
      KURO_WORKTREE_PATH: worktreePath,
    };

    await new Promise<void>((resolve, reject) => {
      const child = spawn("sh", ["-c", hook], {
        cwd: worktreePath,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        // The hook owns its own process group, so a descendant that keeps a
        // pipe open can be terminated together with the shell that spawned it.
        detached: true,
      });
      let output = "";
      const capture = (chunk: Buffer | string): void => {
        output = `${output}${chunk.toString()}`.slice(-8000);
      };
      child.stdout?.on("data", capture);
      child.stderr?.on("data", capture);

      let settled = false;
      let escalation: NodeJS.Timeout | null = null;
      const killGroup = (sig: NodeJS.Signals): void => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            // The hook may have exited already.
          }
        }
      };
      const kill = (): void => {
        killGroup("SIGTERM");
        escalation ??= setTimeout(() => killGroup("SIGKILL"), SETUP_KILL_ESCALATION_MS);
        escalation.unref?.();
      };
      const timer = setTimeout(kill, this.setupTimeoutMs);
      timer.unref?.();
      const onAbort = (): void => kill();
      signal?.addEventListener("abort", onAbort, { once: true });

      const finish = (error: Error | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (escalation) clearTimeout(escalation);
        signal?.removeEventListener("abort", onAbort);
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (error) reject(error);
        else resolve();
      };

      child.once("error", (error) => {
        finish(
          new WorktreeSetupError(worktreePath, hook, `${output}${error.message}`),
        );
      });
      // `exit` decides the outcome: a descendant holding an inherited pipe keeps
      // `close` pending forever, and the hook itself is already done.
      child.once("exit", (code, exitSignal) => {
        // Reap the whole group so a background child cannot survive the hook.
        killGroup("SIGKILL");
        if (signal?.aborted) {
          finish(new WorktreeSetupError(worktreePath, hook, output));
          return;
        }
        if (code !== 0 || exitSignal !== null) {
          finish(new WorktreeSetupError(worktreePath, hook, output));
          return;
        }
        finish(null);
      });
    });
  }
}

interface PorcelainEntry {
  path: string;
}

/** Parses `git status --porcelain -z`, skipping rename/copy source tokens. */
function parsePorcelainEntries(output: string): PorcelainEntry[] {
  const tokens = output.split("\0");
  const entries: PorcelainEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.length < 4) continue;
    const status = token.slice(0, 2);
    const entryPath = token.slice(3).replace(/\/$/, "");
    if (entryPath) entries.push({ path: entryPath });
    if (status.includes("R") || status.includes("C")) {
      index += 1;
    }
  }
  return entries;
}

/**
 * A stable fingerprint of one working-tree entry. Content is hashed rather than
 * compared by path alone, so an Agent that rewrites a setup artifact is still
 * credited with that change instead of having it silently excluded.
 */
async function fingerprintPath(
  root: string,
  relativePath: string,
): Promise<string> {
  const target = path.resolve(root, relativePath);
  let info;
  try {
    info = await lstat(target);
  } catch {
    return "missing";
  }
  if (info.isSymbolicLink()) {
    return `symlink:${await readlink(target)}`;
  }
  if (info.isDirectory()) {
    return `directory:${await fingerprintDirectory(target)}`;
  }
  const content = await readFile(target);
  return `file:${createHash("sha256").update(content).digest("hex")}`;
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function fingerprintDirectory(directory: string): Promise<string> {
  const hash = createHash("sha256");
  const entries = (await readdir(directory, { withFileTypes: true }))
    .map((entry) => entry.name)
    .sort();
  for (const name of entries) {
    const child = path.join(directory, name);
    const info = await lstat(child);
    hash.update(name);
    if (info.isSymbolicLink()) {
      hash.update(`symlink:${await readlink(child)}`);
    } else if (info.isDirectory()) {
      hash.update(`directory:${await fingerprintDirectory(child)}`);
    } else {
      hash.update(`file:${createHash("sha256").update(await readFile(child)).digest("hex")}`);
    }
  }
  return hash.digest("hex");
}
