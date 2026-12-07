import { randomUUID } from "node:crypto";
import {
  HARNESS_CAPABILITY_MATRIX,
  DomainError,
  parseSubtaskOutcome,
  type AgentPermissionMode,
  type DelegateInput,
  type ProjectRecord,
  type SubtaskOutcome,
  type SubtaskRecord,
  type SubtaskState,
  type SubtaskTimelinePayload,
  type ThreadRecord,
  type TimelineItemRecord,
} from "@kuro/core";
import {
  READ_ONLY_CONTROL_TOOLS,
  type ControlSession,
  type ControlSessionAuth,
} from "../kernel/auth.ts";
import { git, gitHead } from "../kernel/git/index.ts";
import type { EventLog } from "../kernel/eventLog.ts";
import type { ProjectStore } from "../workspace/projectStore.ts";
import type { WorktreeManager } from "../workspace/worktreeManager.ts";
import type { ThreadStore } from "./threadStore.ts";
import { runAgent, type RunAgentDeps } from "./runAgent.ts";

/**
 * In-thread `delegate` orchestration (`control-plane.md` §1.1.5, §9.2 Phase 3).
 *
 * A `delegate` call is a SHORT call: it persists the sub-tasks, fences the
 * caller's Turn, and returns `{ batchId, subtaskIds, status: "dispatched" }`
 * immediately. The Daemon then runs the batch in the background and wakes the
 * Thread with a new Turn once every sub-task settled.
 *
 * Isolation: when at least two sub-tasks can write, each gets its own
 * sub-worktree derived from the Thread checkout's CURRENT head commit, and their
 * branches are merged back into the Thread branch SERIALLY (Git cannot merge two
 * branches into one checkout at once). Parallel workers therefore only ever
 * touch their own checkout; the single-writer rule belongs to the merge step.
 *
 * Cancellation is per BATCH and per SUBTASK, never per Thread: interrupting a
 * Thread must not poison the next `delegate` call on it.
 */

/** The immediate answer to one `delegate` call. */
export interface DelegateBatchResult {
  batchId: string;
  subtaskIds: string[];
  status: "dispatched";
}

export interface DelegatorDeps {
  threads: ThreadStore;
  projects: ProjectStore;
  worktrees: WorktreeManager;
  eventLog: EventLog;
  auth: ControlSessionAuth;
  runtime: RunAgentDeps;
  /** Wakes the Thread once every sub-task of a batch settled. */
  onBatchComplete?: (threadId: string, summaryText: string) => void;
  concurrency?: number;
  now?: () => string;
  idFactory?: () => string;
}

interface QueuedSubtask {
  record: SubtaskRecord;
  permissionMode: AgentPermissionMode;
  writeScope: readonly string[];
  runVerify: boolean;
  itemId: string;
}

/** A disposable sub-checkout one worker owns until its change is merged back. */
interface SubWorktreeHandle {
  worktreePath: string;
  branch: string;
}

/**
 * What one parallel worker left behind.
 *
 * A non-`null` `subWorktree` means the worker finished its own work and committed
 * it into its own checkout, and a merge into the Thread checkout is still OWED.
 * That debt is settled by {@link Delegator.mergeSettled}, one merge at a time.
 */
interface WorkerSettlement {
  entry: QueuedSubtask;
  subtask: SubtaskRecord;
  subWorktree: SubWorktreeHandle | null;
  commit: string | null;
  outcome: SubtaskOutcome | null;
  /** The commit the worker's sub-checkout started from (write-scope gate). */
  baseCommit: string | null;
}

const DEFAULT_CONCURRENCY = 4;

const CANCELLED_BEFORE_START =
  "The sub-task was cancelled before it started";
const CANCELLED_WHILE_RUNNING = "The sub-task was cancelled while it was running";

const TERMINAL_SUBTASK_STATES: ReadonlySet<SubtaskState> = new Set([
  "done",
  "failed",
  "cancelled",
]);

