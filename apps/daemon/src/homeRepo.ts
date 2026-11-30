import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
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
  gitHead,
  gitInit,
  gitPathsChanged,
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
    const enclosingTopLevel = await gitTopLevelOfNearestExisting(this.path);
    if (enclosingTopLevel !== null) {
      if (canonicalPath(enclosingTopLevel) !== canonicalPath(this.path)) {
        throw new HomeRepoNestedInRepositoryError(
          this.path,
          enclosingTopLevel,
        );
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
    // repository.
    const pending: { relativePath: string; content: string; target: string }[] =
      [];
    for (const [relativePath, content] of Object.entries(files)) {
      const target = path.join(this.path, relativePath);
      if (await fileExists(target)) continue;
      await this.assertNoSymlinkEscape(target);
      pending.push({ relativePath, content, target });
    }

    if (enclosingTopLevel === null) {
      await gitInit(this.path);
    }

    const written: string[] = [];
    for (const { relativePath, content, target } of pending) {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
      written.push(relativePath);
    }

    // A boot interrupted before its first commit can leave the seeds on disk
    // with no HEAD; commit every starter path then so `init()` always ends on a
    // clean initial commit. Once a HEAD exists only the seeds written by this
    // boot are staged, so user edits to existing seeds stay uncommitted.
    const seedPaths = hadHead ? written : allStarterPaths;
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
    if (existing) return { project: existing, created: false };

    const agentId = options.agentId ?? DEFAULT_AGENT_ID;
    const agent = await this.findAgent(agentId);
    if (!agent) throw new UnknownAgentError(agentId);

    const projectId = this.idFactory();
    const squadId = `squad-${projectId}`;
    const registeredAt = this.now().toISOString();
    const projectRelativePath = path.posix.join(
      "projects",
      projectId,
      "project.md",
    );
    const squadRelativePath = path.posix.join("squads", `${squadId}.md`);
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

    const projectDirectory = path.join(this.path, "projects", projectId);
    const projectFile = path.join(this.path, projectRelativePath);
    const squadFile = path.join(this.path, squadRelativePath);
    try {
      await mkdir(projectDirectory, { recursive: true });
      await writeFile(projectFile, projectContent, "utf8");
      await writeFile(squadFile, squadContent, "utf8");
      await gitAdd(this.path, [projectRelativePath, squadRelativePath]);
      await gitCommit(
        this.path,
        `feat: register project "${options.name}" with Solo Agent ${agent.id}`,
        [projectRelativePath, squadRelativePath],
      );
    } catch (error) {
      // A failed second write or Git step must never leave an orphaned binding:
      // both files and the directory created for them are rolled back together.
      await rm(projectDirectory, { recursive: true, force: true });
      await rm(squadFile, { force: true });
      await gitResetPaths(this.path, [projectRelativePath, squadRelativePath]);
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

async function gitTopLevelOfNearestExisting(
  target: string,
): Promise<string | null> {
  const cwd = await nearestExistingDirectory(target);
  try {
    return await gitTopLevel(cwd);
  } catch {
    return null;
  }
}

/**
 * A Home Repo path may not exist yet. Git still needs an existing directory to
 * answer `rev-parse`, so walk up until one resolves.
 */
async function nearestExistingDirectory(target: string): Promise<string> {
  let current = path.resolve(target);
  while (true) {
    if (await directoryExists(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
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

async function directoryExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}
