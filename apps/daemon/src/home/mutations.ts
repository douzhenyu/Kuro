import { lstat, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  EvolutionGuardrailError, planEvolutionDelta, splitFrontmatter, slugifyDocumentId, validateEvolutionWrite,
  type EvolutionTargetDocument, type KnowledgeDoc,
} from "@kuro/core";
import { parseMarkdownFrontmatter, serializeDocument } from "../documents.ts";
import { gitTopLevel } from "../git.ts";
import { canonicalPath, isPathInside } from "../paths.ts";
import { HomeStoreReads, contentRevision, type HomeAgentV2 } from "./reads.ts";
import type {
  ApplyEvolutionWriteInput, ApplyEvolutionWriteResult, HomeProjectV2, HomeReposSnapshotV2,
  RegisterProjectInputV2, RegisterProjectResultV2, SaveAgentInputV2, SeedRuleInput, SeedRuleResult,
} from "./types.ts";
import {
  AgentExistsError, AgentInUseError, DocumentConflictError, EvolutionTargetNotFoundError, HomeDocumentExistsError,
  HomeDocumentNotFoundError, HomeRepoSymlinkEscapeError, ProjectNotFoundError, ProjectPathConflictError,
  ProjectPathNotRepositoryError, SquadInUseError,
} from "./errors.ts";

const WRITABLE = [
  /^rules\/[^/]+\.md$/, /^habits\/[^/]+\/[^/]+\.md$/, /^agents\/[^/]+\.md$/, /^squads\/[^/]+\.md$/,
  /^projects\/[^/]+\/(?:rules|notes)\/[^/]+\.md$/, /^projects\/[^/]+\/project\.md$/, /^projects\/[^/]+\/[^/]+\.md$/,
] as const;

export class HomeStoreMutationsV2 extends HomeStoreReads {
  async listProjects(): Promise<HomeProjectV2[]> {
    const projects: HomeProjectV2[] = [];
    for (const directory of await this.listProjectDirectories()) {
      const project = await this.toProject(directory);
      if (project !== null) projects.push(project);
    }
    return projects.sort((a, b) => a.id.localeCompare(b.id));
  }

  async findProject(id: string): Promise<HomeProjectV2 | null> {
    const directory = await this.resolveProjectDir(id);
    return directory === null ? null : this.toProject(directory);
  }

  async registerProject(input: RegisterProjectInputV2): Promise<RegisterProjectResultV2> {
    const repositoryPath = await gitTopLevel(input.path).catch(() => { throw new ProjectPathNotRepositoryError(input.path); });
    if (overlaps(repositoryPath, this.path)) throw new ProjectPathConflictError(repositoryPath, this.path);
    const existing = (await this.listProjects()).find((p) => canonicalPath(p.path) === canonicalPath(repositoryPath));
    if (existing !== undefined) return { project: existing, created: false };
    const id = slugifyDocumentId(input.id ?? input.name) || `project-${Date.now().toString(36)}`;
    const mode = input.mode ?? (input.squad === undefined ? "solo" : "squad");
    const content = serializeDocument({
      id, name: input.name, path: repositoryPath, squad: input.squad ?? `squad-${id}`,
      leader: input.leader ?? "solo-engineer", mode,
      ...(input.setupHook !== undefined ? { setupHook: input.setupHook } : {}),
      ...(input.sharedDirectories !== undefined && input.sharedDirectories.length > 0 ? { sharedDirectories: [...input.sharedDirectories] } : {}),
      ...(input.verifyCommand !== undefined ? { verifyCommand: input.verifyCommand } : {}),
      registeredAt: new Date().toISOString(),
    }, `# ${input.name}\n\nRegistered by Kuro. Kuro never writes configuration into this repository.`);
    await this.writeCommit([{ relativePath: `projects/${id}/project.md`, content }], `feat(project): register "${input.name}"`);
    const project = await this.findProject(id);
    if (project === null) throw new ProjectNotFoundError(id);
    return { project, created: true };
  }

  async saveAgent(input: SaveAgentInputV2): Promise<HomeAgentV2> {
    const id = slugifyDocumentId(input.id ?? input.name);
    const relativePath = `agents/${id}.md`;
    if (await exists(this.absolute(relativePath))) throw new AgentExistsError(id);
    await this.writeCommit([{ relativePath, content: agentDocument(id, input) }], `feat(agent): add "${input.name}"`);
    const agent = await this.toAgent(this.absolute(relativePath));
    if (agent === null) throw new HomeDocumentNotFoundError(relativePath);
    return agent;
  }