export class Delegator {
  private readonly deps: DelegatorDeps;
  private readonly now: () => string;
  private readonly idFactory: () => string;
  private readonly concurrency: number;
  private readonly inflight = new Set<Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();
  /** Batches currently in flight, per Thread, so a cancel is batch-scoped. */
  private readonly activeBatchesByThread = new Map<string, Set<string>>();
  /** The in-flight batch promises of one Thread, so a caller can await them. */
  private readonly threadInflight = new Map<string, Set<Promise<void>>>();
  private readonly cancelledBatches = new Set<string>();
  private readonly cancelledSubtasks = new Set<string>();
  /** Queued entries of live batches, so a cancel can settle a card directly. */
  private readonly entries = new Map<string, QueuedSubtask>();

  constructor(deps: DelegatorDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.idFactory = deps.idFactory ?? (() => randomUUID());
    this.concurrency = Math.max(1, deps.concurrency ?? DEFAULT_CONCURRENCY);
  }

  /** Persists and dispatches one batch. Never awaits the batch itself. */
  async handleDelegate(
    session: ControlSession,
    input: DelegateInput,
  ): Promise<DelegateBatchResult> {
    const thread = this.deps.threads.requireThread(session.threadId);
    const project = this.deps.projects.require(thread.projectId);

    // The caller's Turn is over the moment it delegates: the Daemon owns the
    // next Turn, so the leaked-token window is closed before any work starts.
    this.deps.auth.fence(session.token);

    if (input.idempotencyKey !== undefined) {
      const existing = this.deps.threads.findBatchByIdempotencyKey(
        thread.id,
        input.idempotencyKey,
      );
      if (existing !== null) {
        return {
          batchId: existing.batchId,
          subtaskIds: existing.subtaskIds,
          status: "dispatched",
        };
      }
    }

    const batchId = `batch-${this.idFactory()}`;
    const queued: QueuedSubtask[] = [];
    const created = this.deps.threads.createSubtasks(
      input.tasks.map((task) => ({
        batchId,
        threadId: thread.id,
        idempotencyKey: input.idempotencyKey ?? null,
        agentLabel: task.agentLabel,
        harnessId: task.harnessId ?? thread.harnessId,
        objective: task.objective,
        writeScope: task.writeScope ?? [],
        runVerify: task.runVerify ?? false,
      })),
    );

    for (const [index, task] of input.tasks.entries()) {
      const record = created[index];
      if (record === undefined) continue;
      const permissionMode = task.permissionMode ?? thread.permissionMode;
      const item = this.appendSubtaskItem(record, permissionMode);
      const entry: QueuedSubtask = {
        record,
        permissionMode,
        writeScope: task.writeScope ?? [],
        runVerify: task.runVerify ?? false,
        itemId: item.id,
      };
      queued.push(entry);
      this.entries.set(record.id, entry);
      this.emitSubtaskUpdated(record);
    }

    this.registerBatch(thread.id, batchId);

    this.deps.threads.updateThread(thread.id, { state: "running" });
    this.emitThreadUpdated(thread.id);

    const promise = this.runBatch(thread, project, batchId, queued)
      .catch(() => undefined)
      .finally(() => {
        this.inflight.delete(promise);
      });
    this.inflight.add(promise);
    this.trackThreadInflight(thread.id, promise);

    return {
      batchId,
      subtaskIds: created.map((record) => record.id),
      status: "dispatched",
    };
  }

  /**
   * Cancels every ACTIVE batch of one Thread plus any sub-task still queued or
   * running, and returns how many batches/sub-tasks it stopped.
   *
   * Nothing about the Thread is remembered afterwards: the next `delegate` call
   * opens a fresh `batchId` and runs completely normally.
   */
  cancelForThread(threadId: string): number {
    let cancelled = 0;
    for (const batchId of this.activeBatchesByThread.get(threadId) ?? []) {
      this.cancelledBatches.add(batchId);
      cancelled += 1;
    }
    for (const subtask of this.deps.threads.listSubtasks(threadId)) {
      if (subtask.state !== "queued" && subtask.state !== "running") continue;
      this.cancelledSubtasks.add(subtask.id);
      this.controllers.get(subtask.id)?.abort();
      cancelled += 1;
    }
    return cancelled;
  }

