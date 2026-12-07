import { randomUUID } from "node:crypto";
import {
  HARNESS_CAPABILITY_MATRIX,
  DomainError,
  type AcceptThreadInput,
  type AskHumanInput,
  type CheckpointRecord,
  type ControlToolName,
  type CreateThreadInput,
  type HandoffSubtaskBrief,
  type HarnessStreamEvent,
  type PermissionRequestView,
  type SubtaskRecord,
  type ThreadDetail,
  type ThreadRecord,
  type ThreadState,
  type TimelineItemRecord,
  type UpdateThreadConfigInput,
  type WaitingReason,
  type WorkspaceBranchInfo,
  type WorkspaceDiff,
  type WorkspaceFileContent,
  type WorkspaceFileTree,
} from "@kuro/core";
import type { ControlSession, ControlSessionAuth } from "../kernel/auth.ts";
import { gitHead, gitWorkspaceState } from "../kernel/git/index.ts";
import type { EventLog } from "../kernel/eventLog.ts";
import type { ProjectStore } from "../workspace/projectStore.ts";
import type { WorktreeManager } from "../workspace/worktreeManager.ts";
import type { CheckpointService } from "../workspace/checkpointService.ts";
import type { TerminalService } from "../workspace/terminalService.ts";
import {
  computeWorkspaceDiff,
  revertWorkspaceFile,
} from "../workspace/diffService.ts";
import {
  listWorkspaceBranches,
  listWorkspaceFiles,
  readWorkspaceFile,
} from "../workspace/fileService.ts";
import { assembleTurnContext } from "./contextBuilder.ts";
import type { Delegator } from "./delegator.ts";
import type { PermissionGateService } from "./permissionGate.ts";
import { runAgent, type RunAgentResult, type RunAgentDeps } from "./runAgent.ts";
import { ThreadNotFoundError, ThreadStateError, type ThreadStore } from "./threadStore.ts";

/**
 * The Thread and Turn controller (`control-plane.md` §3.2, §4 `turnRunner.ts`).
 *
 * One Thread runs at most ONE Turn at a time: every new message is serialized
 * behind the active one, an `interrupt` aborts it and still queues the message,
 * and a `delegate` batch keeps the Thread `running` until its follow-up Turn
 * lands. Continuity (fresh / native_resume / handoff) and Checkpoint capture are
 * decided here — never by a Harness and never by the transport layer.
 */

export interface TurnRunnerDeps {
  projects: ProjectStore;
  threads: ThreadStore;
  worktrees: WorktreeManager;
  checkpoints: CheckpointService;
  permissions: PermissionGateService;
  delegator: Delegator;
  terminals: TerminalService;
  eventLog: EventLog;
  auth: ControlSessionAuth;
  runtime: RunAgentDeps;
  now?: () => string;
  idFactory?: () => string;
}

interface TurnJob {
  userPrompt: string;
  /** The timeline `seq` of the item that carries this request. */
  requestSeq?: number;
}

/** The freshest turn tail a `fresh`/`handoff` prompt carries into a session. */
const RECENT_CONTEXT_TURNS = 6;

/**
 * Titles a Thread is created with before the user said anything. The first real
 * message replaces one of these, and only one of these: a title the user (or the
 * Agent) chose is never overwritten.
 */
const PLACEHOLDER_THREAD_TITLES: ReadonlySet<string> = new Set([
  "",
  "new thread",
  "untitled thread",
  "thread",
]);

const AUTO_TITLE_MAX_CHARS = 72;

/**
 * The abort reason of a Turn whose own Harness fenced the session
 * (`delegate` / `ask_human`). It is NOT a user interruption: the Daemon owns the
 * next Turn, so the settlement path must report a clean fence.
 */
const FENCED_TURN_STOP: unique symbol = Symbol("kuro.turn-fenced-stop");

/** How long a deletion waits for an active Turn / delegate batch to unwind. */
const DELETE_SETTLE_TIMEOUT_MS = 5_000;

/** One slice of the wait loop a Turn uses while a delegate batch owns its tree. */
const DELEGATE_WAIT_SLICE_MS = 250;

/** The Thread title derived from a first message: one clean, short line. */
function deriveThreadTitle(message: string): string | null {
  for (const rawLine of message.split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+/gu, " ").trim();
    if (line.length === 0) continue;
    if (line.length <= AUTO_TITLE_MAX_CHARS) return line;
    return `${line.slice(0, AUTO_TITLE_MAX_CHARS - 1).trimEnd()}…`;
  }
  return null;
}

export class TurnRunner {
  private readonly deps: TurnRunnerDeps;
  private readonly now: () => string;
  private readonly idFactory: () => string;
  private readonly activeTurns = new Map<
    string,
    { turnId: string; controller: AbortController }
  >();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly pending = new Set<Promise<void>>();
  private readonly permissionItems = new Map<string, string>();
  /** Threads being deleted: no new Turn may be admitted for them. */
  private readonly deleting = new Set<string>();
  private shuttingDown = false;

  constructor(deps: TurnRunnerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.idFactory = deps.idFactory ?? (() => randomUUID());
  }

  /* -------------------------------------------------------------- Threads */

