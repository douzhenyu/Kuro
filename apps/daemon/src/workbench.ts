import { stat } from "node:fs/promises";
import type {
  MissionIntegrationDiff,
  MissionTokenUsage,
  OpenExternalResult,
  OpenExternalTarget,
  ProjectFileOverlap,
} from "@kuro/core";
import {
  detectProjectFileOverlaps,
  isTerminalMissionState,
  summarizeMissionTokenUsage,
} from "@kuro/core";
import { IntegrationUnavailableError } from "./commander/errors.ts";
import type { ExternalLauncher } from "./externalLauncher.ts";
import { git } from "./git.ts";
import { canonicalPath, isPathInside } from "./paths.ts";
import type { RuntimeStore } from "./store.ts";

/** The Integration worktree is not an arbitrary directory the Daemon may open. */
export class ExternalPathUnsafeError extends Error {
  readonly directory: string;

  constructor(directory: string, reason: string) {
    super(
      `Refusing to open ${directory}: ${reason}. Only a Mission's own Integration worktree may be opened.`,
    );
    this.name = "ExternalPathUnsafeError";
    this.directory = directory;
  }
}

export interface WorkbenchServiceOptions {
  store: RuntimeStore;
  /** The Daemon-managed root every Integration worktree lives inside. */
  worktreesRoot: string;
  launcher: ExternalLauncher;
}

/**
 * Read models and safe host actions the Desktop Workbench needs but that are
 * not themselves Mission transitions: live cross-Mission overlap advisories,
 * per-Mission token usage, the integrated diff, and opening the Integration
 * worktree in an external editor or terminal.
 *
 * Everything here is derived from authoritative Daemon state; the UI never
 * recomputes a number the Daemon can answer, and the external-open path can only
 * ever be a validated Integration worktree.
 */
export class WorkbenchService {
  private readonly store: RuntimeStore;
  private readonly worktreesRoot: string;
  private readonly launcher: ExternalLauncher;

  constructor(options: WorkbenchServiceOptions) {
    this.store = options.store;
    this.worktreesRoot = canonicalPath(options.worktreesRoot);
    this.launcher = options.launcher;
  }

  /**
   * Files claimed by two or more concurrent Missions of one Project. Claims are
   * the authoritative ChangeSets plus each Mission's planned write scopes
   * (Task write scopes and a pending Dispatch Plan), so an overlap is visible
   * before any Worker Run delivers.
   */
  projectFileOverlaps(projectId: string): ProjectFileOverlap[] {
    const claims = this.store
      .listMissions(projectId)
      .filter((mission) => !isTerminalMissionState(mission.state))
      .map((mission) => {
        const files = new Set<string>();
        for (const changeSet of this.store.listChangeSets(mission.id)) {
          for (const file of changeSet.changedFiles) files.add(file);
        }
        for (const task of this.store.listTasks(mission.id)) {
          for (const file of task.writeScope) files.add(file);
        }
        const plan = this.store.latestMissionPlan(mission.id);
        if (plan !== null && plan.state === "pending") {
          for (const dispatch of plan.dispatches) {
            for (const file of dispatch.writeScope) files.add(file);
          }
        }
        return { missionId: mission.id, files: [...files] };
      });
    return detectProjectFileOverlaps(claims);
  }

  /** Leader turns, every Worker Run attempt, and compiled context, in one row. */
  missionTokenUsage(missionId: string): MissionTokenUsage {
    return summarizeMissionTokenUsage({
      missionId,
      events: this.store.listEvents(missionId),
      snapshots: this.store.listContextSnapshots(missionId),
    });
  }

  /**
   * The unified diff of the Integration Branch, produced by Git from the
   * authoritative record so the UI renders the real delivery.
   */
  async integrationDiff(missionId: string): Promise<MissionIntegrationDiff> {
    if (this.store.getMission(missionId) === null) {
      throw new IntegrationUnavailableError(
        missionId,
        "the Mission does not exist",
      );
    }
    const integration = this.store.getMissionIntegration(missionId);
    if (integration === null || integration.state !== "merged") {
      throw new IntegrationUnavailableError(
        missionId,
        "it has no merged integration yet",
      );
    }
    if (integration.worktreePath === null) {
      throw new IntegrationUnavailableError(
        missionId,
        "its Integration worktree is no longer on disk",
      );
    }
    const directory = canonicalPath(integration.worktreePath);
    if (!isPathInside(directory, this.worktreesRoot)) {
      throw new IntegrationUnavailableError(
        missionId,
        "its Integration worktree is outside the Daemon-managed worktrees root",
      );
    }
    if (!(await isDirectory(directory))) {
      throw new IntegrationUnavailableError(
        missionId,
        "its Integration worktree is no longer on disk",
      );
    }
    const patch = await git(
      directory,
      [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-renames",
        "--ignore-submodules=none",
        integration.baseCommit,
        integration.headCommit,
      ],
      { trim: false },
    );
    return {
      missionId,
      integrationBranch: integration.branch,
      baseCommit: integration.baseCommit,
      headCommit: integration.headCommit,
      changedFiles: integration.changedFiles,
      patch,
    };
  }

  /**
   * Opens the Mission's Integration worktree in an external editor or terminal.
   * The path comes from the Daemon's own integration record and must be a real
   * directory inside the managed worktrees root: the request body can never
   * name a directory, and no shell string is ever formed.
   */
  async openExternal(
    missionId: string,
    target: OpenExternalTarget,
  ): Promise<OpenExternalResult> {
    const integration = this.store.getMissionIntegration(missionId);
    if (integration === null || integration.state !== "merged") {
      throw new IntegrationUnavailableError(
        missionId,
        "it has no merged integration to open",
      );
    }
    if (integration.worktreePath === null) {
      throw new IntegrationUnavailableError(
        missionId,
        "its Integration worktree has already been reclaimed",
      );
    }
    const directory = canonicalPath(integration.worktreePath);
    if (!isPathInside(directory, this.worktreesRoot)) {
      throw new ExternalPathUnsafeError(
        integration.worktreePath,
        "the path is outside the Daemon-managed worktrees root",
      );
    }
    if (!(await isDirectory(directory))) {
      throw new IntegrationUnavailableError(
        missionId,
        "its Integration worktree is no longer on disk",
      );
    }
    await this.launcher.open(target, directory);
    return { missionId, target, path: directory, launched: true };
  }
}

async function isDirectory(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}