  /** Overwrites one existing Agent document; `main` and every role are editable. */
  async updateAgent(id: string, input: SaveAgentInputV2): Promise<HomeAgentV2> {
    const slug = slugifyDocumentId(id);
    const relativePath = `agents/${slug}.md`;
    if (!(await exists(this.absolute(relativePath)))) throw new HomeDocumentNotFoundError(relativePath);
    await this.writeCommit([{ relativePath, content: agentDocument(slug, input) }], `feat(agent): update "${input.name}"`);
    const agent = await this.toAgent(this.absolute(relativePath));
    if (agent === null) throw new HomeDocumentNotFoundError(relativePath);
    return agent;
  }

  async deleteAgent(id: string): Promise<void> {
    const relativePath = `agents/${id}.md`;
    if (!(await exists(this.absolute(relativePath)))) throw new HomeDocumentNotFoundError(relativePath);
    const inUse = (await this.listSquads()).find((squad) => squad.leader === id || squad.members.includes(id));
    if (inUse !== undefined) throw new AgentInUseError(id, inUse.id);
    await this.git.removePaths([relativePath], `feat(agent): remove ${id}`);
  }

  async deleteSquad(id: string): Promise<void> {
    const relativePath = `squads/${id}.md`;
    if (!(await exists(this.absolute(relativePath)))) throw new HomeDocumentNotFoundError(relativePath);
    const bound = (await this.listProjects()).find((project) => project.squad === id);
    if (bound !== undefined) throw new SquadInUseError(id, `Project ${bound.id} is bound to it`);
    await this.git.removePaths([relativePath], `feat(squad): remove ${id}`);
  }

  async setLocked(relativePath: string, locked: boolean, expectedRevision?: string): Promise<string> {
    assertWritablePath(relativePath);
    const raw = await readFile(this.absolute(relativePath), "utf8").catch(() => { throw new HomeDocumentNotFoundError(relativePath); });
    if (expectedRevision !== undefined && contentRevision(raw) !== expectedRevision) throw new DocumentConflictError(relativePath);
    const next = withLockFlag(raw, locked);
    await this.writeCommit([{ relativePath, content: next }], `chore(home): ${locked ? "lock" : "unlock"} ${relativePath}`);
    return next;
  }

  async snapshot(): Promise<HomeReposSnapshotV2> {
    const [headCommit, rules, skills, agents, squads, projects] = await Promise.all([
      this.head(), this.listGlobalRules(), this.discoverSkills(), this.listAgents(), this.listSquads(), this.listProjects(),
    ]);
    const notesByProject: Record<string, KnowledgeDoc[]> = {};
    for (const project of projects) notesByProject[project.id] = await this.listProjectNotes(project.id);
    return { homeRepoPath: this.path, headCommit, rules, notesByProject, skills, agents, squads, projects };
  }

  async applyEvolutionWrite(input: ApplyEvolutionWriteInput): Promise<ApplyEvolutionWriteResult> {
    const relativePath = input.relativePath;
    const pretest = validateEvolutionWrite({ relativePath, locked: false, delta: input.delta, currentBody: "x" })
      .filter((violation) => violation.code === "path_escape");
    if (pretest.length > 0) throw new EvolutionGuardrailError(pretest);
    const absolute = path.join(this.path, ...relativePath.split("/"));
    if (!isPathInside(absolute, this.path)) throw new EvolutionGuardrailError([{ code: "path_escape", message: "The target path escapes the Home Repo" }]);
    const raw = await readFile(absolute, "utf8").catch(() => { throw new EvolutionTargetNotFoundError(relativePath); });
    const parsed = parseMarkdownFrontmatter(absolute, raw);
    const locked = parsed.data.locked === true;
    const violations = validateEvolutionWrite({
      relativePath, locked, delta: input.delta, currentBody: parsed.body, currentTotalRuleBytes: await this.totalRuleBytes(),
    });
    if (violations.length > 0) throw new EvolutionGuardrailError(violations);
    const target: EvolutionTargetDocument = {
      kind: "rule", id: path.posix.basename(relativePath, ".md"), relativePath, locked, raw,
      body: parsed.body, title: typeof parsed.data.title === "string" ? parsed.data.title : relativePath,
    };
    const plan = planEvolutionDelta({ target, delta: input.delta });
    if (!plan.ok) throw new EvolutionGuardrailError(plan.violations);
    const baseCommit = (await this.head()) ?? "";
    const commitHash = await this.writeCommit([{ relativePath, content: replaceDocumentBody(raw, plan.body) }], [
      `evolution(rule): ${input.title}`, "", `Kuro-Evolution-Id: ${input.evolutionId}`,
      `Kuro-Evolution-Mission: ${input.missionId}`, `Kuro-Evolution-Project: ${input.projectId}`,
      `Kuro-Evolution-Signal: ${input.signal}`, `Kuro-Evolution-Applied-At: ${input.appliedAt}`,
    ].join("\n"));
    return { commitHash, baseCommit: baseCommit || commitHash, relativePath, diffLines: plan.diffLines, tokenDelta: plan.tokenDelta };
  }

