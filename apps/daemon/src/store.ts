import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assertMissionTransition,
  INFLIGHT_MISSION_STATES,
  INFLIGHT_TASK_STATES,
  INFLIGHT_WORKER_RUN_STATES,
} from "@kuro/core";
import { canonicalPath } from "./paths.ts";
import type {
  HarnessId,
  InterruptedRecoverySummary,
  MissionDetail,
  MissionEvent,
  MissionEventType,
  MissionRecord,
  MissionState,
  TaskRecord,
  TaskState,
  WorkerRunRecord,
  WorkerRunState,
} from "@kuro/core";

interface MissionRow {
  id: string;
  project_id: string;
  objective: string;
  state: string;
  mode: string;
  squad_id: string;
  leader_agent_id: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  failure_reason: string | null;
}

interface TaskRow {
  id: string;
  mission_id: string;
  objective: string;
  state: string;
  created_at: string;
  updated_at: string;
}

interface WorkerRunRow {
  id: string;
  mission_id: string;
  task_id: string;
  agent_id: string;
  harness_id: string;
  state: string;
  started_at: string;
  finished_at: string | null;
  failure_reason: string | null;
}

interface EventRow {
  id: number;
  mission_id: string;
  sequence: number;
  type: string;
  payload: string;
  created_at: string;
}

export interface RuntimeStoreOptions {
  path: string;
  now?: () => Date;
}

/**
 * Thrown when a second Daemon tries to own a runtime store that another Daemon
 * (in this process or any other) already owns.
 */
export class DaemonAlreadyRunningError extends Error {
  readonly stateDbPath: string;

  constructor(stateDbPath: string) {
    super(`Another Kuro Daemon already owns the runtime store ${stateDbPath}`);
    this.name = "DaemonAlreadyRunningError";
    this.stateDbPath = stateDbPath;
  }
}

export interface CreateMissionInput {
  id: string;
  projectId: string;
  objective: string;
  mode: "solo" | "squad";
  squadId: string;
  leaderAgentId: string;
}

export interface CreateTaskInput {
  id: string;
  missionId: string;
  objective: string;
}

export interface CreateWorkerRunInput {
  id: string;
  missionId: string;
  taskId: string;
  agentId: string;
  harnessId: HarnessId;
}

