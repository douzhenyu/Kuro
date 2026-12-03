import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  parseFrontmatter,
  slugifyDocumentId,
  type HarnessId,
  type KnowledgeDoc,
  type KnowledgeDocKind,
} from "@kuro/core";
import { serializeDocument } from "../documents.ts";
import { isPathInside } from "../paths.ts";
import { starterFiles } from "../starter.ts";
import { HomeGit } from "./git.ts";
import { discoverSkillsV2, type DiscoveredSkillV2 } from "./skills.ts";

/** A Home Repo document whose path is outside the readable knowledge surface. */
export class HomeContextReadError extends Error {
  readonly relativePath: string;
  constructor(relativePath: string, message: string) {
    super(`Refusing to read Home Repo path ${relativePath}: ${message}`);
    this.name = "HomeContextReadError";
    this.relativePath = relativePath;
  }
}

export interface HomeStoreV2Options {
  homeRepoPath: string;
  externalSkillsDirs?: readonly string[];
}

/** A reusable Agent persona discovered under `agents/`. */
export interface HomeAgentV2 {
  id: string; name: string; role: string; harness: HarnessId; permissionMode: string;
  instructions: string; relativePath: string; locked: boolean;
  skills: string[]; model?: string; args: string[]; worktreePreference: string;
  rawMarkdown: string; revision: string;
}

/** A saved Squad blueprint discovered under `squads/`. */
export interface HomeSquadV2 {
  id: string; name: string; leader: string; members: string[]; description: string;
  body: string; relativePath: string; rawMarkdown: string; revision: string;
}

export interface SaveSquadBlueprintInput {
  id: string; name: string; leader: string; members: string[]; description: string; body: string;
}

export interface SavedSquadBlueprint { id: string; relativePath: string; commit: string | null }

export interface MigrateHabitsResult { migrated: string[]; skipped: string[] }

/** Every directory the Brain v2 Home Repo layout owns. */
const HOME_DIRECTORIES = ["rules", "skills", "agents", "squads", "projects"] as const;
/** Read-only prefixes the control plane may expose. */
const READABLE_PREFIXES = ["rules/", "habits/", "skills/", "squads/"] as const;
/** Project knowledge is only ever `rules/` and `notes/` under one project dir. */
const PROJECT_READABLE_PREFIX = /^projects\/[^/]+\/(?:rules|notes)\//;
const MAX_CONTEXT_PATH_LENGTH = 1000;
/** A knowledge doc beyond this size is skipped instead of loaded into memory. */
const MAX_KNOWLEDGE_DOC_BYTES = 512 * 1024;

/**
 * The Brain v2 thin storage layer (`brain-v2.md` §2.1): directory is scope.
 * `rules/` and `projects/<dir>/rules/` are inlined, `projects/<dir>/notes/` is
 * on-demand knowledge, `squads/` holds blueprints, and legacy `habits/` stays
 * readable. Project lookup always keys off the `project.md` frontmatter `id`.
 */
export class HomeStoreReads {
  readonly path: string;
  readonly externalSkillsDirs: readonly string[];
  protected readonly git: HomeGit;
  constructor(options: HomeStoreV2Options) {
    this.path = options.homeRepoPath;
    this.externalSkillsDirs = options.externalSkillsDirs ?? [];
    this.git = new HomeGit(options.homeRepoPath);
  }

  head(): Promise<string | null> {
    return this.git.head();
  }