  /** Reads one Home Repo file verbatim, or `null` when it does not exist. */
  readDocument(relativePath: string): Promise<string | null> {
    return readFile(path.join(this.path, ...relativePath.split("/")), "utf8").catch(() => null);
  }

  /** Commits exactly one document; the transitional v1 projection uses it. */
  commitDocument(relativePath: string, content: string, message: string): Promise<string> {
    return this.writeCommit([{ relativePath, content }], message);
  }

  revertCommit(commitHash: string): Promise<string> {
    return this.git.revert(commitHash);
  }

  async seedRule(input: SeedRuleInput): Promise<SeedRuleResult> {
    const id = slugifyDocumentId(input.id);
    const relativePath = `rules/${id}.md`;
    const absolute = this.absolute(relativePath);
    if (await exists(absolute)) throw new HomeDocumentExistsError(relativePath);
    const content = serializeDocument({
      id, title: input.title.slice(0, 120), source: input.source,
      ...(input.transcriptId !== undefined ? { transcriptId: input.transcriptId } : {}),
      ...(input.candidateId !== undefined ? { candidateId: input.candidateId } : {}),
      ...(input.redactions !== undefined && input.redactions.length > 0 ? { redactions: [...input.redactions] } : {}),
      locked: false,
    }, input.rule);
    const baseCommit = (await this.head()) ?? "";
    const commitHash = await this.writeCommit([{ relativePath, content }], [
      `feat(evolution): seed rule ${id}`, "", "Kuro-Evolution-Origin: onboarding", `Kuro-Evolution-Source: ${input.source}`,
      ...(input.transcriptId !== undefined ? [`Kuro-Evolution-History-Transcript: ${input.transcriptId}`] : []),
      ...(input.redactions !== undefined ? [`Kuro-Evolution-Redactions: ${input.redactions.join(",") || "none"}`] : []),
    ].join("\n"));
    const rule = await this.toKnowledgeDoc(absolute, "rule", "global", null);
    if (rule === null) throw new HomeDocumentNotFoundError(relativePath);
    return { rule, relativePath, baseCommit: baseCommit || commitHash, commitHash, rawMarkdown: content };
  }

  private async toProject(directory: string): Promise<HomeProjectV2 | null> {
    const absolute = path.join(this.path, ...directory.split("/"), "project.md");
    const raw = await readFile(absolute, "utf8").catch(() => null);
    if (raw === null) return null;
    const parsed = parseMarkdownFrontmatter(absolute, raw);
    const { id, name, path: projectPath } = parsed.data;
    if (typeof id !== "string" || typeof name !== "string" || typeof projectPath !== "string") return null;
    return {
      id, name, path: projectPath,
      squad: typeof parsed.data.squad === "string" ? parsed.data.squad : `squad-${id}`,
      leader: typeof parsed.data.leader === "string" ? parsed.data.leader : "solo-engineer",
      mode: parsed.data.mode === "squad" ? "squad" : "solo",
      registeredAt: typeof parsed.data.registeredAt === "string" ? parsed.data.registeredAt : new Date(0).toISOString(),
      body: parsed.body, rawMarkdown: raw,
      sharedDirectories: Array.isArray(parsed.data.sharedDirectories)
        ? parsed.data.sharedDirectories.filter((entry): entry is string => typeof entry === "string") : [],
      verifyCommand: typeof parsed.data.verifyCommand === "string" ? parsed.data.verifyCommand : null,
    };
  }