  async createThread(input: CreateThreadInput): Promise<ThreadRecord> {
    const project = this.deps.projects.require(input.projectId);
    const harnessId = input.harnessId ?? project.defaultHarness;
    const permissionMode = input.permissionMode;
    if (
      permissionMode === "workspace-write" &&
      !HARNESS_CAPABILITY_MATRIX[harnessId].writable
    ) {
      throw new DomainError(
        400,
        "harness_not_writable",
        `Harness ${harnessId} cannot run a workspace-write Thread`,
      );
    }

    const threadId = this.idFactory();
    let worktreePath: string | null = null;
    let branch: string | null = null;
    let baseCommit: string | null = null;
    if (input.workspaceMode === "worktree") {
      const provisioned = await this.deps.worktrees.provisionThreadWorktree({
        threadId,
        projectPath: project.path,
        ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
        ...(project.sharedDirectories.length > 0
          ? { sharedDirectories: project.sharedDirectories }
          : {}),
        ...(project.setupHook !== null && project.setupHook.length > 0
          ? { setupHook: project.setupHook }
          : {}),
      });
      worktreePath = provisioned.worktreePath;
      branch = provisioned.branch;
      baseCommit = provisioned.baseCommit;
    } else {
      baseCommit = await gitHead(project.path);
      branch = (await gitWorkspaceState(project.path)).branch;
    }

    const thread = this.deps.threads.createThread({
      id: threadId,
      projectId: project.id,
      title: input.title ?? `Thread in ${project.name}`,
      workspaceMode: input.workspaceMode,
      worktreePath,
      branch,
      baseCommit,
      harnessId,
      model: input.model ?? null,
      permissionMode,
    });
    this.deps.eventLog.append(thread.id, "thread.created", { thread });
    return thread;
  }

  listThreads(projectId?: string): ThreadRecord[] {
    return this.deps.threads.listThreads(projectId);
  }

  getThread(threadId: string): ThreadRecord | null {
    return this.deps.threads.getThread(threadId);
  }

  getThreadDetail(threadId: string): ThreadDetail | null {
    const thread = this.deps.threads.getThread(threadId);
    if (thread === null) return null;
    return {
      thread,
      items: this.deps.threads.listItems(threadId),
      subtasks: this.deps.threads.listSubtasks(threadId),
      checkpoints: this.deps.checkpoints.list(threadId),
      pendingPermissions: this.deps.permissions.listPending(threadId),
    };
  }

  /**
   * Reconfigures one Thread. A Harness switch clears the native session handle
   * (so the next Turn cannot resume a session the new Harness never had) and
   * leaves a `system_note` explaining the handoff — but only when there IS
   * something to hand off: a Thread that never ran a Turn has no context to
   * carry, and a note claiming otherwise would be noise in its timeline.
   */
  updateThreadConfig(
    threadId: string,
    input: UpdateThreadConfigInput,
  ): ThreadRecord {
    const current = this.deps.threads.requireThread(threadId);
    const harnessId = input.harnessId ?? current.harnessId;
    const permissionMode = input.permissionMode ?? current.permissionMode;
    const switched = harnessId !== current.harnessId;
    if (
      permissionMode === "workspace-write" &&
      !HARNESS_CAPABILITY_MATRIX[harnessId].writable
    ) {
      throw new DomainError(
        400,
        "harness_not_writable",
        `Harness ${harnessId} cannot run a workspace-write Thread`,
      );
    }

    const thread = this.deps.threads.updateThread(threadId, {
      ...(input.title !== undefined ? { title: input.title } : {}),
      harnessId,
      permissionMode,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(switched ? { nativeSessionId: null } : {}),
    });

    if (switched && this.deps.threads.listTurns(threadId).length > 0) {
      const note = this.deps.threads.appendItem({
        threadId,
        turnId: null,
        kind: "system_note",
        payload: {
          level: "info",
          message: `Switched Harness from ${current.harnessId} to ${harnessId}; next turn will hand off context`,
        },
      });
      this.emitItemAdded(note);
    }
    this.deps.eventLog.append(threadId, "thread.updated", { thread });
    return thread;
  }

  async deleteThread(threadId: string): Promise<void> {
    const thread = this.deps.threads.requireThread(threadId);
    // Stop admitting new Turns FIRST: a message that arrives while the checkout
    // is being reclaimed must never start a Turn against a deleted Thread.
    this.deleting.add(threadId);
    try {
      this.abortActiveTurn(threadId);
      this.deps.delegator.cancelForThread(threadId);
      this.deps.terminals.closeForThread(threadId);
      // The active Turn and every delegate worker of this Thread hold the
      // checkout. Wait (briefly) for them to unwind before reclaiming it, so a
      // dying worker cannot recreate files in a path that is already gone.
      await this.waitForThreadSettled(threadId, DELETE_SETTLE_TIMEOUT_MS);
      if (thread.worktreePath !== null) {
        await this.deps.worktrees
          .releaseWorktree(thread.worktreePath)
          .catch(() => undefined);
      }
      this.deps.threads.deleteThread(threadId);
      this.deps.eventLog.append(threadId, "thread.deleted", { threadId });
    } finally {
      this.deleting.delete(threadId);
    }
  }

