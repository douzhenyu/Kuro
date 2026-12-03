import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EvolutionStoreV2 } from "./evolution/store.ts";
import { canonicalPath } from "./paths.ts";

export interface RuntimeStoreOptions {
  path: string;
  /** Injectable clock retained for deterministic callers. */
  now?: () => Date;
}

/** A second Daemon tried to open the same runtime store. */
export class DaemonAlreadyRunningError extends Error {
  readonly dbPath: string;
  constructor(dbPath: string) {
    super(
      `Another Kuro Daemon already owns the runtime store ${dbPath}. Stop it before starting a second one.`,
    );
    this.name = "DaemonAlreadyRunningError";
    this.dbPath = dbPath;
  }
}

const SQLITE_BUSY_ERRCODE = 5;
const SQLITE_LOCKED_ERRCODE = 6;

function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { errcode, message } = error as { errcode?: unknown; message?: unknown };
  if (errcode === SQLITE_BUSY_ERRCODE || errcode === SQLITE_LOCKED_ERRCODE) return true;
  return typeof message === "string" && message.includes("database is locked");
}

/**
 * Process-level ownership of the runtime store (ADR-0009), enforced by the
 * kernel through a dedicated SQLite database that holds one `BEGIN EXCLUSIVE`
 * transaction for the life of the Daemon. The OS releases it when the process
 * dies, so an abruptly killed Daemon leaves nothing to reap.
 *
 * The sidecar path never ends in `.db` and is **never unlinked**: removing a
 * lock file after closing it splits the inode, letting two processes believe
 * they own the same store.
 */
const OWNERSHIP_LOCK_SUFFIX = ".kuro-lock";

class StoreOwnershipLock {
  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  static acquire(dbPath: string): StoreOwnershipLock {
    const lockPath = `${dbPath}${OWNERSHIP_LOCK_SUFFIX}`;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(lockPath);
      db.exec("PRAGMA busy_timeout = 0;");
      db.exec("PRAGMA locking_mode = EXCLUSIVE;");
      db.exec("BEGIN EXCLUSIVE;");
      db.exec("CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY, pid INTEGER);");
      db.prepare("INSERT INTO owner (pid) VALUES (?)").run(process.pid);
      return new StoreOwnershipLock(db);
    } catch (error) {
      db?.close();
      if (isSqliteBusy(error)) throw new DaemonAlreadyRunningError(dbPath);
      throw error;
    }
  }

  release(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // SQLite may already have rolled the transaction back.
    }
    try {
      this.db.close();
    } catch {
      // Closing an already-closed handle is not an ownership failure.
    }
  }
}

/** Opens the state database; ownership is already held by the caller. */
function openRuntimeStore(dbPath: string): DatabaseSync {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 0;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    return db;
  } catch (error) {
    db?.close();
    if (isSqliteBusy(error)) throw new DaemonAlreadyRunningError(dbPath);
    throw error;
  }
}

/**
 * The local runtime store (ADR-0009): SQLite is authoritative for Brain v2
 * state (missions, briefs, provenance, permissions, Evolutions). It is never
 * the Home Repo, and it owns no v1 tables.
 */
export class RuntimeStore {
  readonly path: string;
  private readonly db: DatabaseSync;
  /** Kernel-enforced ownership proof, released when the store closes. */
  private readonly ownership: StoreOwnershipLock | null;
  private readonly now: () => Date;
  private transactionDepth = 0;

  constructor(options: RuntimeStoreOptions) {
    this.now = options.now ?? (() => new Date());
    if (options.path === ":memory:") {
      this.path = options.path;
      this.db = new DatabaseSync(this.path);
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.ownership = null;
      return;
    }
    const resolvedPath = path.resolve(options.path);
    mkdirSync(path.dirname(resolvedPath), { recursive: true });
    // Every alias of the same database must report the same identity.
    this.path = canonicalPath(resolvedPath);
    this.ownership = StoreOwnershipLock.acquire(this.path);
    try {
      this.db = openRuntimeStore(this.path);
    } catch (error) {
      this.ownership.release();
      throw error;
    }
  }

  /** The raw connection, shared by the v2 stores (one file, one owner). */
  rawDb(): DatabaseSync {
    return this.db;
  }

  /**
   * Transitional read-through for the un-migrated Desktop (removed in 2B-2):
   * the Evolution ledger is authoritative in `evolutions_v2`.
   */
  listEvolutions(missionId?: string) {
    return new EvolutionStoreV2(this.db).list(missionId);
  }

  /** The current time as an ISO string, from the injectable clock. */
  nowIso(): string {
    return this.now().toISOString();
  }

  /**
   * Runs `fn` inside one immediate transaction. Multi-row transitions and the
   * rows describing them commit or roll back together. Nested calls join the
   * enclosing transaction instead of failing.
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

  /** Closes the database and releases the cross-process ownership lock. */
  close(): void {
    try {
      this.db.close();
    } finally {
      this.ownership?.release();
    }
  }
}