  /**
   * Creates the Git repository and every missing starter asset in ONE commit.
   * An existing document is never overwritten: the starter set is the initial
   * seed of a Home Repo, not a repair pass that could clobber user edits.
   */
  async ensureInitialized(): Promise<{ created: string[]; headCommit: string | null }> {
    await this.git.ensureRepo();
    for (const directory of HOME_DIRECTORIES) await mkdir(path.join(this.path, directory), { recursive: true });
    const created: string[] = [];
    for (const [relativePath, content] of Object.entries(starterFiles())) {
      const absolute = path.join(this.path, ...relativePath.split("/"));
      if (await isRealFile(absolute)) continue;
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, content, "utf8");
      created.push(relativePath);
    }
    const headCommit = created.length === 0
      ? await this.git.head()
      : await this.git.commitPaths(created, "chore(brain-v2): initialize Home Repo v2 layout");
    return { created, headCommit };
  }

  async listGlobalRules(): Promise<KnowledgeDoc[]> {
    const rules = await this.readRuleDirectory("rules", "global", null);
    const seen = new Set(rules.map((rule) => rule.id));
    for (const legacy of await this.readLegacyHabits(null)) if (!seen.has(legacy.id)) rules.push(legacy);
    return sortByPath(rules);
  }

  async resolveProjectDir(projectId: string): Promise<string | null> {
    for (const directory of await this.listProjectDirectories()) {
      const document = await readFrontmatterFile(path.join(this.path, ...directory.split("/"), "project.md"));
      if (document !== null && document.data.id === projectId) return directory;
    }
    return null;
  }

  async listProjectRules(projectId: string): Promise<KnowledgeDoc[]> {
    const directory = await this.resolveProjectDir(projectId);
    if (directory === null) return [];
    const rules = await this.readRuleDirectory(`${directory}/rules`, "project", projectId);
    const seen = new Set(rules.map((rule) => rule.id));
    for (const legacy of await this.readLegacyHabits(projectId)) if (!seen.has(legacy.id)) rules.push(legacy);
    return sortByPath(rules);
  }

  async listProjectNotes(projectId: string): Promise<KnowledgeDoc[]> {
    const directory = await this.resolveProjectDir(projectId);
    if (directory === null) return [];
    const notes: KnowledgeDoc[] = [];
    for (const file of await listMarkdownFiles(path.join(this.path, ...directory.split("/"), "notes"), this.path)) {
      const note = await this.toKnowledgeDoc(file, "note", "project", projectId);
      if (note !== null) notes.push(note);
    }
    return sortByPath(notes);
  }

  async listAgents(): Promise<HomeAgentV2[]> {
    const agents: HomeAgentV2[] = [];
    for (const file of await listMarkdownFiles(path.join(this.path, "agents"), this.path)) {
      const agent = await this.toAgent(file);
      if (agent !== null) agents.push(agent);
    }
    return agents.sort((a, b) => a.id.localeCompare(b.id));
  }
  async findAgent(id: string): Promise<HomeAgentV2 | null> {
    return (await this.listAgents()).find((agent) => agent.id === id) ?? null;
  }

  async listSquads(): Promise<HomeSquadV2[]> {
    const squads: HomeSquadV2[] = [];
    for (const file of await listMarkdownFiles(path.join(this.path, "squads"), this.path)) {
      const squad = await this.toSquad(file);
      if (squad !== null) squads.push(squad);
    }
    return squads.sort((a, b) => a.id.localeCompare(b.id));
  }
  async findSquad(id: string): Promise<HomeSquadV2 | null> {
    return (await this.listSquads()).find((squad) => squad.id === id) ?? null;
  }

  discoverSkills(): Promise<DiscoveredSkillV2[]> {
    return discoverSkillsV2(this.path, this.externalSkillsDirs);
  }

  /**
   * Reads one readable knowledge document, optionally at a fixed commit so a
   * compile-time snapshot cannot drift. `project.md` (runtime paths, hooks,
   * verify commands) and `agents/` are configuration, never fetchable context.
   */
  async readContextDocument(relativePath: string, atCommit: string | null = null): Promise<string | null> {
    const segments = this.assertReadablePath(relativePath);
    const relative = segments.join("/");
    const committed = atCommit === null ? null : await this.git.showFile(atCommit, relative);
    if (committed !== null) return committed;
    const absolute = path.join(this.path, ...segments);
    if (!isPathInside(absolute, this.path)) throw new HomeContextReadError(relativePath, "path escapes the Home Repo");
    // Reject symlinks on any intermediate directory as well as the leaf file.
    let cursor = this.path;
    for (const [index, segment] of segments.entries()) {
      cursor = path.join(cursor, segment);
      const info = await lstat(cursor).catch(() => null);
      if (info === null || info.isSymbolicLink()) return null;
      if (index === segments.length - 1 && !info.isFile()) return null;
    }
    return readFile(absolute, "utf8");
  }

  async saveSquadBlueprint(input: SaveSquadBlueprintInput): Promise<SavedSquadBlueprint> {
    const id = slugifyDocumentId(input.id.trim() || input.name);
    const relativePath = `squads/${id}.md`;
    const absolute = path.join(this.path, "squads", `${id}.md`);
    await mkdir(path.dirname(absolute), { recursive: true });
    const { name, leader, members, description, body } = input;
    await writeFile(absolute, serializeDocument({ id, name, leader, members, description }, body), "utf8");
    const commit = await this.git.commitPaths([relativePath], `feat(brain-v2): save squad blueprint ${id}`);
    return { id, relativePath, commit };
  }

  /**
   * One-shot, idempotent `habits/ -> rules/` migration. A document with a
   * `projectId` moves into that Project's `rules/`; everything else lands in the
   * global `rules/`. An existing target is never overwritten.
   */
  async migrateLegacyHabitsToRules(): Promise<MigrateHabitsResult> {
    const migrated: string[] = [];
    const skipped: string[] = [];
    for (const file of await listMarkdownFiles(path.join(this.path, "habits"), this.path)) {
      const relativePath = toPosix(path.relative(this.path, file));
      const parsed = await readFrontmatterFile(file);
      const projectId = nonEmptyString(parsed?.data.projectId);
      const baseName = path.posix.basename(relativePath);
      const directory = projectId === null ? null : await this.resolveProjectDir(projectId);
      const target =
        parsed === null
          ? null
          : projectId !== null
            ? directory === null
              ? null
              : `${directory}/rules/${baseName}`
            : parsed.data.scope !== "project"
              ? `rules/${baseName}`
              : null;
      const absolute = target === null ? null : path.join(this.path, ...target.split("/"));
      if (target === null || absolute === null || (await isRealFile(absolute))) {
        skipped.push(relativePath);
        continue;
      }
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, await readFile(file, "utf8"), "utf8");
      migrated.push(target);
    }
    if (migrated.length > 0) {
      await this.git.commitPaths(migrated, "chore(brain-v2): migrate legacy habits/ to rules/");
    }
    return { migrated, skipped };
  }

  protected assertReadablePath(relativePath: string): string[] {
    const raw = relativePath.trim();
    const refuse = (message: string): never => {
      throw new HomeContextReadError(relativePath, message);
    };
    if (raw.length === 0) refuse("path is empty");
    if (raw.length > MAX_CONTEXT_PATH_LENGTH) refuse("path is too long");
    if (raw.startsWith("/") || raw.includes("\\") || raw.includes("\u0000") || /^[A-Za-z]:/.test(raw)) {
      refuse("absolute paths are refused");
    }
    const segments = raw.split("/");
    if (segments.some((segment) => segment === "" || segment === ".." || segment === ".")) refuse("path traversal is refused");
    // `project.md` carries runtime paths, hooks, and verify commands: configuration, never context.
    if (segments[segments.length - 1] === "project.md") refuse("project.md is configuration and cannot be read as context");
    if (!READABLE_PREFIXES.some((prefix) => raw.startsWith(prefix)) && !PROJECT_READABLE_PREFIX.test(raw)) {
      refuse("path is outside the readable knowledge surface");
    }
    return segments;
  }
  protected async readRuleDirectory(relativeDirectory: string, scope: "global" | "project", projectId: string | null): Promise<KnowledgeDoc[]> {
    const rules: KnowledgeDoc[] = [];
    for (const file of await listMarkdownFiles(path.join(this.path, ...relativeDirectory.split("/")), this.path)) {
      const rule = await this.toKnowledgeDoc(file, "rule", scope, projectId);
      if (rule !== null) rules.push(rule);
    }
    return rules;
  }

  /**
   * Legacy `habits/**`, read-only: a global read skips Project documents, a
   * Project read needs an exact match, and an archived Habit stays retired.
   */
  protected async readLegacyHabits(projectId: string | null): Promise<KnowledgeDoc[]> {
    const documents: KnowledgeDoc[] = [];
    for (const file of await listMarkdownFiles(path.join(this.path, "habits"), this.path)) {
      const parsed = await readFrontmatterFile(file);
      if (parsed === null || parsed.data.archived === true) continue;
      const documentProjectId = nonEmptyString(parsed.data.projectId);
      const scoped = documentProjectId !== null || parsed.data.scope === "project";
      if (projectId === null ? scoped : documentProjectId !== projectId) continue;
      const knowledge = await this.toKnowledgeDoc(file, "rule", projectId === null ? "global" : "project", projectId, parsed);
      if (knowledge !== null) documents.push(knowledge);
    }
    return documents;
  }
  protected async toKnowledgeDoc(
    file: string,
    kind: KnowledgeDocKind,
    scope: "global" | "project",
    projectId: string | null,
    preParsed?: ParsedHomeDocument | null,
  ): Promise<KnowledgeDoc | null> {
    const parsed = preParsed ?? (await readFrontmatterFile(file));
    if (parsed === null) return null;
    const raw = await readFile(file, "utf8").catch(() => null);
    if (raw === null) return null;
    const relativePath = toPosix(path.relative(this.path, file));
    const stem = path.posix.basename(relativePath, ".md");
    const updatedAt = nonEmptyString(parsed.data.updatedAt);
    return {
      id: nonEmptyString(parsed.data.id) ?? slugifyDocumentId(stem), kind, scope, projectId, relativePath,
      title: nonEmptyString(parsed.data.title) ?? firstHeading(parsed.body) ?? stem,
      summary: nonEmptyString(parsed.data.summary) ?? truncate(firstParagraph(parsed.body), 140),
      body: parsed.body, locked: parsed.data.locked === true,
      sizeBytes: new TextEncoder().encode(raw).length,
      lineCount: raw.split(/\r?\n/).length,
      ...(updatedAt !== null ? { updatedAt } : {}),
    };
  }
  protected async toAgent(file: string): Promise<HomeAgentV2 | null> {
    const parsed = await readFrontmatterFile(file);
    if (parsed === null) return null;
    const relativePath = toPosix(path.relative(this.path, file));
    const harness = nonEmptyString(parsed.data.harness);
    return {
      id: nonEmptyString(parsed.data.id) ?? slugifyDocumentId(path.posix.basename(relativePath, ".md")),
      name: nonEmptyString(parsed.data.name) ?? nonEmptyString(parsed.data.id) ?? relativePath,
      role: nonEmptyString(parsed.data.role) ?? "", harness: isHarnessId(harness) ? harness : "claude",
      permissionMode: nonEmptyString(parsed.data.permissionMode) ?? "read-only",
      instructions: parsed.body, relativePath, locked: parsed.data.locked === true,
      skills: stringArray(parsed.data.skills),
      ...(nonEmptyString(parsed.data.model) !== null ? { model: nonEmptyString(parsed.data.model)! } : {}),
      args: stringArray(parsed.data.args),
      worktreePreference: nonEmptyString(parsed.data.worktreePreference) ?? "auto",
      rawMarkdown: parsed.raw, revision: contentRevision(parsed.raw),
    };
  }
  protected async toSquad(file: string): Promise<HomeSquadV2 | null> {
    const parsed = await readFrontmatterFile(file);
    if (parsed === null) return null;
    const relativePath = toPosix(path.relative(this.path, file));
    return {
      id: nonEmptyString(parsed.data.id) ?? slugifyDocumentId(path.posix.basename(relativePath, ".md")),
      name: nonEmptyString(parsed.data.name) ?? relativePath,
      leader: nonEmptyString(parsed.data.leader) ?? "", members: stringArray(parsed.data.members),
      description: nonEmptyString(parsed.data.description) ?? "", body: parsed.body, relativePath,
      rawMarkdown: parsed.raw, revision: contentRevision(parsed.raw),
    };
  }
  protected async listProjectDirectories(): Promise<string[]> {
    const entries = await readdir(path.join(this.path, "projects"), { withFileTypes: true }).catch(() => []);
    return entries
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => `projects/${entry.name}`)
      .sort();
  }
}
interface ParsedHomeDocument { data: Record<string, unknown>; body: string; raw: string }

