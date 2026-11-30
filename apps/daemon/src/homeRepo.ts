import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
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
  private readonly now: () => Date;
  private readonly idFactory: () => string;

  constructor(options: HomeRepoOptions) {
    this.path = path.resolve(options.path);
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
    if (enclosingTopLevel === null) {
      await gitInit(this.path);
    }

    const hadHead = (await gitHead(this.path)) !== null;
    const files = starterFiles({
      availableHarnesses: options.availableHarnesses,
    });
    const written: string[] = [];
    for (const [relativePath, content] of Object.entries(files)) {
      const target = path.join(this.path, relativePath);
      if (await fileExists(target)) continue;
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
      written.push(relativePath);
    }

    if (written.length > 0 && (await gitPathsChanged(this.path, written))) {
      await gitAdd(this.path, written);
      await gitCommit(
        this.path,
        hadHead
          ? "chore: add missing starter Home Repo assets"
          : "chore: initialize Kuro Home Repo",
        written,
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
    const existing = (await this.listProjects()).find(
      (project) => project.path === repoPath,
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

    await mkdir(path.join(this.path, "projects", projectId), {
      recursive: true,
    });
    await writeFile(
      path.join(this.path, projectRelativePath),
      serializeDocument(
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
      ),
      "utf8",
    );
    await writeFile(
      path.join(this.path, squadRelativePath),
      serializeDocument(
        {
          id: squadId,
          name: `${options.name} Solo`,
          leader: agent.id,
          members: [],
          description: `Zero-member Solo Squad for Project ${options.name}.`,
        },
        `# ${options.name} Solo\n\nSolo execution: the Leader acts without subordinate members.`,
      ),
      "utf8",
    );

    try {
      await gitAdd(this.path, [projectRelativePath, squadRelativePath]);
      await gitCommit(
        this.path,
        `feat: register project "${options.name}" with Solo Agent ${agent.id}`,
        [projectRelativePath, squadRelativePath],
      );
    } catch (error) {
      await rm(path.join(this.path, projectRelativePath), { force: true });
      await rm(path.join(this.path, squadRelativePath), { force: true });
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
