import { stat } from "node:fs/promises";
import type {
  MissionIntegrationDiff,
  MissionIntegrationRecord,
  MissionTokenUsage,
  OpenExternalResult,
  OpenExternalTarget,
  ProjectFileOverlap,
  WorkerRunDiff,
} from "@kuro/core";
import {
  detectProjectFileOverlaps,
  isInflightTaskState,
  isTerminalMissionState,
  latestChangeSetPerTask,
  summarizeMissionTokenUsage,
} from "@kuro/core";
import { IntegrationUnavailableError } from "./commander/errors.ts";
import { WorkerRunNotFoundError } from "./commander/dispatch.ts";
import type { ExternalLauncher } from "./externalLauncher.ts";
import { git, gitHead } from "./git.ts";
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

/** Diff hygiene shared by every read-only review surface (ADR-0010). */
const SAFE_DIFF_FLAGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--ignore-submodules=none",
] as const;

/**
 * Read models and safe host actions the Desktop Workbench needs but that are
 * not themselves Mission transitions: live cross-Mission overlap advisories,
 * per-Mission token usage, the integrated diff, the live Worker Run diff, and
 * opening the Integration worktree in an external editor or terminal.
 *
 * Everything here is derived from authoritative Daemon state; the UI never
 * recomputes a number the Daemon can answer, and a worktree path can only ever
 * be a validated Daemon-managed checkout.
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
   * each Task's CURRENT ChangeSet plus the write scopes of Tasks that are still
   * in flight and a pending Dispatch Plan; superseded ChangeSets and
   * terminal Missions never produce an advisory.
   */
  projectFileOverlaps(projectId: string): ProjectFileOverlap[] {
    const claims = this.store
      .listMissions(projectId)
      .filter((mission) => !isTerminalMissionState(mission.state))
      .map((mission) => {
        const files = new Set<string>();
        for (const changeSet of latestChangeSetPerTask(
          this.store.listChangeSets(mission.id),
        )) {
          for (const file of changeSet.changedFiles) files.add(file);
        }
        for (const task of this.store.listTasks(mission.id)) {
          if (!isInflightTaskState(task.state)) continue;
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
    const { integration, directory } = await this.integrationWorktree(missionId);
    const configArgs = await safeDiffConfigArgs(directory);
    const patch = await git(
      directory,
      [
        ...configArgs,
        "diff",
        ...SAFE_DIFF_FLAGS,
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
   * The reviewable diff of one Worker Run attempt: its committed ChangeSet once
   * one exists, otherwise the live isolated worktree (so the Worker drawer shows
   * progress before delivery). Untracked files are reported as a summary because
   * staging them would mutate the running attempt's index.
   */
  async workerRunDiff(
    missionId: string,
    workerRunId: string,
  ): Promise<WorkerRunDiff> {
    const workerRun = this.store.getWorkerRun(workerRunId);
    if (!workerRun || workerRun.missionId !== missionId) {
      throw new WorkerRunNotFoundError(workerRunId);
    }
    const changeSet = this.store.getChangeSetByWorkerRun(workerRunId);
    if (changeSet !== null) {
      return {
        missionId,
        workerRunId,
        source: "changeset",
        baseCommit: changeSet.baseCommit,
        headCommit: changeSet.headCommit,
        changedFiles: changeSet.changedFiles,
        untrackedFiles: [],
        patch: changeSet.patch,
      };
    }
    const empty: WorkerRunDiff = {
      missionId,
      workerRunId,
      source: "none",
      baseCommit: workerRun.baseCommit,
      headCommit: null,
      changedFiles: [],
      untrackedFiles: [],
      patch: "",
    };
    // `worktreePath` is persisted BEFORE Git creates the checkout (crash
    // evidence), while `baseCommit` is only recorded once provisioning and
    // context preparation finished. Without a base the directory may still be
    // mid-checkout, so a diff now would falsely report every file as deleted.
    if (workerRun.worktreePath === null || workerRun.baseCommit === null) {
      return empty;
    }
    const directory = canonicalPath(workerRun.worktreePath);
    if (!isPathInside(directory, this.worktreesRoot)) {
      return empty;
    }
    if (!(await isDirectory(directory))) return empty;

    // `git diff <base>` compares the base commit against the working tree, so a
    // running attempt's uncommitted edits are visible without touching its index.
    const base = workerRun.baseCommit;
    const configArgs = await safeDiffConfigArgs(directory);
    const patch = await git(
      directory,
      [...configArgs, "diff", ...SAFE_DIFF_FLAGS, base],
      { trim: false },
    );
    const changedFiles = await git(
      directory,
      [...configArgs, "diff", ...SAFE_DIFF_FLAGS, "--name-only", "-z", base],
      { trim: false },
    ).then(splitNul);
    const untrackedFiles = await git(
      directory,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      { trim: false },
    ).then(splitNul);
    const headCommit = await gitHead(directory);
    return {
      missionId,
      workerRunId,
      source: "worktree",
      baseCommit: workerRun.baseCommit,
      headCommit,
      changedFiles: [...new Set([...changedFiles, ...untrackedFiles])].sort(),
      untrackedFiles,
      patch,
    };
  }

  /**
   * Opens the Mission's Integration worktree in an external editor or terminal.
   * The path comes from the Daemon's own integration record and must be a real
   * directory inside the managed worktrees root: the request body can never
   * name a directory, no shell string is ever formed, and no file manager is
   * launched as a stand-in for an editor.
   */
  async openExternal(
    missionId: string,
    target: OpenExternalTarget,
  ): Promise<OpenExternalResult> {
    const { directory } = await this.integrationWorktree(missionId);
    await this.launcher.open(target, directory);
    return { missionId, target, path: directory, launched: true };
  }

  /**
   * Resolves a Mission's merged Integration checkout once. Both the diff and the
   * external open read the same authoritative record and the same validations,
   * so the two surfaces can never disagree about which directory is real.
   */
  private async integrationWorktree(
    missionId: string,
  ): Promise<{ integration: MissionIntegrationRecord; directory: string }> {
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
    return { integration, directory };
  }
}

/**
 * Neutralizes every repository-local content filter before a read-only diff.
 * `--no-textconv`/`--no-ext-diff` do NOT disable `.gitattributes` clean/process
 * filters, which are configured commands Git would execute while comparing the
 * worktree; a target repository must never get code execution out of a review.
 */
async function safeDiffConfigArgs(directory: string): Promise<string[]> {
  const args = [
    "-c",
    // Git hooks are never part of a diff, but pin the device path defensively.
    `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
    "-c",
    "diff.external=",
  ];
  // Read both the common repository config and a per-worktree config (only
  // present when the repository enabled `extensions.worktreeConfig`).
  const configs = await Promise.all([
    git(directory, ["config", "--local", "--list"]).catch(() => ""),
    git(directory, ["config", "--worktree", "--list"]).catch(() => ""),
  ]);
  const filters = new Map<string, Set<string>>();
  for (const line of configs.join("\n").split("\n")) {
    const key = line.split("=", 1)[0]?.trim() ?? "";
    const match = /^filter\.(.+)\.(clean|process|smudge|required)$/.exec(key);
    if (match === null) continue;
    const name = match[1]!;
    const attribute = match[2]!;
    const attributes = filters.get(name) ?? new Set<string>();
    attributes.add(attribute);
    filters.set(name, attributes);
  }
  for (const name of [...filters.keys()].sort()) {
    for (const attribute of ["clean", "process", "smudge"]) {
      args.push("-c", `filter.${name}.${attribute}=`);
    }
    args.push("-c", `filter.${name}.required=false`);
  }
  return args;
}

function splitNul(output: string): string[] {
  return output.split("\0").filter((entry) => entry.length > 0);
}

async function isDirectory(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}
