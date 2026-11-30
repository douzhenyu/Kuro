import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { isPathInside, RuntimeStoreIsolationError } from "./paths.ts";
import type { z } from "zod";
import {
  agentFrontmatterSchema,
  habitFrontmatterSchema,
  projectFrontmatterSchema,
  squadFrontmatterSchema,
} from "@kuro/core";
import type {
  AgentDefinition,
  HabitDocument,
  HarnessId,
  HomeReposSnapshot,
  ProjectBinding,
  SquadDefinition,
} from "@kuro/core";
import { parseDocument, serializeDocument } from "./documents.ts";
import {
  gitAdd,
  gitCommit,
  gitEnclosingRepository,
  gitHead,
  gitInit,
  gitPathsChanged,
  gitPathsNotInHead,
  gitResetPaths,
  gitShowFile,
  gitTopLevel,
  gitTrackedPaths,
} from "./git.ts";
import { canonicalPath } from "./paths.ts";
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
  private readonly stateDbPath: string | null;
  private readonly now: () => Date;
  private readonly idFactory: () => string;

  constructor(options: HomeRepoOptions) {
    this.path = path.resolve(options.path);
    this.stateDbPath = options.stateDbPath
      ? path.resolve(options.stateDbPath)
      : null;
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? (() => randomUUID());
  }

  async init(options: HomeRepoInitOptions = {}): Promise<void> {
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
    return this.readDocuments("habits", habitFrontmatterSchema, (data, body) => ({
      ...data,
      body,
    }));
  }

  async listAgents(): Promise<AgentDefinition[]> {
    return this.readDocuments("agents", agentFrontmatterSchema, (data, body) => ({
      ...data,
      instructions: body,
    }));
  }

  async listSquads(): Promise<SquadDefinition[]> {
    return this.readDocuments("squads", squadFrontmatterSchema, (data, body) => ({
      ...data,
      body,
    }));
  }

  async listProjects(): Promise<ProjectBinding[]> {
    return this.readDocuments(
      "projects",
      projectFrontmatterSchema,
      (data, body) => ({ ...data, body }),
    );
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
   * Binds a local Git repository to a Squad (or a Solo Agent). Solo is a
   * zero-member Squad (ADR-0006); a non-empty Squad runs in Squad mode and its
   * Leader receives the Commander MCP surface.
   */
  async registerProject(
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
    const [headCommit, habits, agents, squads, projects] = await Promise.all([
      this.headCommit(),
      this.listHabits(),
      this.listAgents(),
      this.listSquads(),
      this.listProjects(),
    ]);
    return {
      homeRepoPath: this.path,
      headCommit,
      habits,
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

  private async readDocuments<TFrontmatter, TDocument>(
    directory: string,
    schema: z.ZodType<TFrontmatter>,
    assemble: (data: TFrontmatter, body: string) => TDocument,
  ): Promise<TDocument[]> {
    const root = path.join(this.path, directory);
    const files = await listMarkdownFiles(root);
    const documents: TDocument[] = [];
    for (const file of files) {
      const raw = await readFile(file, "utf8");
      const { data, body } = parseDocument(file, raw, schema);
      documents.push(assemble(data, body));
    }
    return documents;
  }
}

/** Committed Project binding document for a Project id. */
function projectDocumentPath(projectId: string): string {
  return path.posix.join("projects", projectId, "project.md");
}

/** Committed Squad document for a Squad id. */
function squadDocumentPath(squadId: string): string {
  return path.posix.join("squads", `${squadId}.md`);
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

async function listMarkdownFiles(root: string): Promise<string[]> {
  if (!(await directoryExists(root))) return [];
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}

async function fileExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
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
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}