export interface AppendEventInput {
  missionId: string;
  type: MissionEventType;
  payload?: Record<string, unknown>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  objective TEXT NOT NULL,
  state TEXT NOT NULL,
  mode TEXT NOT NULL,
  squad_id TEXT NOT NULL,
  leader_agent_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  failure_reason TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  objective TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_runs (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  agent_id TEXT NOT NULL,
  harness_id TEXT NOT NULL,
  state TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  failure_reason TEXT
);

CREATE TABLE IF NOT EXISTS mission_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mission_id TEXT NOT NULL REFERENCES missions(id),
  sequence INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (mission_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_missions_project ON missions(project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_mission ON tasks(mission_id);
CREATE INDEX IF NOT EXISTS idx_worker_runs_mission ON worker_runs(mission_id);
CREATE INDEX IF NOT EXISTS idx_mission_events_mission ON mission_events(mission_id, sequence);
`;

const SQLITE_BUSY_ERRCODE = 5;
const SQLITE_LOCKED_ERRCODE = 6;

/** `?, ?, ?` for a bound `IN (...)` list, so state lists are never retyped. */
function placeholders(values: readonly string[]): string {
  return values.map(() => "?").join(", ");
}

function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { errcode, message } = error as { errcode?: unknown; message?: unknown };
  if (errcode === SQLITE_BUSY_ERRCODE || errcode === SQLITE_LOCKED_ERRCODE) {
    return true;
  }
  return typeof message === "string" && message.includes("database is locked");
}

/**
 * Opens the runtime store and takes exclusive ownership of it (ADR-0009).
 *
 * SQLite holds an OS-kernel `fcntl` inode lock (plus a per-inode lock table for
 * same-process handles) from the first write until the handle is closed. Taking
 * that lock inside one immediate write transaction therefore grants ownership
 * atomically: symlink aliases, concurrent in-process boots, and separate OS
 * processes all observe `SQLITE_BUSY` before they can read or mutate a row, and
 * an abruptly killed Daemon releases the lock with no stale lock files.
 */
function openExclusiveRuntimeStore(dbPath: string): DatabaseSync {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath);
    // Fail fast instead of waiting for another owner to release the store.
    db.exec("PRAGMA busy_timeout = 0;");
    db.exec("PRAGMA locking_mode = EXCLUSIVE;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.exec(SCHEMA);
      db.exec("COMMIT;");
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // SQLite may have rolled the transaction back on its own.
      }
      throw error;
    }
    return db;
  } catch (error) {
    db?.close();
    if (isSqliteBusy(error)) throw new DaemonAlreadyRunningError(dbPath);
    throw error;
  }
}

/**
 * The local runtime store (ADR-0009): SQLite is authoritative for Missions,
 * Tasks, Worker Runs, and execution events. It is never the Home Repo.
 */
export class RuntimeStore {
  readonly path: string;
  private readonly db: DatabaseSync;
  private readonly now: () => Date;
  private transactionDepth = 0;

  constructor(options: RuntimeStoreOptions) {
    this.now = options.now ?? (() => new Date());
    if (options.path === ":memory:") {
      this.path = options.path;
      this.db = new DatabaseSync(this.path);
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.db.exec(SCHEMA);
      return;
    }

    const resolvedPath = path.resolve(options.path);
    mkdirSync(path.dirname(resolvedPath), { recursive: true });
    // Every alias of the same database must report the same identity.
    const canonicalDbPath = canonicalPath(resolvedPath);
    this.path = canonicalDbPath;
    this.db = openExclusiveRuntimeStore(canonicalDbPath);
  }

  /**
   * Runs the synchronous `fn` inside one immediate SQLite transaction (ADR-0009).
   * Multi-row transitions and the events describing them must commit or roll
   * back together, so a crash can never persist one without the other. Nested
   * calls join the enclosing transaction instead of failing.
   */
  withTransaction<T>(fn: () => T): T {
    if (this.transactionDepth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.transactionDepth += 1;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite may have rolled the transaction back on its own.
      }
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  createMission(input: CreateMissionInput): MissionRecord {
    const timestamp = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO missions
          (id, project_id, objective, state, mode, squad_id, leader_agent_id,
           created_at, updated_at, completed_at, failure_reason)
         VALUES (?, ?, ?, 'created', ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        input.id,
        input.projectId,
        input.objective,
        input.mode,
        input.squadId,
        input.leaderAgentId,
        timestamp,
        timestamp,
      );
    return this.getMission(input.id) as MissionRecord;
  }

  getMission(missionId: string): MissionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM missions WHERE id = ?")
      .get(missionId) as MissionRow | undefined;
    return row ? toMission(row) : null;
  }

  listMissions(projectId?: string): MissionRecord[] {
    const rows = projectId
      ? (this.db
          .prepare("SELECT * FROM missions WHERE project_id = ? ORDER BY created_at")
          .all(projectId) as unknown as MissionRow[])
      : (this.db
          .prepare("SELECT * FROM missions ORDER BY created_at")
          .all() as unknown as MissionRow[]);
    return rows.map(toMission);
  }

  updateMissionState(
    missionId: string,
    to: MissionState,
    options: { failureReason?: string | null; completedAt?: string | null } = {},
  ): MissionRecord {
    const current = this.getMission(missionId);
    if (!current) throw new Error(`Mission not found: ${missionId}`);
    assertMissionTransition(current.state, to);
    this.db
      .prepare(
        `UPDATE missions
            SET state = ?, updated_at = ?, completed_at = ?, failure_reason = ?
          WHERE id = ?`,
      )
      .run(
        to,
        this.timestamp(),
        options.completedAt ?? current.completedAt,
        options.failureReason ?? current.failureReason,
        missionId,
      );
    return this.getMission(missionId) as MissionRecord;
  }

  createTask(input: CreateTaskInput): TaskRecord {
    const timestamp = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO tasks (id, mission_id, objective, state, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', ?, ?)`,
      )
      .run(input.id, input.missionId, input.objective, timestamp, timestamp);
    return this.getTask(input.id) as TaskRecord;
  }

  getTask(taskId: string): TaskRecord | null {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(taskId) as TaskRow | undefined;
    return row ? toTask(row) : null;
  }