  private async totalRuleBytes(): Promise<number> {
    const entries = await readdir(path.join(this.path, "rules"), { recursive: true, withFileTypes: true }).catch(() => []);
    let total = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      total += (await stat(path.join(entry.parentPath, entry.name)).catch(() => null))?.size ?? 0;
    }
    return total;
  }

  private absolute(relativePath: string): string {
    assertWritablePath(relativePath);
    const absolute = path.join(this.path, ...relativePath.split("/"));
    if (!isPathInside(absolute, this.path)) throw new HomeRepoSymlinkEscapeError(this.path, absolute, relativePath);
    return absolute;
  }

  private async writeCommit(files: readonly { relativePath: string; content: string }[], message: string): Promise<string> {
    for (const file of files) await this.assertSafeWriteTarget(this.absolute(file.relativePath));
    for (const file of files) {
      const absolute = this.absolute(file.relativePath);
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, file.content, "utf8");
    }
    const head = await this.git.commitPaths(files.map((file) => file.relativePath), message);
    if (head === null) throw new Error(`Home Repo commit produced no HEAD (${message})`);
    return head;
  }

  private async assertSafeWriteTarget(absolute: string): Promise<void> {
    if (!isPathInside(absolute, this.path)) throw new HomeRepoSymlinkEscapeError(this.path, absolute, absolute);
    let cursor = this.path;
    for (const segment of path.relative(this.path, absolute).split(path.sep)) {
      cursor = path.join(cursor, segment);
      const info = await lstat(cursor).catch(() => null);
      if (info === null) return;
      if (info.isSymbolicLink()) throw new HomeRepoSymlinkEscapeError(this.path, absolute, cursor);
    }
  }
}

export function assertWritablePath(relativePath: string): void {
  const segments = relativePath.split("/");
  if (
    relativePath.trim().length === 0 || relativePath.startsWith("/") || relativePath.includes("\\") ||
    relativePath.includes("\u0000") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..") ||
    !WRITABLE.some((pattern) => pattern.test(relativePath))
  ) {
    throw new HomeDocumentNotFoundError(relativePath);
  }
}

export function replaceDocumentBody(raw: string, body: string): string {
  const split = splitFrontmatter(raw);
  const eol = split?.lineEnding ?? "\n";
  if (split === null) return `${body.trim()}${eol}`;
  const header = `${split.bom}${split.opening}${eol}${split.frontmatterText}${split.closing}${eol}`;
  return `${header}${eol}${body.trim()}${eol}`;
}

export function withLockFlag(raw: string, locked: boolean): string {
  const split = splitFrontmatter(raw);
  if (split === null) return serializeDocument({ locked }, raw.trim());
  const eol = split.lineEnding;
  const existing = split.frontmatterText;
  const next = /(^|\n)[ \t]*locked[ \t]*:/u.test(existing)
    ? existing.replace(/(^|\n)([ \t]*)locked[ \t]*:[^\n]*/u, (_m, lead: string, indent: string) => `${lead}${indent}locked: ${locked}`)
    : `${existing}${existing === "" || existing.endsWith("\n") ? "" : eol}locked: ${locked}${eol}`;
  return `${split.bom}${split.opening}${eol}${next}${split.closing}${eol}${split.body}`;
}

function agentDocument(id: string, input: SaveAgentInputV2): string {
  return serializeDocument({
    id, name: input.name, role: input.role ?? "", harness: input.harness ?? "claude",
    skills: [...(input.skills ?? [])], permissionMode: input.permissionMode ?? "read-only",
    locked: input.locked ?? false,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.args !== undefined && input.args.length > 0 ? { args: [...input.args] } : {}),
    ...(input.worktreePreference !== undefined && input.worktreePreference !== "auto" ? { worktreePreference: input.worktreePreference } : {}),
  }, input.instructions);
}

function overlaps(left: string, right: string): boolean {
  const a = canonicalPath(left);
  const b = canonicalPath(right);
  return a === b || isPathInside(a, b) || isPathInside(b, a);
}

async function exists(target: string): Promise<boolean> {
  return (await stat(target).catch(() => null))?.isFile() === true;
}
