import { randomUUID } from "node:crypto";
import {
  HARNESS_CAPABILITY_MATRIX,
  parseSubtaskOutcome,
  type AgentPermissionMode,
  type DelegateInput,
  type ProjectRecord,
  type SubtaskRecord,
  type SubtaskTimelinePayload,
  type ThreadRecord,
  type TimelineItemRecord,
} from "@kuro/core";
import {
  READ_ONLY_CONTROL_TOOLS,
  type ControlSession,
  type ControlSessionAuth,
} from "../kernel/auth.ts";
import { gitHead } from "../kernel/git/index.ts";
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
 * sub-worktree derived from the Thread's base commit, and their branches are
 * merged back into the Thread branch SERIALLY (Git cannot merge two branches
 * into one checkout at once).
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

const DEFAULT_CONCURRENCY = 4;

export class Delegator {
  private readonly deps: DelegatorDeps;
  private readonly now: () => string;
  private readonly idFactory: () => string;
  private readonly concurrency: number;
  private readonly inflight = new Set<Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly cancelledThreads = new Set<string>();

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
      queued.push({
        record,
        permissionMode,
        writeScope: task.writeScope ?? [],
        runVerify: task.runVerify ?? false,
        itemId: item.id,
      });
      this.deps.eventLog.append(thread.id, "subtask.updated", {
        subtaskId: record.id,
        batchId,
        state: record.state,
        agentLabel: record.agentLabel,
      });
    }

    this.deps.threads.updateThread(thread.id, { state: "running" });
    this.emitThreadUpdated(thread.id);

    const promise = this.runBatch(thread, project, batchId, queued)
      .catch(() => undefined)
      .finally(() => {
        this.inflight.delete(promise);
      });
    this.inflight.add(promise);

    return {
      batchId,
      subtaskIds: created.map((record) => record.id),
      status: "dispatched",
    };
  }

  /** Aborts every sub-task of one Thread (a deleted or interrupted Thread). */
  cancelForThread(threadId: string): void {
    this.cancelledThreads.add(threadId);
    for (const subtask of this.deps.threads.listSubtasks(threadId)) {
      if (subtask.state !== "queued" && subtask.state !== "running") continue;
      this.controllers.get(subtask.id)?.abort();
    }
  }

  /** Awaits every batch currently running. */
  async settledAll(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  /** Aborts everything and forgets the batches (Daemon shutdown). */
  shutdown(): void {
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
  }

  private async runBatch(
    thread: ThreadRecord,
    project: ProjectRecord,
    batchId: string,
    queued: readonly QueuedSubtask[],
  ): Promise<void> {
    const threadPath = thread.worktreePath;
    const writable = queued.filter((entry) => this.isWritable(entry)).length;
    const useSubWorktrees = threadPath !== null && writable >= 2;
    const baseCommit = thread.baseCommit ?? (await gitHead(project.path));

    const runOne = async (entry: QueuedSubtask): Promise<SubtaskRecord> =>
      this.runOne(thread, project, batchId, entry, {
        useSubWorktrees: useSubWorktrees && this.isWritable(entry),
        ...(baseCommit !== null ? { baseCommit } : {}),
      });

    let settled: SubtaskRecord[] = [];
    if (useSubWorktrees) {
      settled = await runWithConcurrency(queued, this.concurrency, runOne);
    } else {
      // One checkout, one writer: the Thread's own directory is serialized.
      for (const entry of queued) settled.push(await runOne(entry));
    }

    const done = settled.filter((subtask) => subtask.state === "done").length;
    const summary = summarizeBatch(batchId, settled, done);
    this.deps.onBatchComplete?.(thread.id, summary);
  }

  private async runOne(
    thread: ThreadRecord,
    project: ProjectRecord,
    batchId: string,
    entry: QueuedSubtask,
    options: { useSubWorktrees: boolean; baseCommit?: string },
  ): Promise<SubtaskRecord> {
    const subtask = entry.record;
    if (
      this.cancelledThreads.has(thread.id) ||
      this.deps.threads.getSubtask(subtask.id)?.state === "cancelled"
    ) {
      return this.finishSubtask(subtask, entry, {
        state: "cancelled",
        outcome: null,
        error: "The Thread was interrupted before this sub-task started",
      });
    }

    this.markRunning(subtask, entry);

    let cwd = thread.worktreePath ?? project.path;
    let subWorktree: { worktreePath: string; branch: string } | null = null;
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
        subWorktree = { worktreePath: provisioned.worktreePath, branch: provisioned.branch };
      } catch (error) {
        return this.finishSubtask(subtask, entry, {
          state: "failed",
          outcome: null,
          error: `Could not provision a sub-worktree: ${describe(error)}`,
        });
      }
    }

    const controller = new AbortController();
    this.controllers.set(subtask.id, controller);
    try {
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

      if (result.failure !== null) {
        await this.reclaim(subWorktree);
        return this.finishSubtask(subtask, entry, {
          state: "failed",
          outcome: null,
          error: result.failure,
        });
      }

      let commit: string | null = null;
      if (subWorktree !== null) {
        commit = await this.deps.worktrees
          .checkpointCommit(
            subWorktree.worktreePath,
            `chore(kuro): sub-task ${subtask.id}`,
          )
          .catch(() => null);
        const target = thread.worktreePath;
        if (target !== null) {
          const merged = await this.deps.worktrees.mergeSubWorktree({
            threadWorktreePath: target,
            subBranch: subWorktree.branch,
            subWorktreePath: subWorktree.worktreePath,
          });
          subWorktree = null;
          if (!merged.merged) {
            return this.finishSubtask(subtask, entry, {
              state: "failed",
              outcome: null,
              error: `Merge conflict in ${merged.conflictFiles.join(", ") || "the sub-checkout"}`,
            });
          }
        }
      }

      const outcome = parseSubtaskOutcome(result.output, commit);
      return this.finishSubtask(subtask, entry, {
        state: "done",
        outcome,
        error: null,
      });
    } catch (error) {
      await this.reclaim(subWorktree);
      return this.finishSubtask(subtask, entry, {
        state: "failed",
        outcome: null,
        error: describe(error),
      });
    } finally {
      this.controllers.delete(subtask.id);
    }
  }

  private async reclaim(
    subWorktree: { worktreePath: string } | null,
  ): Promise<void> {
    if (subWorktree === null) return;
    await this.deps.worktrees.releaseWorktree(subWorktree.worktreePath).catch(() => undefined);
  }

  private isWritable(entry: QueuedSubtask): boolean {
    return (
      entry.permissionMode === "workspace-write" &&
      HARNESS_CAPABILITY_MATRIX[entry.record.harnessId].writable
    );
  }

  private markRunning(subtask: SubtaskRecord, entry: QueuedSubtask): void {
    const updated = this.deps.threads.updateSubtask(subtask.id, { state: "running" });
    this.updateSubtaskItem(entry.itemId, updated);
    this.deps.eventLog.append(subtask.threadId, "subtask.updated", {
      subtaskId: subtask.id,
      batchId: subtask.batchId,
      state: "running",
      agentLabel: subtask.agentLabel,
    });
  }

  private finishSubtask(
    subtask: SubtaskRecord,
    entry: QueuedSubtask,
    patch: Pick<SubtaskRecord, "state"> & {
      outcome: SubtaskRecord["outcome"];
      error: string | null;
    },
  ): SubtaskRecord {
    const updated = this.deps.threads.updateSubtask(subtask.id, {
      state: patch.state,
      outcome: patch.outcome,
      error: patch.error,
      finishedAt: this.now(),
    });
    this.updateSubtaskItem(entry.itemId, updated);
    this.deps.eventLog.append(subtask.threadId, "subtask.updated", {
      subtaskId: updated.id,
      batchId: updated.batchId,
      state: updated.state,
      agentLabel: updated.agentLabel,
      summary: updated.outcome?.summary ?? null,
      commit: updated.outcome?.commit ?? null,
    });
    return updated;
  }

  private appendSubtaskItem(
    record: SubtaskRecord,
    _permissionMode: AgentPermissionMode,
  ): TimelineItemRecord {
    const payload: SubtaskTimelinePayload = {
      subtaskId: record.id,
      agentLabel: record.agentLabel,
      harnessId: record.harnessId,
      objective: record.objective,
      state: record.state,
    };
    const item = this.deps.threads.appendItem({
      threadId: record.threadId,
      turnId: null,
      kind: "subtask",
      payload,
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

  private updateSubtaskItem(itemId: string, record: SubtaskRecord): void {
    const payload: SubtaskTimelinePayload = {
      subtaskId: record.id,
      agentLabel: record.agentLabel,
      harnessId: record.harnessId,
      objective: record.objective,
      state: record.state,
      summary: record.outcome?.summary ?? null,
      commit: record.outcome?.commit ?? null,
      error: record.error,
    };
    const item = this.deps.threads.updateItem(itemId, payload);
    this.deps.eventLog.append(record.threadId, "timeline.item_updated", {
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