  /** Waits for this Thread's queued Turn and live delegate batches, bounded. */
  private async waitForThreadSettled(
    threadId: string,
    timeoutMs: number,
  ): Promise<void> {
    const waits: Promise<unknown>[] = [
      this.deps.delegator.settledThread(threadId, timeoutMs),
    ];
    const queued = this.queues.get(threadId);
    if (queued !== undefined) waits.push(queued.catch(() => undefined));
    await Promise.race([
      Promise.all(waits),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  /* ------------------------------------------------------------ Messaging */

  async sendMessage(
    threadId: string,
    input: { message: string; mode: "queue" | "interrupt" },
  ): Promise<ThreadRecord> {
    const thread = this.deps.threads.requireThread(threadId);
    if (this.deleting.has(threadId)) {
      throw new ThreadStateError(
        threadId,
        `Thread ${threadId} is being deleted`,
      );
    }
    // A worktree Thread that was already delivered has no checkout of its own:
    // a later `workspace-write` Turn would silently write into the user's
    // primary checkout. Refuse it and keep the delivery the user made.
    if (
      thread.workspaceMode === "worktree" &&
      thread.worktreePath === null &&
      thread.permissionMode === "workspace-write"
    ) {
      throw new ThreadStateError(
        threadId,
        "This worktree Thread has already been delivered; start a new Thread or switch to read-only mode",
      );
    }
    this.autoTitleFromFirstMessage(threadId, input.message);
    const item = this.deps.threads.appendItem({
      threadId,
      turnId: null,
      kind: "user_message",
      payload: { text: input.message },
    });
    this.emitItemAdded(item);
    this.deps.threads.updateThread(threadId, {
      waitingReason: null,
      waitingPrompt: null,
      lastError: null,
    });

    if (input.mode === "interrupt") {
      this.abortActiveTurn(threadId);
      // An interrupt also stops a live delegate batch, so the queued Turn does
      // not have to wait for work the human just cancelled.
      this.deps.delegator.cancelForThread(threadId);
    }
    this.scheduleTurn(threadId, {
      userPrompt: input.message,
      requestSeq: item.seq,
    });
    return this.deps.threads.requireThread(threadId);
  }

  interruptThread(threadId: string): ThreadRecord {
    this.deps.threads.requireThread(threadId);
    const hadActiveTurn = this.activeTurns.has(threadId);
    this.abortActiveTurn(threadId);
    // A `delegate` batch keeps the Thread `running` with no Turn of its own: it
    // must be stopped here, and it must never wake the Thread afterwards.
    const cancelled = this.deps.delegator.cancelForThread(threadId);

    if (!hadActiveTurn && cancelled > 0) {
      const current = this.deps.threads.requireThread(threadId);
      if (current.state === "running") {
        this.appendNote(threadId, null, "info", "Delegated subtasks interrupted");
        const updated = this.deps.threads.updateThread(threadId, {
          state: "idle",
          waitingReason: null,
          waitingPrompt: null,
        });
        this.deps.eventLog.append(threadId, "thread.updated", { thread: updated });
        return updated;
      }
    }
    return this.deps.threads.requireThread(threadId);
  }

  /**
   * Cancels ONE sub-task of this Thread (`POST .../subtasks/:id/cancel`).
   *
   * The Thread is verified first so a subtask id can never be addressed through
   * a Thread it does not belong to.
   */
  cancelSubtask(threadId: string, subtaskId: string): SubtaskRecord {
    this.deps.threads.requireThread(threadId);
    return this.deps.delegator.cancelSubtask(threadId, subtaskId);
  }

  /** Delivers a worktree Thread's branch to the Project checkout. */
  async acceptThread(
    threadId: string,
    input: AcceptThreadInput,
  ): Promise<ThreadRecord> {
    const thread = this.deps.threads.requireThread(threadId);
    if (this.deleting.has(threadId)) {
      throw new ThreadStateError(threadId, `Thread ${threadId} is being deleted`);
    }
    // Acceptance removes the checkout. Accepting while a Turn or a delegated
    // batch is still writing (or a Turn is queued and about to start) would
    // discard — or race — that work.
    if (
      this.activeTurns.has(threadId) ||
      this.queues.has(threadId) ||
      this.deps.threads.activeSubtaskCount(threadId) > 0
    ) {
      throw new ThreadStateError(
        threadId,
        "Cannot accept a worktree while the Thread is running",
      );
    }
    if (
      thread.workspaceMode !== "worktree" ||
      thread.worktreePath === null ||
      thread.branch === null
    ) {
      throw new ThreadStateError(
        threadId,
        `Thread ${threadId} has no worktree to accept`,
      );
    }
    const project = this.deps.projects.require(thread.projectId);
    // Snapshot whatever the Thread left uncommitted BEFORE the checkout is
    // reclaimed: `git worktree remove --force` is not a place to lose edits, so
    // an interrupted Turn's files always become a real commit on the branch.
    await this.deps.worktrees.checkpointCommit(
      thread.worktreePath,
      `chore(kuro): finalize thread ${threadId} before ${input.strategy}`,
    );
    await this.deps.worktrees.acceptWorktree({
      threadWorktreePath: thread.worktreePath,
      projectPath: project.path,
      branch: thread.branch,
      strategy: input.strategy,
    });

    // The checkout is reclaimed by every strategy, so the Thread falls back to
    // the Project path and a clean baseline: nothing is left "waiting".
    const updated = this.deps.threads.updateThread(threadId, {
      state: "idle",
      waitingReason: null,
      waitingPrompt: null,
      worktreePath: null,
      branch: null,
      baseCommit: null,
    });
    this.deps.eventLog.append(threadId, "thread.updated", { thread: updated });
    this.deps.eventLog.append(threadId, "workspace.diff_changed", { threadId });
    return updated;
  }

  /** `ask_human`: the Thread pauses on a question the Agent wrote. */
  async handleAskHuman(
    session: ControlSession,
    input: AskHumanInput,
  ): Promise<{ status: "waiting_for_human" }> {
    this.deps.threads.requireThread(session.threadId);
    this.deps.auth.fence(session.token);

    const item = this.deps.threads.appendItem({
      threadId: session.threadId,
      turnId: session.turnId,
      kind: "assistant_text",
      payload: {
        text: input.question,
        streaming: false,
        harnessId: this.deps.threads.requireThread(session.threadId).harnessId,
        model: null,
      },
    });
    this.emitItemAdded(item);

    const thread = this.deps.threads.updateThread(session.threadId, {
      state: "waiting",
      waitingReason: "input",
      waitingPrompt: input.question,
    });
    this.deps.eventLog.append(session.threadId, "thread.updated", { thread });
    // The question is the whole answer to this Turn: stop the Harness that asked
    // it so it cannot keep writing while the Thread waits for a human.
    this.fenceActiveTurnStop(session.threadId, session.turnId);
    return { status: "waiting_for_human" };
  }

  /**
   * Stops the Harness process of the Turn that just fenced its own session
   * (`delegate` / `ask_human`). This is a FENCED stop, never a user
   * interruption: the Daemon owns the next Turn and `executeTurn` settles it as
   * `fenced` instead of writing "Turn interrupted" into the timeline.
   */
  fenceActiveTurnStop(threadId: string, turnId: string | null): void {
    const active = this.activeTurns.get(threadId);
    if (active === undefined) return;
    if (turnId !== null && active.turnId !== turnId) return;
    active.controller.abort(FENCED_TURN_STOP);
  }

  /* ------------------------------------------------------------- Workspace */

  async getThreadDiff(threadId: string): Promise<WorkspaceDiff> {
    const thread = this.deps.threads.requireThread(threadId);
    return computeWorkspaceDiff({
      cwd: this.resolveThreadCwd(threadId),
      baseCommit: thread.baseCommit,
    });
  }

  async revertThreadFile(
    threadId: string,
    relativePath: string,
  ): Promise<WorkspaceDiff> {
    this.deps.threads.requireThread(threadId);
    await revertWorkspaceFile(this.resolveThreadCwd(threadId), relativePath);
    this.deps.eventLog.append(threadId, "workspace.diff_changed", { threadId });
    return this.getThreadDiff(threadId);
  }

  async restoreCheckpoint(
    threadId: string,
    checkpointId: string,
  ): Promise<{ checkpoint: CheckpointRecord; diff: WorkspaceDiff }> {
    const thread = this.deps.threads.requireThread(threadId);
    if (
      this.activeTurns.has(threadId) ||
      this.deps.threads.activeSubtaskCount(threadId) > 0
    ) {
      throw new ThreadStateError(
        threadId,
        "Cannot restore checkpoint while the Thread is running",
      );
    }
    // A restore rewrites a checkout with `reset --hard` + `clean -fd`, so it is
    // ONLY ever allowed inside this Thread's own worktree. Falling back to the
    // Project path here would destroy the user's primary checkout.
    if (thread.workspaceMode !== "worktree" || thread.worktreePath === null) {
      throw new ThreadStateError(
        threadId,
        "Cannot restore checkpoint because this Thread's worktree is no longer active",
      );
    }
    const checkpoint = await this.deps.checkpoints.restore({
      threadId,
      checkpointId,
      cwd: thread.worktreePath,
    });
    const note = this.deps.threads.appendItem({
      threadId,
      turnId: checkpoint.turnId,
      kind: "system_note",
      payload: {
        level: "info",
        message: `Restored checkpoint ${checkpoint.id} (${checkpoint.baseCommit.slice(0, 7)}..${checkpoint.headCommit.slice(0, 7)})`,
      },
    });
    this.emitItemAdded(note);
    this.deps.eventLog.append(threadId, "workspace.diff_changed", { threadId });
    this.deps.eventLog.append(threadId, "thread.updated", {
      thread: this.deps.threads.requireThread(threadId),
    });
    return { checkpoint, diff: await this.getThreadDiff(threadId) };
  }

  /** The one answer to "which directory does this Thread work in". */
  resolveThreadCwd(threadId: string): string {
    const thread = this.deps.threads.requireThread(threadId);
    if (thread.worktreePath !== null) return thread.worktreePath;
    return this.deps.projects.require(thread.projectId).path;
  }

  /** The checkout-relative file tree of one Thread (dependencies excluded). */
  async listThreadFiles(threadId: string): Promise<WorkspaceFileTree> {
    return listWorkspaceFiles(this.resolveThreadCwd(threadId));
  }

  /** One file of a Thread's checkout, bounded and symlink-checked. */
  async readThreadFile(
    threadId: string,
    relativePath: string,
  ): Promise<WorkspaceFileContent> {
    return readWorkspaceFile(this.resolveThreadCwd(threadId), relativePath);
  }

  /** The local branches a Project repository can base a Thread on. */
  async listProjectBranches(projectId: string): Promise<WorkspaceBranchInfo> {
    return listWorkspaceBranches(this.deps.projects.require(projectId).path);
  }

  /* -------------------------------------------------------------- Runtime */

  /**
   * Queues the follow-up Turn a finished `delegate` batch earns: the Agent is
   * woken with the batch summary instead of the Thread silently going idle.
   */
  wakeFromSubtasks(threadId: string, summary: string): void {
    if (this.deps.threads.getThread(threadId) === null) return;
    const note = this.deps.threads.appendItem({
      threadId,
      turnId: null,
      kind: "system_note",
      payload: { level: "info", message: summary },
    });
    this.emitItemAdded(note);
    this.scheduleTurn(threadId, {
      userPrompt: summary,
      requestSeq: note.seq,
    });
  }

  /** Startup recovery: nothing may be left `running` from a dead process. */
  recoverInterrupted(): { threads: number; turns: number; subtasks: number } {
    return this.deps.threads.recoverInterrupted();
  }

  async settledAll(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  shutdown(): void {
    this.shuttingDown = true;
    for (const [threadId] of [...this.activeTurns]) {
      this.abortActiveTurn(threadId);
    }
  }

  /* --------------------------------------------------- Permission timeline */

  /** Mirrors a paused authorization request into the Thread's timeline. */
  recordPermissionRequested(request: PermissionRequestView): void {
    const item = this.deps.threads.appendItem({
      threadId: request.threadId,
      turnId: request.turnId,
      kind: "permission",
      payload: {
        requestId: request.id,
        actionKind: request.kind,
        action: request.action,
        reason: request.reason,
        state: request.state,
        decisionNote: request.decisionNote,
      },
    });
    this.permissionItems.set(request.id, item.id);
    this.emitItemAdded(item);
  }

  recordPermissionDecided(request: PermissionRequestView): void {
    const itemId = this.permissionItems.get(request.id);
    if (itemId === undefined) return;
    const item = this.deps.threads.getItem(itemId);
    if (item === null) {
      this.permissionItems.delete(request.id);
      return;
    }
    const updated = this.deps.threads.updateItem(itemId, {
      requestId: request.id,
      actionKind: request.kind,
      action: request.action,
      reason: request.reason,
      state: request.state,
      decisionNote: request.decisionNote,
    });
    this.emitItemUpdated(updated);
    if (request.state !== "pending") this.permissionItems.delete(request.id);
  }

  /* --------------------------------------------------------------- Turns */

  private scheduleTurn(threadId: string, job: TurnJob): void {
    const previous = this.queues.get(threadId) ?? Promise.resolve();
    const task = previous
      .then(
        () => this.executeTurn(threadId, job),
        () => this.executeTurn(threadId, job),
      )
      .catch(() => undefined)
      .finally(() => {
        this.pending.delete(task);
        if (this.queues.get(threadId) === task) this.queues.delete(threadId);
      });
    this.queues.set(threadId, task);
    this.pending.add(task);
  }

  private abortActiveTurn(threadId: string): void {
    this.activeTurns.get(threadId)?.controller.abort();
  }

  /**
   * Names a fresh Thread after the first thing the user actually asked for.
   *
   * Only a placeholder title and a Thread with NO earlier `user_message` item
   * qualify, so a rename or a later follow-up can never rewrite the title.
   */
  private autoTitleFromFirstMessage(threadId: string, message: string): void {
    const thread = this.deps.threads.getThread(threadId);
    if (thread === null) return;
    if (!PLACEHOLDER_THREAD_TITLES.has(thread.title.trim().toLowerCase())) return;
    const alreadyAsked = this.deps.threads
      .listItems(threadId)
      .some((item) => item.kind === "user_message");
    if (alreadyAsked) return;
    const title = deriveThreadTitle(message);
    if (title === null) return;
    this.deps.threads.updateThread(threadId, { title });
    this.emitThreadUpdated(threadId);
  }

  private async executeTurn(threadId: string, job: TurnJob): Promise<void> {
    const thread = this.deps.threads.getThread(threadId);
    if (thread === null || this.shuttingDown || this.deleting.has(threadId)) return;
    const project = this.deps.projects.require(thread.projectId);
    const cwd = thread.worktreePath ?? project.path;

    // The controller is registered BEFORE the Thread is published as `running`,
    // so an interrupt that observes the new state can always abort this turn.
    const controller = new AbortController();
    this.activeTurns.set(threadId, { turnId: "", controller });

    // A live delegate batch owns this checkout. Waiting here (and letting an
    // `interrupt` cancel the batch first) is what keeps a user Turn and a
    // delegate worker from writing to the same tree at the same time.
    const admitted = await this.waitForDelegation(threadId, controller.signal);
    if (
      !admitted ||
      this.deleting.has(threadId) ||
      this.deps.threads.getThread(threadId) === null
    ) {
      if (this.activeTurns.get(threadId)?.controller === controller) {
        this.activeTurns.delete(threadId);
      }
      return;
    }

    this.deps.threads.updateThread(threadId, {
      state: "running",
      waitingReason: null,
      waitingPrompt: null,
    });
    this.emitThreadUpdated(threadId);

    const baseCommit = await gitHead(cwd).catch(() => null);
    const turn = this.deps.threads.createTurn({
      threadId,
      harnessId: thread.harnessId,
      model: thread.model,
      userPrompt: job.userPrompt,
      baseCommit,
    });
    this.activeTurns.set(threadId, { turnId: turn.id, controller });

    let result: RunAgentResult | null = null;
    let thrown: string | null = null;
    try {
      const priorTurns = this.deps.threads
        .listTurns(threadId)
        .filter((candidate) => candidate.id !== turn.id);
      const previous = priorTurns[priorTurns.length - 1];
      const previousHarnessId = previous?.harnessId ?? null;
      const recentTurns = this.deps.threads.recentContextTurns(
        threadId,
        RECENT_CONTEXT_TURNS,
        job.requestSeq,
      );
      // Everything OLDER than the verbatim tail is compacted into the handoff
      // summary instead of being re-sent, so a long Thread keeps its continuity
      // without spending the whole prompt on history.
      const olderTurns = this.deps.threads.olderContextTurns(
        threadId,
        RECENT_CONTEXT_TURNS,
        job.requestSeq,
      );
      const subtasks = this.deps.threads
        .listSubtasks(threadId)
        .map(toHandoffSubtaskBrief);
      const harnessSwitched =
        previousHarnessId !== null && previousHarnessId !== thread.harnessId;
      const changedFiles = harnessSwitched
        ? await this.changedFilesFor(cwd, thread.baseCommit)
        : [];

      const assembled = await assembleTurnContext({
        projectPath: project.path,
        thread,
        recentTurns,
        olderTurns,
        subtasks,
        changedFiles,
        currentRequest: job.userPrompt,
        previousHarnessId,
      });

      // A user interrupt (or a shutdown) that landed while the prompt was being
      // assembled must not start a Harness at all.
      result =
        controller.signal.aborted === false
          ? await this.runTurn(
              thread,
              turn.id,
              cwd,
              assembled.built.prompt,
              controller.signal,
              1,
            )
          : null;

      if (result !== null && result.resumeFailed && assembled.mode === "native_resume") {
        // The Harness lost the session it was asked to resume. The human must
        // see why the next prompt is a full handoff, not another bare request.
        this.appendNote(
          threadId,
          turn.id,
          "info",
          `Native session resume failed on ${thread.harnessId}; handed off context to a fresh session`,
        );
        this.deps.threads.updateThread(threadId, { nativeSessionId: null });
        const retryThread = this.deps.threads.requireThread(threadId);
        const retried = await assembleTurnContext({
          projectPath: project.path,
          thread: retryThread,
          recentTurns,
          olderTurns,
          subtasks,
          changedFiles: await this.changedFilesFor(cwd, thread.baseCommit),
          currentRequest: job.userPrompt,
          previousHarnessId,
          forceHandoffReason:
            "Native session resume failed; handed off context to a fresh session",
        });
        if (controller.signal.aborted === false) {
          // A NEW runId per attempt: the retry gets a fresh permission gate
          // instead of reusing the one the failed resume already released.
          result = await this.runTurn(
            retryThread,
            turn.id,
            cwd,
            retried.built.prompt,
            controller.signal,
            2,
          );
        }
      }
    } catch (error) {
      thrown = describe(error);
    } finally {
      if (this.activeTurns.get(threadId)?.turnId === turn.id) {
        this.activeTurns.delete(threadId);
      }
    }

    const headCommit = await gitHead(cwd).catch(() => null);
    const fencedStop =
      controller.signal.aborted && controller.signal.reason === FENCED_TURN_STOP;
    // A fenced stop stops the Harness on purpose: it is the fence that settles
    // the Turn, not a human interruption.
    const interrupted = controller.signal.aborted && !fencedStop;

    try {
      if (interrupted) {
        this.deps.threads.finishTurn(turn.id, { state: "interrupted", headCommit });
        this.appendNote(threadId, turn.id, "info", "Turn interrupted");
        this.deps.threads.updateThread(threadId, {
          state: "idle",
          waitingReason: null,
          waitingPrompt: null,
        });
        this.emitThreadUpdated(threadId);
        return;
      }

      const failure = thrown ?? (fencedStop ? null : (result?.failure ?? null));
      if (result !== null) {
        this.deps.threads.addTokens(
          threadId,
          result.inputTokens,
          result.outputTokens,
        );
      }
      if (failure !== null) {
        this.deps.threads.finishTurn(turn.id, { state: "failed", headCommit });
        this.appendNote(threadId, turn.id, "error", failure);
        this.deps.threads.updateThread(threadId, {
          state: "error",
          lastError: failure,
          waitingReason: null,
          waitingPrompt: null,
        });
        this.emitThreadUpdated(threadId);
        return;
      }

      const settled = result;
      if (settled === null) {
        if (!fencedStop) return;
        this.deps.threads.finishTurn(turn.id, { state: "completed", headCommit });
        this.settleFencedThreadState(threadId);
        return;
      }
      if (settled.sessionId !== null) {
        this.deps.threads.updateThread(threadId, {
          nativeSessionId: settled.sessionId,
        });
      }
      this.deps.threads.finishTurn(turn.id, { state: "completed", headCommit });

      if (settled.fenced || fencedStop) {
        // `delegate` / `ask_human` own the next Turn. A waiting Thread keeps its
        // waiting state; otherwise `running` lasts until the batch settles.
        this.settleFencedThreadState(threadId);
        return;
      }

      await this.captureCheckpoint(thread, turn.id, cwd, turn.baseCommit);
      const nextState = await this.nextThreadState(thread, turn.baseCommit);
      this.deps.threads.updateThread(threadId, {
        state: nextState.state,
        waitingReason: nextState.waitingReason,
        waitingPrompt: null,
      });
      this.emitThreadUpdated(threadId);
    } finally {
      if (this.activeTurns.get(threadId)?.turnId === turn.id) {
        this.activeTurns.delete(threadId);
      }
    }
  }

  private async runTurn(
    thread: ThreadRecord,
    turnId: string,
    cwd: string,
    prompt: string,
    signal: AbortSignal,
    attempt: number,
  ): Promise<RunAgentResult> {
    let assistant: TimelineItemRecord | null = null;
    let assistantText = "";
    const toolItems = new Map<string, TimelineItemRecord>();

    const onEvent = (event: HarnessStreamEvent): void => {
      if (event.type === "output") {
        if (assistant === null) {
          assistant = this.deps.threads.appendItem({
            threadId: thread.id,
            turnId,
            kind: "assistant_text",
            payload: {
              text: "",
              streaming: true,
              harnessId: thread.harnessId,
              model: thread.model,
            },
          });
          this.emitItemAdded(assistant);
        }
        assistantText += event.text;
        this.deps.eventLog.append(thread.id, "timeline.item_delta", {
          itemId: assistant.id,
          seq: assistant.seq,
          delta: event.text,
        });
        return;
      }
      if (event.type === "tool") {
        const key = `${event.tool}\u0000${event.label}`;
        const existing = toolItems.get(key);
        if (existing === undefined) {
          const item = this.deps.threads.appendItem({
            threadId: thread.id,
            turnId,
            kind: "tool_call",
            payload: {
              tool: event.tool,
              label: event.label,
              status: event.status,
              detail: null,
            },
          });
          toolItems.set(key, item);
          this.emitItemAdded(item);
          return;
        }
        const updated = this.deps.threads.updateItem(existing.id, {
          tool: event.tool,
          label: event.label,
          status: event.status,
          detail: null,
        });
        toolItems.set(key, updated);
        this.emitItemUpdated(updated);
      }
    };

    const result = await runAgent(this.deps.runtime, {
      threadId: thread.id,
      turnId,
      subtaskId: null,
      projectId: thread.projectId,
      worktreePath: cwd,
      runId: `turn-${turnId}-a${attempt}`,
      agentId: `thread-${thread.id}`,
      agentRole: "Thread Agent",
      agentInstructions:
        "You are the Agent of one Kuro Thread. Work inside the Thread's checkout and report what you changed.",
      harnessId: thread.harnessId,
      permissionMode: thread.permissionMode,
      objective: prompt,
      prompt,
      nativeSessionId: thread.nativeSessionId,
      allowedTools: this.allowedToolsFor(thread),
      ...(thread.model !== null ? { model: thread.model } : {}),
      signal,
      onEvent,
    });

    if (assistant !== null) {
      const item: TimelineItemRecord = assistant;
      const finalised = this.deps.threads.updateItem(item.id, {
        text: assistantText,
        streaming: false,
        harnessId: thread.harnessId,
        model: thread.model,
      });
      this.emitItemUpdated(finalised);
    }
    return result;
  }

  /**
   * Waits until no delegate batch is writing this Thread's checkout. Returns
   * false when the Turn was interrupted (or the Thread vanished) while waiting.
   */
  private async waitForDelegation(
    threadId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    while (this.deps.threads.activeSubtaskCount(threadId) > 0) {
      if (signal.aborted) return false;
      // No live batch owns those rows (a crash leftover): nothing will settle
      // them here, so waiting would hang this Turn forever.
      if (!this.deps.delegator.hasActiveBatch(threadId)) return !signal.aborted;
      await this.deps.delegator.settledThread(threadId, DELEGATE_WAIT_SLICE_MS);
    }
    return !signal.aborted;
  }

  /**
   * The state a fenced Turn leaves behind: a waiting Thread keeps waiting (the
   * question IS the pause), and a running Thread stays running while its batch
   * is live, otherwise it becomes idle.
   */
  private settleFencedThreadState(threadId: string): void {
    const current = this.deps.threads.getThread(threadId);
    if (current === null || current.state !== "running") return;
    this.deps.threads.updateThread(threadId, {
      state: this.deps.threads.activeSubtaskCount(threadId) > 0 ? "running" : "idle",
    });
    this.emitThreadUpdated(threadId);
  }

  /**
   * The control tools this Thread's Agent may call. A read-only Thread may not
   * spawn work (`delegate`) or block a human (`ask_human`).
   */
  private allowedToolsFor(thread: ThreadRecord): readonly ControlToolName[] {
    if (thread.permissionMode === "read-only") {
      return ["read_context", "search_threads"];
    }
    return ["read_context", "search_threads", "delegate", "ask_human"];
  }

  private async captureCheckpoint(
    thread: ThreadRecord,
    turnId: string,
    cwd: string,
    baseCommit: string | null,
  ): Promise<void> {
    if (
      thread.workspaceMode !== "worktree" ||
      thread.worktreePath === null ||
      baseCommit === null
    ) {
      return;
    }
    const checkpoint = await this.deps.checkpoints.capture({
      threadId: thread.id,
      turnId,
      cwd,
      baseCommit,
      worktrees: this.deps.worktrees,
    });
    if (checkpoint === null) return;

    const item = this.deps.threads.appendItem({
      threadId: thread.id,
      turnId,
      kind: "checkpoint",
      payload: {
        checkpointId: checkpoint.id,
        turnId: checkpoint.turnId,
        baseCommit: checkpoint.baseCommit,
        headCommit: checkpoint.headCommit,
        filesChanged: checkpoint.filesChanged,
      },
    });
    this.emitItemAdded(item);
    this.deps.eventLog.append(thread.id, "workspace.checkpoint_created", {
      checkpoint,
    });
    this.deps.eventLog.append(thread.id, "workspace.diff_changed", {
      threadId: thread.id,
    });
  }

  /**
   * The checkout-relative paths the Thread's workspace currently modifies.
   *
   * A handoff needs it because a new Harness session inherits the repository as
   * it is NOW: a file edited by an earlier Turn (committed or not) is invisible
   * to the transcript alone.
   */
  private async changedFilesFor(
    cwd: string,
    baseCommit: string | null,
  ): Promise<string[]> {
    return computeWorkspaceDiff({ cwd, baseCommit })
      .then((diff) => diff.files.map((file) => file.path))
      .catch(() => []);
  }

  private async nextThreadState(
    thread: ThreadRecord,
    baseCommit: string | null,
  ): Promise<{ state: ThreadState; waitingReason: WaitingReason | null }> {
    if (thread.workspaceMode !== "worktree" || thread.worktreePath === null) {
      return { state: "idle", waitingReason: null };
    }
    const baseline = baseCommit ?? thread.baseCommit;
    if (baseline === null) return { state: "idle", waitingReason: null };
    const diff = await this.deps.worktrees
      .diffFromBase(thread.worktreePath, baseline)
      .catch(() => null);
    if (diff === null) return { state: "idle", waitingReason: null };
    if (diff.hasCommits || diff.changedFiles.length > 0) {
      return { state: "waiting", waitingReason: "acceptance" };
    }
    return { state: "idle", waitingReason: null };
  }

  private appendNote(
    threadId: string,
    turnId: string | null,
    level: "info" | "warn" | "error",
    message: string,
  ): void {
    const item = this.deps.threads.appendItem({
      threadId,
      turnId,
      kind: "system_note",
      payload: { level, message },
    });
    this.emitItemAdded(item);
  }

  private emitItemAdded(item: TimelineItemRecord): void {
    this.deps.eventLog.append(item.threadId, "timeline.item_added", {
      itemId: item.id,
      kind: item.kind,
      seq: item.seq,
      turnId: item.turnId,
      payload: item.payload,
    });
  }

  private emitItemUpdated(item: TimelineItemRecord): void {
    this.deps.eventLog.append(item.threadId, "timeline.item_updated", {
      itemId: item.id,
      kind: item.kind,
      seq: item.seq,
      turnId: item.turnId,
      payload: item.payload,
    });
  }

  private emitThreadUpdated(threadId: string): void {
    const thread = this.deps.threads.getThread(threadId);
    if (thread === null) return;
    this.deps.eventLog.append(threadId, "thread.updated", { thread });
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The compact view of one stored Subtask a handoff summary carries. */
function toHandoffSubtaskBrief(subtask: SubtaskRecord): HandoffSubtaskBrief {
  return {
    agentLabel: subtask.agentLabel,
    harnessId: subtask.harnessId,
    state: subtask.state,
    summary: subtask.outcome?.summary ?? null,
    artifacts: subtask.outcome?.artifacts ?? [],
    decisions: subtask.outcome?.decisions ?? [],
    error: subtask.error,
  };
}

/** Re-exported so callers can render a missing Thread without importing core. */
export { ThreadNotFoundError };
