import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { DomainError } from "@kuro/core";
import type {
  CreateProjectInput,
  HarnessId,
  ProjectRecord,
  UpdateProjectInput,
} from "@kuro/core";
import { gitEnclosingRepository } from "../kernel/git/index.ts";
import {
  RuntimeStoreIsolationError,
  canonicalPath,
  isPathInside,
} from "../kernel/paths.ts";

/**
 * The Project registry (`control-plane.md` §5).
 *
 * A Project is a registered local Git repository, and this table replaces the
 * old Git-backed "Home Repo" entirely: one `state.db` row per Project, no
 * Markdown frontmatter, no second repository, no lock protocol. The only
 * authority about a Project's own conventions is the repository itself (for
 * example its `AGENTS.md`), which the runtime reads directly.
 */

/** A registered Project that no longer exists (or was never registered). */
export class ProjectNotFoundError extends DomainError {
  readonly projectId: string;

  constructor(projectId: string) {
    super(404, "project_not_found", `Project not found: ${projectId}`);
    this.projectId = projectId;
  }
}

/** The given directory is not the top level of a Git work tree. */
export class ProjectPathNotRepositoryError extends DomainError {
  readonly projectPath: string;

  constructor(projectPath: string) {
    super(
      400,
      "project_not_repository",
      `Not a Git repository work tree: ${projectPath}`,
    );
    this.projectPath = projectPath;
  }
}

/** Another Project is already registered at the same canonical path. */
export class ProjectPathConflictError extends DomainError {
  readonly projectPath: string;

  constructor(projectPath: string) {
    super(
      409,
      "project_path_conflict",
      `A Project is already registered at ${projectPath}`,
    );
    this.projectPath = projectPath;
  }
}

export interface ProjectStoreOptions {
  /** Used to prove the runtime store and a Project never nest inside one another. */
  stateDbPath?: string;
  /** Injectable clock, so a deterministic test can pin timestamps. */
  now?: () => string;
  /** Injectable id generator; the default derives a readable, unique slug. */
  idFactory?: () => string;
}