  listTasks(missionId: string): TaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks WHERE mission_id = ? ORDER BY created_at")
      .all(missionId) as unknown as TaskRow[];
    return rows.map(toTask);
  }

  updateTaskState(taskId: string, state: TaskState): TaskRecord {
    this.db
      .prepare("UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?")
      .run(state, this.timestamp(), taskId);
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    return task;
  }

  createWorkerRun(input: CreateWorkerRunInput): WorkerRunRecord {
    const startedAt = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO worker_runs
          (id, mission_id, task_id, agent_id, harness_id, state, started_at,
           finished_at, failure_reason)
         VALUES (?, ?, ?, ?, ?, 'running', ?, NULL, NULL)`,
      )
      .run(
        input.id,
        input.missionId,
        input.taskId,
        input.agentId,
        input.harnessId,
        startedAt,
      );
    return this.getWorkerRun(input.id) as WorkerRunRecord;
  }

  getWorkerRun(workerRunId: string): WorkerRunRecord | null {
    const row = this.db
      .prepare("SELECT * FROM worker_runs WHERE id = ?")
      .get(workerRunId) as WorkerRunRow | undefined;
    return row ? toWorkerRun(row) : null;
  }

  listWorkerRuns(missionId: string): WorkerRunRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM worker_runs WHERE mission_id = ? ORDER BY started_at",
      )
      .all(missionId) as unknown as WorkerRunRow[];
    return rows.map(toWorkerRun);
  }

  updateWorkerRunState(
    workerRunId: string,
    state: WorkerRunState,
    options: { failureReason?: string | null } = {},
  ): WorkerRunRecord {
    this.db
      .prepare(
        `UPDATE worker_runs
            SET state = ?, finished_at = ?, failure_reason = ?
          WHERE id = ?`,
      )
      .run(
        state,
        state === "running" || state === "pending" ? null : this.timestamp(),
        options.failureReason ?? null,
        workerRunId,
      );
    const workerRun = this.getWorkerRun(workerRunId);
    if (!workerRun) throw new Error(`Worker Run not found: ${workerRunId}`);
    return workerRun;
  }

  appendEvent(input: AppendEventInput): MissionEvent {
    const createdAt = this.timestamp();
    const sequence = this.nextSequence(input.missionId);
    const result = this.db
      .prepare(
        `INSERT INTO mission_events
          (mission_id, sequence, type, payload, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        input.missionId,
        sequence,
        input.type,
        JSON.stringify(input.payload ?? {}),
        createdAt,
      );
    return {
      id: Number(result.lastInsertRowid),
      missionId: input.missionId,
      sequence,
      type: input.type,
      payload: input.payload ?? {},
      createdAt,
    };
  }

  listEvents(missionId: string, afterSequence = 0): MissionEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM mission_events
          WHERE mission_id = ? AND sequence > ?
          ORDER BY sequence`,
      )
      .all(missionId, afterSequence) as unknown as EventRow[];
    return rows.map(toEvent);
  }

  getMissionDetail(missionId: string): MissionDetail | null {
    const mission = this.getMission(missionId);
    if (!mission) return null;
    return {
      mission,
      tasks: this.listTasks(missionId),
      workerRuns: this.listWorkerRuns(missionId),
      events: this.listEvents(missionId),
    };
  }

  /**
   * Crash recovery (ADR-0009): any Mission, Task, or Worker Run left in-flight
   * by an unexpected Daemon termination becomes `interrupted` with evidence.
   */
  markInflightAsInterrupted(reason: string): InterruptedRecoverySummary {
    const timestamp = this.timestamp();
    const affected = new Set<string>();
    let missions = 0;
    let tasks = 0;
    let workerRuns = 0;

    this.withTransaction(() => {
      // Eligibility is defined once, in @kuro/core: the SQL placeholders below
      // are derived from the same in-flight state lists the control plane uses.
      const missionRows = this.db
        .prepare(
          `SELECT * FROM missions WHERE state IN (${placeholders(INFLIGHT_MISSION_STATES)})`,
        )
        .all(...INFLIGHT_MISSION_STATES) as unknown as MissionRow[];
      for (const row of missionRows) {
        this.db
          .prepare(
            `UPDATE missions
                SET state = 'interrupted', updated_at = ?, failure_reason = ?
              WHERE id = ?`,
          )
          .run(timestamp, reason, row.id);
        affected.add(row.id);
        missions += 1;
      }

      const taskRows = this.db
        .prepare(
          `SELECT * FROM tasks WHERE state IN (${placeholders(INFLIGHT_TASK_STATES)})`,
        )
        .all(...INFLIGHT_TASK_STATES) as unknown as TaskRow[];
      for (const row of taskRows) {
        this.db
          .prepare("UPDATE tasks SET state = 'interrupted', updated_at = ? WHERE id = ?")
          .run(timestamp, row.id);
        affected.add(row.mission_id);
        tasks += 1;
      }

      const runRows = this.db
        .prepare(
          `SELECT * FROM worker_runs WHERE state IN (${placeholders(INFLIGHT_WORKER_RUN_STATES)})`,
        )
        .all(...INFLIGHT_WORKER_RUN_STATES) as unknown as WorkerRunRow[];
      for (const row of runRows) {
        this.db
          .prepare(
            `UPDATE worker_runs
                SET state = 'interrupted', finished_at = ?, failure_reason = ?
              WHERE id = ?`,
          )
          .run(timestamp, reason, row.id);
        affected.add(row.mission_id);
        workerRuns += 1;
      }

      for (const missionId of affected) {
        this.appendEvent({
          missionId,
          type: "mission.interrupted",
          payload: { reason, recovery: true },
        });
      }
    });

    return { missions, tasks, workerRuns };
  }

  close(): void {
    this.db.close();
  }

  private nextSequence(missionId: string): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(MAX(sequence), 0) AS sequence FROM mission_events WHERE mission_id = ?",
      )
      .get(missionId) as { sequence: number };
    return row.sequence + 1;
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

function toMission(row: MissionRow): MissionRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    objective: row.objective,
    state: row.state as MissionState,
    mode: row.mode as "solo" | "squad",
    squadId: row.squad_id,
    leaderAgentId: row.leader_agent_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    failureReason: row.failure_reason,
  };
}

function toTask(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    objective: row.objective,
    state: row.state as TaskState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toWorkerRun(row: WorkerRunRow): WorkerRunRecord {
  return {
    id: row.id,
    missionId: row.mission_id,
    taskId: row.task_id,
    agentId: row.agent_id,
    harnessId: row.harness_id as HarnessId,
    state: row.state as WorkerRunState,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    failureReason: row.failure_reason,
  };
}

function toEvent(row: EventRow): MissionEvent {
  return {
    id: row.id,
    missionId: row.mission_id,
    sequence: row.sequence,
    type: row.type as MissionEventType,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}