  /**
   * Cancels exactly ONE sub-task of one Thread and returns its settled record.
   *
   * A sub-task that already reached a terminal state is returned unchanged, so
   * the call is idempotent. A queued or running one is settled as `cancelled`
   * immediately — its DB row, its Timeline card, and its realtime event all say
   * so at once — and its `AbortController` wakes a running `runAgent` so the
   * worker reclaims its own sub-worktree.
   */
  cancelSubtask(threadId: string, subtaskId: string): SubtaskRecord {
    const subtask = this.deps.threads.getSubtask(subtaskId);
    if (subtask === null || subtask.threadId !== threadId) {
      throw new DomainError(
        404,
        "subtask_not_found",
        `Subtask not found: ${subtaskId}`,
      );
    }
    if (TERMINAL_SUBTASK_STATES.has(subtask.state)) return subtask;

    const reason =
      subtask.state === "queued" ? CANCELLED_BEFORE_START : CANCELLED_WHILE_RUNNING;
    this.cancelledSubtasks.add(subtask.id);
    this.controllers.get(subtask.id)?.abort();
    return this.finishSubtask(subtask, {
      state: "cancelled",
      outcome: null,
      error: reason,
    });
  }

  /** Awaits every batch currently running. */
  async settledAll(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  /** Whether any batch of this Thread is still running a worker or a merge. */
  hasActiveBatch(threadId: string): boolean {
    const batches = this.threadInflight.get(threadId);
    return batches !== undefined && batches.size > 0;
  }

  /**
   * Awaits the batches of ONE Thread (a Turn must not write into a checkout a
   * delegate batch is still using). `timeoutMs` bounds the wait so a deletion
   * can never hang on a worker that refuses to die.
   */
  async settledThread(threadId: string, timeoutMs?: number): Promise<void> {
    const deadline =
      timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + Math.max(0, timeoutMs);
    while (true) {
      const batches = this.threadInflight.get(threadId);
      if (batches === undefined || batches.size === 0) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await Promise.race([
        Promise.allSettled([...batches]),
        delay(Math.min(remaining, 250)),
      ]);
    }
  }

  /** Aborts everything and forgets the batches (Daemon shutdown). */
  shutdown(): void {
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
  }

  /* --------------------------------------------------------------- Batches */

  private async runBatch(
    thread: ThreadRecord,
    project: ProjectRecord,
    batchId: string,
    queued: readonly QueuedSubtask[],
  ): Promise<void> {
    try {
      const threadPath = thread.worktreePath;
      const writable = queued.filter((entry) => this.isWritable(entry)).length;
      const useSubWorktrees = threadPath !== null && writable >= 2;
      // Sub-worktrees MUST branch from what the Thread checkout holds right now,
      // including edits the previous Turns left uncommitted, or a sub-agent
      // would silently work on a stale tree.
      const baseCommit = useSubWorktrees
        ? await this.preDelegateBaseCommit(thread, project, batchId)
        : (thread.baseCommit ?? (await gitHead(project.path).catch(() => null)));

      let settled: SubtaskRecord[] = [];
      if (useSubWorktrees) {
        const settlements = await runWithConcurrency(
          queued,
          this.concurrency,
          (entry) =>
            this.runOne(thread, project, batchId, entry, {
              useSubWorktrees: this.isWritable(entry),
              ...(baseCommit !== null ? { baseCommit } : {}),
            }),
        );
        settled = await this.mergeSettled(thread, settlements);
      } else {
        // One checkout, one writer: the Thread's own directory is serialized.
        for (const entry of queued) {
          const settlement = await this.runOne(thread, project, batchId, entry, {
            useSubWorktrees: false,
            ...(baseCommit !== null ? { baseCommit } : {}),
          });
          settled.push(settlement.subtask);
        }
      }

      // A cancelled batch owes the Thread nothing: waking it would run a phantom
      // follow-up Turn for work the human just interrupted.
      if (this.cancelledBatches.has(batchId)) return;
      if (
        settled.length > 0 &&
        settled.every((subtask) => subtask.state === "cancelled")
      ) {
        // No interrupt handler ran: every sub-task was cancelled ONE BY ONE, so
        // this batch owes the Thread a state transition instead of leaving it
        // `running` forever with no worker left to finish it.
        if (this.deps.threads.activeSubtaskCount(thread.id) === 0) {
          const current = this.deps.threads.getThread(thread.id);
          if (current !== null && current.state === "running") {
            this.appendNote(
              thread.id,
              "All delegated sub-tasks were cancelled; the Thread is idle again",
            );
            this.deps.threads.updateThread(thread.id, {
              state: "idle",
              waitingReason: null,
              waitingPrompt: null,
            });
            this.emitThreadUpdated(thread.id);
          }
        }
        return;
      }

      const done = settled.filter((subtask) => subtask.state === "done").length;
      this.deps.onBatchComplete?.(
        thread.id,
        summarizeBatch(batchId, settled, done),
      );
    } catch (error) {
      // A batch-level failure (for example a pre-delegate snapshot that could
      // not be committed) must not leave its sub-tasks `queued` forever: settle
      // every one of them as failed with the REAL error before unwinding.
      for (const entry of queued) {
        const current = this.deps.threads.getSubtask(entry.record.id);
        if (current === null) continue;
        if (current.state !== "queued" && current.state !== "running") continue;
        this.finishSubtask(current, {
          state: "failed",
          outcome: null,
          error: describe(error),
        });
      }
      // No worker owns the Thread any more: a batch that never started must not
      // leave it `running` with nothing left to finish it.
      const latest = this.deps.threads.getThread(thread.id);
      if (
        latest !== null &&
        latest.state === "running" &&
        this.deps.threads.activeSubtaskCount(thread.id) === 0
      ) {
        this.deps.threads.updateThread(thread.id, {
          state: "error",
          lastError: describe(error),
          waitingReason: null,
          waitingPrompt: null,
        });
        this.emitThreadUpdated(thread.id);
      }
      throw error;
    } finally {
      this.endBatch(thread.id, batchId, queued);
    }
  }

  /**
   * The commit writable sub-worktrees branch from: the Thread checkout's CURRENT
   * head, after snapshotting anything earlier Turns left uncommitted.
   */
  private async preDelegateBaseCommit(
    thread: ThreadRecord,
    project: ProjectRecord,
    batchId: string,
  ): Promise<string | null> {
    const threadPath = thread.worktreePath;
    if (threadPath !== null) {
      // NOT swallowed: a failed snapshot means the sub-worktrees would branch
      // from a stale head and silently miss the Thread's uncommitted edits.
      await this.deps.worktrees.checkpointCommit(
        threadPath,
        `chore(kuro): pre-delegate snapshot ${batchId}`,
      );
    }
    return (
      (threadPath !== null ? await gitHead(threadPath).catch(() => null) : null) ??
      thread.baseCommit ??
      (await gitHead(project.path).catch(() => null))
    );
  }

  /**
   * Merges every settled worker's sub-branch into the Thread checkout, ONE AT A
   * TIME and in the batch's own deterministic order.
   *
   * The parallel phase never merges: two concurrent `git merge` runs against one
   * checkout would both write its index and lose each other's work. A worker
   * that failed or was cancelled already reclaimed its checkout, so only a
   * successful settlement owns a worktree here.
   */
  private async mergeSettled(
    thread: ThreadRecord,
    settlements: readonly WorkerSettlement[],
  ): Promise<SubtaskRecord[]> {
    const finished: SubtaskRecord[] = [];
    for (const settlement of settlements) {
      finished.push(await this.mergeSettlement(thread, settlement));
    }
    return finished;
  }

  private async mergeSettlement(
    thread: ThreadRecord,
    settlement: WorkerSettlement,
  ): Promise<SubtaskRecord> {
    const handle = settlement.subWorktree;
    const subtask = settlement.entry.record;
    if (handle === null) return settlement.subtask;

    const target = thread.worktreePath;
    if (target === null) {
      await this.reclaim(handle);
      return this.finishSubtask(subtask, {
        state: "failed",
        outcome: null,
        error: "The Thread has no checkout to merge this sub-task into",
      });
    }

    try {
      // A sub-task may be cancelled between the parallel phase and this merge:
      // the batch flag and the persisted row are both re-checked right here.
      if (this.isCancelled(subtask)) {
        await this.reclaim(handle);
        return (
          this.deps.threads.getSubtask(subtask.id) ??
          this.finishSubtask(subtask, {
            state: "cancelled",
            outcome: null,
            error: CANCELLED_WHILE_RUNNING,
          })
        );
      }
      const scopeViolation = await this.writeScopeViolation(
        settlement.entry,
        settlement,
        handle,
      );
      if (scopeViolation.length > 0) {
        await this.reclaim(handle);
        return this.finishSubtask(subtask, {
          state: "failed",
          outcome: null,
          error: `Write scope violation: ${scopeViolation.join(", ")}`,
        });
      }
      const merged = await this.deps.worktrees.mergeSubWorktree({
        threadWorktreePath: target,
        subBranch: handle.branch,
        subWorktreePath: handle.worktreePath,
      });
      if (!merged.merged) {
        return this.finishSubtask(subtask, {
          state: "failed",
          outcome: null,
          error: `Merge conflict in ${merged.conflictFiles.join(", ") || "the sub-checkout"}`,
        });
      }
      const finished = this.finishSubtask(subtask, {
        state: "done",
        outcome: settlement.outcome,
        error: null,
      });
      this.deps.eventLog.append(thread.id, "workspace.diff_changed", {
        threadId: thread.id,
      });
      return finished;
    } catch (error) {
      await this.reclaim(handle);
      return this.finishSubtask(subtask, {
        state: "failed",
        outcome: null,
        error: describe(error),
      });
    }
  }

  /**
   * Every file the sub-checkout changed that its declared `writeScope` does not
   * cover. A non-empty answer refuses the merge: a sub-agent that stepped out
   * of its scope must not touch the Thread branch. Fails closed if the base
   * commit is missing or Git cannot compute the diff.
   */
  private async writeScopeViolation(
    entry: QueuedSubtask,
    settlement: WorkerSettlement,
    handle: SubWorktreeHandle,
  ): Promise<string[]> {
    if (entry.writeScope.length === 0) return [];
    const base = settlement.baseCommit;
    if (base === null) {
      throw new Error("Cannot verify writeScope: missing base commit");
    }
    const output = await git(
      handle.worktreePath,
      ["diff", "--name-only", "--no-renames", `${base}..HEAD`],
    );
    return output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .filter((changed) => !matchesWriteScope(changed, entry.writeScope));
  }

  /* --------------------------------------------------------------- Workers */

  private async runOne(
    thread: ThreadRecord,
    project: ProjectRecord,
    batchId: string,
    entry: QueuedSubtask,
    options: { useSubWorktrees: boolean; baseCommit?: string },
  ): Promise<WorkerSettlement> {
    const subtask = entry.record;
    const settle = (
      patch: {
        state: SubtaskState;
        outcome: SubtaskOutcome | null;
        error: string | null;
      },
    ): WorkerSettlement => ({
      entry,
      subtask: this.finishSubtask(subtask, patch),
      subWorktree: null,
      commit: null,
      outcome: null,
      baseCommit: options.baseCommit ?? null,
    });

    if (this.isCancelled(subtask)) {
      return settle({ state: "cancelled", outcome: null, error: CANCELLED_BEFORE_START });
    }

    this.markRunning(subtask, entry);

    // A cancel that landed while this worker was being scheduled still wins: the
    // human's interrupt must never be reverted by a `running` write.
    if (this.isCancelled(subtask)) {
      return settle({ state: "cancelled", outcome: null, error: CANCELLED_BEFORE_START });
    }

    // Registered BEFORE provisioning: a cancel that lands while the sub-worktree
    // is being created must abort this worker, not be lost in the gap.
    const controller = new AbortController();
    this.controllers.set(subtask.id, controller);

    let cwd = thread.worktreePath ?? project.path;
    let subWorktree: SubWorktreeHandle | null = null;
    if (options.useSubWorktrees && options.baseCommit !== undefined) {
      try {
        const provisioned = await this.deps.worktrees.provisionSubWorktree({
          threadId: thread.id,
          subtaskId: subtask.id,
          baseCommit: options.baseCommit,
          projectPath: project.path,
          ...(project.sharedDirectories.length > 0
            ? { sharedDirectories: project.sharedDirectories }
            : {}),
        });
        cwd = provisioned.worktreePath;
        subWorktree = {
          worktreePath: provisioned.worktreePath,
          branch: provisioned.branch,
        };
      } catch (error) {
        this.controllers.delete(subtask.id);
        return settle({
          state: "failed",
          outcome: null,
          error: `Could not provision a sub-worktree: ${describe(error)}`,
        });
      }
    }

    try {
      // Re-checked immediately before the Harness starts: a cancel that landed
      // during provisioning must stop the work instead of running it anyway.
      if (this.isCancelled(subtask) || controller.signal.aborted) {
        await this.reclaim(subWorktree);
        return settle({
          state: "cancelled",
          outcome: null,
          error: CANCELLED_BEFORE_START,
        });
      }

      const result = await runAgent(this.deps.runtime, {
        threadId: thread.id,
        turnId: null,
        subtaskId: subtask.id,
        projectId: project.id,
        worktreePath: cwd,
        runId: `run-${subtask.id}`,
        agentId: `subtask-${subtask.id}`,
        agentRole: subtask.agentLabel,
        agentInstructions: subtaskInstructions(subtask, entry.writeScope),
        harnessId: subtask.harnessId,
        permissionMode: entry.permissionMode,
        objective: subtask.objective,
        prompt: subtaskPrompt(subtask, entry.writeScope),
        nativeSessionId: null,
        allowedTools: READ_ONLY_CONTROL_TOOLS,
        ...(thread.model !== null ? { model: thread.model } : {}),
        signal: controller.signal,
      });

      // An abort is a cancellation, never a failure: the human asked for it, and
      // recording `failed` would misreport what happened.
      if (this.isCancelled(subtask) || controller.signal.aborted) {
        await this.reclaim(subWorktree);
        return settle({
          state: "cancelled",
          outcome: null,
          error: CANCELLED_WHILE_RUNNING,
        });
      }

      if (result.failure !== null) {
        await this.reclaim(subWorktree);
        return settle({ state: "failed", outcome: null, error: result.failure });
      }

      const commit =
        subWorktree === null
          ? null
          : await this.deps.worktrees.checkpointCommit(
              subWorktree.worktreePath,
              `chore(kuro): sub-task ${subtask.id}`,
            );
      const outcome = parseSubtaskOutcome(result.output, commit);

      if (subWorktree !== null) {
        // The merge is OWED, not performed here: it belongs to the serial phase.
        return {
          entry,
          subtask: this.deps.threads.getSubtask(subtask.id) ?? subtask,
          subWorktree,
          commit,
          outcome,
          baseCommit: options.baseCommit ?? null,
        };
      }

      return {
        entry,
        subtask: this.finishSubtask(subtask, {
          state: "done",
          outcome,
          error: null,
        }),
        subWorktree: null,
        commit,
        outcome,
        baseCommit: options.baseCommit ?? null,
      };
    } catch (error) {
      await this.reclaim(subWorktree);
      if (this.isCancelled(subtask) || controller.signal.aborted) {
        return settle({
          state: "cancelled",
          outcome: null,
          error: CANCELLED_WHILE_RUNNING,
        });
      }
      return settle({ state: "failed", outcome: null, error: describe(error) });
    } finally {
      this.controllers.delete(subtask.id);
    }
  }

  private async reclaim(
    subWorktree: { worktreePath: string } | null,
  ): Promise<void> {
    if (subWorktree === null) return;
    await this.deps.worktrees
      .releaseWorktree(subWorktree.worktreePath)
      .catch(() => undefined);
  }

  private isWritable(entry: QueuedSubtask): boolean {
    return (
      entry.permissionMode === "workspace-write" &&
      HARNESS_CAPABILITY_MATRIX[entry.record.harnessId].writable
    );
  }

  /** Whether this sub-task must stop, by batch flag, own flag, or persisted row. */
  private isCancelled(subtask: SubtaskRecord): boolean {
    if (this.cancelledSubtasks.has(subtask.id)) return true;
    if (this.cancelledBatches.has(subtask.batchId)) return true;
    return this.deps.threads.getSubtask(subtask.id)?.state === "cancelled";
  }

  /* --------------------------------------------------------------- Persistence */

  private markRunning(subtask: SubtaskRecord, entry: QueuedSubtask): void {
    const updated = this.deps.threads.updateSubtask(subtask.id, {
      state: "running",
    });
    this.updateSubtaskItem(entry.itemId, updated);
    this.emitSubtaskUpdated(updated);
  }

  private finishSubtask(
    subtask: SubtaskRecord,
    patch: {
      state: SubtaskState;
      outcome: SubtaskOutcome | null;
      error: string | null;
    },
  ): SubtaskRecord {
    const updated = this.deps.threads.updateSubtask(subtask.id, {
      state: patch.state,
      outcome: patch.outcome,
      error: patch.error,
      finishedAt: this.now(),
    });
    this.updateSubtaskItem(this.subtaskItemId(updated), updated);
    this.emitSubtaskUpdated(updated);
    return updated;
  }

  /** The Timeline card of one sub-task, from the live batch or the transcript. */
  private subtaskItemId(subtask: SubtaskRecord): string | null {
    const entry = this.entries.get(subtask.id);
    if (entry !== undefined) return entry.itemId;
    for (const item of this.deps.threads.listItems(subtask.threadId)) {
      if (item.kind !== "subtask") continue;
      const payload = item.payload as SubtaskTimelinePayload;
      if (payload.subtaskId === subtask.id) return item.id;
    }
    return null;
  }

  private appendSubtaskItem(
    record: SubtaskRecord,
    _permissionMode: AgentPermissionMode,
  ): TimelineItemRecord {
    const item = this.deps.threads.appendItem({
      threadId: record.threadId,
      turnId: null,
      kind: "subtask",
      payload: subtaskPayload(record),
    });
    this.deps.eventLog.append(record.threadId, "timeline.item_added", {
      itemId: item.id,
      kind: item.kind,
      seq: item.seq,
      turnId: item.turnId,
      payload: item.payload,
    });
    return item;
  }

  private updateSubtaskItem(itemId: string | null, record: SubtaskRecord): void {
    if (itemId === null) return;
    const item = this.deps.threads.updateItem(itemId, subtaskPayload(record));
    this.deps.eventLog.append(record.threadId, "timeline.item_updated", {
      itemId: item.id,
      kind: item.kind,
      seq: item.seq,
      turnId: item.turnId,
      payload: item.payload,
    });
  }

  /**
   * One `subtask.updated` event carries BOTH the flat fields a reducer patches
   * with and the whole `SubtaskRecord`, so a live client can render a sub-task
   * card without a second round trip.
   */
  private emitSubtaskUpdated(record: SubtaskRecord): void {
    this.deps.eventLog.append(record.threadId, "subtask.updated", {
      subtaskId: record.id,
      batchId: record.batchId,
      state: record.state,
      agentLabel: record.agentLabel,
      summary: record.outcome?.summary ?? null,
      commit: record.outcome?.commit ?? null,
      error: record.error,
      subtask: record,
    });
  }

  private appendNote(threadId: string, message: string): void {
    const item = this.deps.threads.appendItem({
      threadId,
      turnId: null,
      kind: "system_note",
      payload: { level: "info", message },
    });
    this.deps.eventLog.append(threadId, "timeline.item_added", {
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

  private registerBatch(threadId: string, batchId: string): void {
    const batches =
      this.activeBatchesByThread.get(threadId) ?? new Set<string>();
    batches.add(batchId);
    this.activeBatchesByThread.set(threadId, batches);
  }

  private trackThreadInflight(threadId: string, promise: Promise<void>): void {
    const promises = this.threadInflight.get(threadId) ?? new Set<Promise<void>>();
    promises.add(promise);
    this.threadInflight.set(threadId, promises);
    void promise.then(
      () => {
        promises.delete(promise);
        if (promises.size === 0) this.threadInflight.delete(threadId);
      },
      () => {
        promises.delete(promise);
        if (promises.size === 0) this.threadInflight.delete(threadId);
      },
    );
  }

  /** Forgets one finished batch: no cancel marker outlives the work it stopped. */
  private endBatch(
    threadId: string,
    batchId: string,
    queued: readonly QueuedSubtask[],
  ): void {
    const batches = this.activeBatchesByThread.get(threadId);
    if (batches !== undefined) {
      batches.delete(batchId);
      if (batches.size === 0) this.activeBatchesByThread.delete(threadId);
    }
    this.cancelledBatches.delete(batchId);
    for (const entry of queued) {
      this.entries.delete(entry.record.id);
      this.cancelledSubtasks.delete(entry.record.id);
    }
  }
}

/** The Timeline card of one sub-task, including everything it reported. */
function subtaskPayload(record: SubtaskRecord): SubtaskTimelinePayload {
  return {
    subtaskId: record.id,
    agentLabel: record.agentLabel,
    harnessId: record.harnessId,
    objective: record.objective,
    state: record.state,
    batchId: record.batchId,
    writeScope: [...record.writeScope],
    summary: record.outcome?.summary ?? null,
    commit: record.outcome?.commit ?? null,
    artifacts: [...(record.outcome?.artifacts ?? [])],
    decisions: [...(record.outcome?.decisions ?? [])],
    verification: record.outcome?.verification ?? null,
    error: record.error,
  };
}

/** Runs `worker` over `items` with at most `limit` in flight, preserving order. */
async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let cursor = 0;
  const runners: Promise<void>[] = [];
  const workers = Math.max(1, Math.min(limit, items.length));
  for (let index = 0; index < workers; index += 1) {
    runners.push(
      (async () => {
        while (true) {
          const current = cursor;
          cursor += 1;
          const item = items[current];
          if (item === undefined) return;
          results[current] = await worker(item);
        }
      })(),
    );
  }
  await Promise.all(runners);
  return results;
}

function summarizeBatch(
  batchId: string,
  subtasks: readonly SubtaskRecord[],
  done: number,
): string {
  const lines = [`Batch ${batchId} finished: ${done}/${subtasks.length} sub-task(s) succeeded.`];
  for (const subtask of subtasks) {
    const detail =
      subtask.state === "done"
        ? (subtask.outcome?.summary ?? "done")
        : (subtask.error ?? subtask.state);
    lines.push(`- ${subtask.agentLabel} [${subtask.state}]: ${detail}`);
  }
  return lines.join("\n");
}

function subtaskInstructions(
  subtask: SubtaskRecord,
  writeScope: readonly string[],
): string {
  const scope =
    writeScope.length === 0
      ? "You may not write files; report findings only."
      : `You may write only these Project-relative paths: ${writeScope.join(", ")}.`;
  return [
    `You are ${subtask.agentLabel}, a sub-agent of a Kuro Thread.`,
    `Objective: ${subtask.objective}`,
    scope,
    "Finish with a fenced ```json block containing summary, artifacts, decisions, rejected, and verification.",
  ].join("\n");
}

function subtaskPrompt(
  subtask: SubtaskRecord,
  writeScope: readonly string[],
): string {
  return [
    `# Sub-task: ${subtask.agentLabel}`,
    subtask.objective,
    writeScope.length === 0
      ? "# Write scope\nnone"
      : `# Write scope\n${writeScope.join("\n")}`,
    '# Report\nEnd with a fenced ```json block: {"summary": string, "artifacts": string[], "decisions": string[], "rejected": string[], "verification": string | null}',
  ].join("\n\n");
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether one changed path is inside a declared `writeScope` entry. */
function matchesWriteScope(changedPath: string, scope: readonly string[]): boolean {
  const pathName = changedPath.replace(/^\.\/+/, "");
  return scope.some((raw) => {
    const entry = raw.trim().replace(/^\.\/+/, "").replace(/\/+$/, "");
    if (entry.length === 0) return false;
    return pathName === entry || pathName.startsWith(`${entry}/`);
  });
}

/** A bounded sleep used only to pace a wait loop. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
