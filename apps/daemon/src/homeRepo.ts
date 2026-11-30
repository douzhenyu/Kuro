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
  gitTopLevel,
} from "./git.ts";
import { canonicalPath } from "./paths.ts";
import { DEFAULT_AGENT_ID, starterFiles } from "./starter.ts";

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
      `Project ${projectId} is bound to Squad ${squadId} with ${memberCount} member(s); Ticket #2 executes zero-member Solo Squads only`,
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
      await this.assertNoSymlinkEscape(target);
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

    // A boot interrupted before its first commit can leave the seeds on disk
    // with no HEAD; commit every starter path then so `init()` always ends on a
    // clean initial commit. Once a HEAD exists, only the seeds this boot wrote
    // and the starter seeds an earlier interrupted boot left on disk outside
    // HEAD (untracked, or staged before its `git commit`) are staged: a tracked
    // seed the user has since edited stays uncommitted.
    const seedPaths = hadHead
      ? [
          ...new Set([
            ...written,
            ...(await existingPaths(
              this.path,
              await gitPathsNotInHead(this.path, allStarterPaths),
            )),
          ]),
        ]
      : allStarterPaths;
    if (
      seedPaths.length > 0 &&
      (await gitPathsChanged(this.path, seedPaths))
    ) {
      await gitAdd(this.path, seedPaths);
      await gitCommit(
        this.path,
        hadHead
          ? "chore: add missing starter Home Repo assets"
          : "chore: initialize Kuro Home Repo",
        seedPaths,
      );
    }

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
   * Binds a local Git repository to a Solo Agent. Solo is a zero-member Squad
   * (ADR-0006), so a Squad document is persisted alongside the Project.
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
      // A crash between the binding writes and their commit leaves the documents
      // on disk but outside Git, so a retried registration repairs the Solo Squad
      // and then commits whatever the interrupted run left behind — both
      // documents in ONE commit, so the binding is never half-committed.
      const { squadPath, repaired } = await this.ensureSoloSquad(existing);
      const projectPath = projectDocumentPath(existing.id);
      const bindingPaths = [projectPath, squadPath];
      const pendingPaths = [
        ...new Set([
          ...(repaired ? [squadPath] : []),
          ...(await existingPaths(
            this.path,
            await gitPathsNotInHead(this.path, bindingPaths),
          )),
        ]),
      ];
      // Both documents already in HEAD means nothing is pending: a `project.md`
      // or `squad-*.md` the user edited by hand is never committed implicitly.
      if (
        pendingPaths.length > 0 &&
        (await gitPathsChanged(this.path, pendingPaths))
      ) {
        await gitAdd(this.path, pendingPaths);
        await gitCommit(
          this.path,
          `fix: commit the interrupted registration of Project "${existing.name}"`,
          pendingPaths,
        );
      }
      return { project: existing, created: false };
    }

    const agentId = options.agentId ?? DEFAULT_AGENT_ID;
    const agent = await this.findAgent(agentId);
    if (!agent) throw new UnknownAgentError(agentId);

    const projectId = this.idFactory();
    const squadId = `squad-${projectId}`;
    const registeredAt = this.now().toISOString();
    const projectRelativePath = projectDocumentPath(projectId);
    const squadRelativePath = squadDocumentPath(squadId);
    const projectContent = serializeDocument(
      {
        id: projectId,
        name: options.name,
        path: repoPath,
        squad: squadId,
        leader: agent.id,
        mode: "solo",
        registeredAt,
      },
      `# ${options.name}\n\nBound to the Solo Agent \`${agent.name}\` (${agent.id}).\nKuro never writes configuration into this repository.`,
    );
    const squadContent = serializeDocument(
      {
        id: squadId,
        name: `${options.name} Solo`,
        leader: agent.id,
        members: [],
        description: `Zero-member Solo Squad for Project ${options.name}.`,
      },
      `# ${options.name} Solo\n\nSolo execution: the Leader acts without subordinate members.`,
    );

    // Validate both targets before writing either file: a pre-existing symlink
    // inside the Home Repo must never redirect a Project binding outside it.
    for (const relativePath of [projectRelativePath, squadRelativePath]) {
      await this.assertNoSymlinkEscape(path.join(this.path, relativePath));
    }

    try {
      await this.writeHomeRepoFile(projectRelativePath, projectContent);
      await this.writeHomeRepoFile(squadRelativePath, squadContent);
      await gitAdd(this.path, [projectRelativePath, squadRelativePath]);
      await gitCommit(
        this.path,
        `feat: register project "${options.name}" with Solo Agent ${agent.id}`,
        [projectRelativePath, squadRelativePath],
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
   * Writes one Home Repo file atomically: the content goes to a temp file in the
   * same directory and is renamed onto the target, so an interrupted write can
   * never leave a truncated document behind for the next reader to parse — or
   * for the next `init()` to commit.
   */
  private async writeHomeRepoFile(
    relativePath: string,
    content: string,
  ): Promise<void> {
    const target = path.join(this.path, relativePath);
    const directory = path.dirname(target);
    await mkdir(directory, { recursive: true });
    const temporary = path.join(
      directory,
      `${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`,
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
  private async rollbackProjectWrite(
    projectRelativePath: string,
    squadRelativePath: string,
  ): Promise<void> {
    await ignoreFailure(() =>
      rm(path.join(this.path, path.dirname(projectRelativePath)), {
        recursive: true,
        force: true,
      }),
    );
    await ignoreFailure(() =>
      rm(path.join(this.path, squadRelativePath), { force: true }),
    );
    await gitResetPaths(this.path, [projectRelativePath, squadRelativePath]);
  }

  /**
   * A Project binding without its zero-member Solo Squad is unusable: a crash
   * between the two registration writes can leave `project.md` on disk without
   * `squad-<id>.md`. The missing Squad is recreated on disk and reported back so
   * the caller can commit it together with the Project document in one commit.
   * A Squad that exists but has members is never overwritten — it may hold the
   * user's own edits — and the binding is reported as invalid instead.
   */
  private async ensureSoloSquad(
    project: ProjectBinding,
  ): Promise<{ squadPath: string; repaired: boolean }> {
    const squadRelativePath = squadDocumentPath(project.squad);
    const squad = await this.findSquad(project.squad);
    if (squad) {
      if (squad.members.length === 0) {
        return { squadPath: squadRelativePath, repaired: false };
      }
      throw new ProjectSquadInvalidError(
        project.id,
        project.squad,
        squad.members.length,
      );
    }

    await this.assertNoSymlinkEscape(path.join(this.path, squadRelativePath));
    await this.writeHomeRepoFile(
      squadRelativePath,
      serializeDocument(
        {
          id: project.squad,
          name: `${project.name} Solo`,
          leader: project.leader,
          members: [],
          description: `Zero-member Solo Squad for Project ${project.name}.`,
        },
        `# ${project.name} Solo\n\nSolo execution: the Leader acts without subordinate members.`,
      ),
    );
    return { squadPath: squadRelativePath, repaired: true };
  }

  /**
   * True when a pre-existing seed still parses against its document schema.
   * Only consulted before the first commit, where nothing on disk can be user
   * history yet.
   */
  private async starterFileParses(
    target: string,
    relativePath: string,
  ): Promise<boolean> {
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
   * Refuses any Home Repo write whose path traverses a symlink. `lstat` is used
   * for every existing segment so a pre-existing symlinked subdirectory cannot
   * redirect a write into a business repository before Git staging even runs.
   */
  private async assertNoSymlinkEscape(target: string): Promise<void> {
    const root = path.resolve(this.path);
    const relative = path.relative(root, path.resolve(target));
    let current = root;
    for (const segment of relative.split(path.sep)) {
      if (segment === "" || segment === ".") continue;
      current = path.join(current, segment);
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if (isErrno(error, "ENOENT")) continue;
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