const PROJECTS_DDL = `
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    default_harness TEXT NOT NULL DEFAULT 'claude',
    setup_hook TEXT,
    shared_dirs_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

const DEFAULT_HARNESS: HarnessId = "claude";

interface ProjectRow {
  id: string;
  name: string;
  path: string;
  default_harness: string;
  setup_hook: string | null;
  shared_dirs_json: string;
  created_at: string;
  updated_at: string;
}

export class ProjectStore {
  private readonly db: DatabaseSync;
  private readonly stateDbPath: string | null;
  private readonly now: () => string;
  private readonly idFactory: (() => string) | null;

  constructor(db: DatabaseSync, options: ProjectStoreOptions = {}) {
    this.db = db;
    this.stateDbPath = options.stateDbPath ? path.resolve(options.stateDbPath) : null;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? null;
    this.db.exec(PROJECTS_DDL);
  }

  /**
   * Registers one repository.
   *
   * The canonical PATH is authoritative: it is the Git top level (never a
   * subdirectory of the repository), resolved through symlinks, so two aliases
   * of the same checkout can never become two Projects. A directory outside a
   * work tree is refused, and so is a registration that would nest the runtime
   * store inside the Project or the Project inside the store.
   */
  async create(input: CreateProjectInput): Promise<ProjectRecord> {
    const requested = path.resolve(input.path);
    const repository = await gitEnclosingRepository(requested);
    if (repository === null || repository.kind !== "worktree") {
      throw new ProjectPathNotRepositoryError(requested);
    }
    const canonical = canonicalPath(repository.root);
    this.assertIsolation(canonical);
    if (this.getByPath(canonical) !== null) {
      throw new ProjectPathConflictError(canonical);
    }

    const timestamp = this.now();
    const id = this.idFactory?.() ?? this.deriveId(input.name, canonical);
    const sharedDirectories = [...(input.sharedDirectories ?? [])];
    this.db
      .prepare(
        `INSERT INTO projects
           (id, name, path, default_harness, setup_hook, shared_dirs_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        canonical,
        input.defaultHarness ?? DEFAULT_HARNESS,
        input.setupHook ?? null,
        JSON.stringify(sharedDirectories),
        timestamp,
        timestamp,
      );

    const created = this.get(id);
    if (created === null) {
      // The insert is in this connection's own transaction boundary; a missing
      // row here means the store is corrupt, not that the caller did anything
      // wrong.
      throw new ProjectNotFoundError(id);
    }
    return created;
  }

  get(projectId: string): ProjectRecord | null {
    const row = this.db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .get(projectId) as ProjectRow | undefined;
    return row === undefined ? null : toRecord(row);
  }

  require(projectId: string): ProjectRecord {
    const project = this.get(projectId);
    if (project === null) throw new ProjectNotFoundError(projectId);
    return project;
  }

  /** Looks a Project up by its canonical path (the registry's unique key). */
  getByPath(projectPath: string): ProjectRecord | null {
    const canonical = canonicalPath(projectPath);
    const row = this.db
      .prepare("SELECT * FROM projects WHERE path = ?")
      .get(canonical) as ProjectRow | undefined;
    return row === undefined ? null : toRecord(row);
  }

  list(): ProjectRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM projects ORDER BY created_at ASC, id ASC")
      .all() as unknown as ProjectRow[];
    return rows.map(toRecord);
  }

  update(projectId: string, input: UpdateProjectInput): ProjectRecord {
    const existing = this.require(projectId);
    const name = input.name ?? existing.name;
    const defaultHarness = input.defaultHarness ?? existing.defaultHarness;
    const setupHook = input.setupHook === undefined ? existing.setupHook : input.setupHook;
    const sharedDirectories =
      input.sharedDirectories === undefined
        ? existing.sharedDirectories
        : [...input.sharedDirectories];
    this.db
      .prepare(
        `UPDATE projects
            SET name = ?, default_harness = ?, setup_hook = ?, shared_dirs_json = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        name,
        defaultHarness,
        setupHook,
        JSON.stringify(sharedDirectories),
        this.now(),
        projectId,
      );
    return this.require(projectId);
  }

  /**
   * Forgets a Project. Threads and their timeline rows are owned by the runtime
   * module; the caller deletes those first, so a missing Project row is the only
   * failure mode here.
   */
  delete(projectId: string): void {
    this.require(projectId);
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
  }

  /**
   * The runtime store and a Project checkout may never contain one another: the
   * store holds the control token, and a Project is a directory Kuro hands to an
   * Agent.
   */
  private assertIsolation(canonicalProjectPath: string): void {
    const stateDbPath = this.stateDbPath;
    if (stateDbPath === null) return;
    const stateDirectory = path.dirname(stateDbPath);
    if (isPathInside(stateDbPath, canonicalProjectPath)) {
      throw new RuntimeStoreIsolationError(
        stateDbPath,
        canonicalProjectPath,
        "the Project checkout",
      );
    }
    if (isPathInside(canonicalProjectPath, stateDirectory)) {
      throw new RuntimeStoreIsolationError(
        stateDbPath,
        canonicalProjectPath,
        "the runtime state directory",
      );
    }
  }

  /** A readable, unique id derived from the Project's own name and path. */
  private deriveId(name: string, canonicalProjectPath: string): string {
    const base =
      slug(name) || slug(path.basename(canonicalProjectPath)) || "project";
    let candidate = base;
    let suffix = 2;
    while (this.get(candidate) !== null) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    return candidate;
  }
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60);
}

function toRecord(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    defaultHarness: row.default_harness as HarnessId,
    setupHook: row.setup_hook ?? null,
    sharedDirectories: parseSharedDirectories(row.shared_dirs_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseSharedDirectories(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) {
      return parsed.filter((entry): entry is string => typeof entry === "string");
    }
  } catch {
    // A row written by an older build stores no usable list.
  }
  return [];
}
