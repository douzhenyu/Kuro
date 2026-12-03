/** An id the Home Repo has no document for. */
export class HomeDocumentNotFoundError extends Error {
  readonly relativePath: string;
  constructor(relativePath: string) {
    super(`Home Repo document not found: ${relativePath}`);
    this.name = "HomeDocumentNotFoundError";
    this.relativePath = relativePath;
  }
}

/** A Project id with no `projects/<dir>/project.md` binding. */
export class ProjectNotFoundError extends Error {
  readonly projectId: string;
  constructor(projectId: string) {
    super(`Project not found: ${projectId}`);
    this.name = "ProjectNotFoundError";
    this.projectId = projectId;
  }
}

/** A Project path that is not a Git checkout. */
export class ProjectPathNotRepositoryError extends Error {
  readonly projectPath: string;
  constructor(projectPath: string) {
    super(`Project path is not a Git repository: ${projectPath}`);
    this.name = "ProjectPathNotRepositoryError";
    this.projectPath = projectPath;
  }
}

/** A Project path that overlaps the Home Repo (which must stay independent). */
export class ProjectPathConflictError extends Error {
  readonly projectPath: string;
  readonly homeRepoPath: string;
  constructor(projectPath: string, homeRepoPath: string) {
    super(`Project path ${projectPath} equals, encloses, or is enclosed by the Home Repo ${homeRepoPath}`);
    this.name = "ProjectPathConflictError";
    this.projectPath = projectPath;
    this.homeRepoPath = homeRepoPath;
  }
}

/** A Home Repo path that a symlink would redirect outside the repository. */
export class HomeRepoSymlinkEscapeError extends Error {
  readonly homeRepoPath: string;
  readonly targetPath: string;
  readonly linkPath: string;
  constructor(homeRepoPath: string, targetPath: string, linkPath: string) {
    super(`Home Repo path ${targetPath} escapes ${homeRepoPath} through symlink ${linkPath}`);
    this.name = "HomeRepoSymlinkEscapeError";
    this.homeRepoPath = homeRepoPath;
    this.targetPath = targetPath;
    this.linkPath = linkPath;
  }
}

/** A document id that already exists and may not be overwritten. */
export class HomeDocumentExistsError extends Error {
  readonly relativePath: string;
  constructor(relativePath: string) {
    super(`Home Repo document already exists: ${relativePath}`);
    this.name = "HomeDocumentExistsError";
    this.relativePath = relativePath;
  }
}

export class AgentNotFoundError extends HomeDocumentNotFoundError {
  constructor(agentId: string) {
    super(`agents/${agentId}.md`);
    this.name = "AgentNotFoundError";
  }
}

export class SquadNotFoundError extends HomeDocumentNotFoundError {
  constructor(squadId: string) {
    super(`squads/${squadId}.md`);
    this.name = "SquadNotFoundError";
  }
}

export class AgentExistsError extends HomeDocumentExistsError {
  constructor(agentId: string) {
    super(`agents/${agentId}.md`);
    this.name = "AgentExistsError";
  }
}

export class SquadExistsError extends HomeDocumentExistsError {
  constructor(squadId: string) {
    super(`squads/${squadId}.md`);
    this.name = "SquadExistsError";
  }
}

/** An Evolution target that the Home Repo does not own. */
export class EvolutionTargetNotFoundError extends Error {
  readonly relativePath: string;
  constructor(relativePath: string) {
    super(`Evolution target not found in the Home Repo: ${relativePath}`);
    this.name = "EvolutionTargetNotFoundError";
    this.relativePath = relativePath;
  }
}

/** A read-only external Skills root that overlaps a writable Kuro root. */
export class ExternalSkillsPathConflictError extends Error {
  readonly directory: string;
  readonly conflictingPath: string;
  constructor(directory: string, conflictingPath: string, reason: string) {
    super(`External Skills directory ${directory} ${reason} (${conflictingPath})`);
    this.name = "ExternalSkillsPathConflictError";
    this.directory = directory;
    this.conflictingPath = conflictingPath;
  }
}

/** A Squad whose leader or members still name the Agent being deleted. */
export class AgentInUseError extends Error {
  readonly agentId: string;
  readonly referencedBy: string;
  constructor(agentId: string, referencedBy: string) {
    super(`Squad ${referencedBy} still references Agent ${agentId}`);
    this.name = "AgentInUseError";
    this.agentId = agentId;
    this.referencedBy = referencedBy;
  }
}

/** A reusable Squad a registered Project still binds to. */
export class SquadInUseError extends Error {
  readonly squadId: string;
  readonly reason: string;
  constructor(squadId: string, reason: string) {
    super(`Squad ${squadId} is in use: ${reason}`);
    this.name = "SquadInUseError";
    this.squadId = squadId;
    this.reason = reason;
  }
}

/** A lock toggle whose expected revision no longer matches the document. */
export class DocumentConflictError extends Error {
  readonly relativePath: string;
  constructor(relativePath: string) {
    super(`Home Repo document ${relativePath} changed since it was read`);
    this.name = "DocumentConflictError";
    this.relativePath = relativePath;
  }
}