/** The deterministic revision of a Home Repo document (sha256 of its bytes). */
export function contentRevision(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}
/** The kind a readable Home Repo path is surfaced as in `read_context`. */
export function contextDocumentKind(relativePath: string): string {
  if (relativePath.startsWith("skills/")) return "skill";
  if (relativePath.startsWith("squads/")) return "squad";
  if (relativePath.startsWith("projects/")) return relativePath.includes("/notes/") ? "note" : "rule";
  return "rule";
}

async function readFrontmatterFile(file: string): Promise<ParsedHomeDocument | null> {
  let raw: string;
  let info;
  try {
    [raw, info] = await Promise.all([readFile(file, "utf8"), lstat(file)]);
  } catch {
    return null;
  }
  if (!info.isFile() || info.size > MAX_KNOWLEDGE_DOC_BYTES) return null;
  const parsed = parseFrontmatter(raw);
  if (parsed.status === "invalid") return null;
  if (parsed.status === "absent") return { data: {}, body: raw.trim(), raw };
  return { data: parsed.block.data, body: parsed.block.body.trim(), raw };
}

/** Every real, non-symlink Markdown file below `root`, inside `homeRoot`. */
async function listMarkdownFiles(root: string, homeRoot: string): Promise<string[]> {
  if (!(await isRealDirectory(root))) return [];
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith(".md"))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => isPathInside(file, homeRoot))
    .sort();
}

async function statOrNull(target: string) {
  return lstat(target).catch(() => null);
}

async function isRealDirectory(target: string): Promise<boolean> {
  const info = await statOrNull(target);
  return info !== null && info.isDirectory() && !info.isSymbolicLink();
}

async function isRealFile(target: string): Promise<boolean> {
  return (await statOrNull(target))?.isFile() === true;
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function sortByPath(documents: KnowledgeDoc[]): KnowledgeDoc[] {
  return documents.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function firstHeading(body: string): string | null {
  const heading = body.split("\n").map((line) => line.trim()).find((line) => line.startsWith("# "));
  return heading === undefined ? null : heading.slice(2).trim() || null;
}

function firstParagraph(body: string): string {
  const lines = body.split("\n").map((line) => line.trim());
  return lines.find((line) => line.length > 0 && !line.startsWith("#") && line !== "---") ?? "";
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function isHarnessId(value: string | null): value is HarnessId {
  return value === "claude" || value === "codex" || value === "opencode" || value === "pi";
}
