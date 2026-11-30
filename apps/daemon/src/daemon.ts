import { randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import type { Hono } from "hono";
import type {
  HarnessAdapter,
  HarnessDescriptor,
  InterruptedRecoverySummary,
} from "@kuro/core";
import { MissionEventBus } from "./eventBus.ts";
import { CliHarnessAdapter } from "./harness/cliAdapter.ts";
import { LocalHarnessDiscovery } from "./harness/discovery.ts";
import { HarnessAdapterRegistry } from "./harness/registry.ts";
import { HARNESS_SPECS, descriptorFor } from "./harness/specs.ts";
import { HomeRepo } from "./homeRepo.ts";
import { createHttpApp } from "./http.ts";
import { MissionRunner } from "./missionRunner.ts";
import {
  canonicalPath,
  isPathInside,
  resolveDaemonPaths,
  type DaemonPaths,
  RuntimeStoreIsolationError,
} from "./paths.ts";
import { RuntimeStore } from "./store.ts";

export { RuntimeStoreIsolationError };

export class DaemonAlreadyRunningError extends Error {
  readonly lockPath: string;
  readonly pid: number;

  constructor(lockPath: string, pid: number) {
    super(
      `Another Kuro Daemon is already using this runtime store (pid ${pid}, lock ${lockPath})`,
    );
    this.name = "DaemonAlreadyRunningError";
    this.lockPath = lockPath;
    this.pid = pid;
  }
}

interface DaemonLockOwner {
  pid: number;
  token: string;
  startedAt: string;
}

interface LockFileSnapshot {
  raw: string;
  owner: DaemonLockOwner | null;
}

const LOCK_RETRY_ATTEMPTS = 50;
const LOCK_RETRY_DELAY_MS = 5;
/** A reclaim mutex older than this was left behind by a crashed reclaimer. */
const RECLAIM_MUTEX_STALE_MS = 5_000;

/**
 * Exclusive ownership of one runtime store.
 *
 * Symlink aliases to the same SQLite file resolve to the same canonical lock
 * path. The lock is published with `link(2)` from a fully written temporary
 * file, so a competing Daemon can never observe an empty/torn lock file and
 * mistake a live owner for a stale one. Stale reclamation is serialized through
 * an atomic mutex directory and re-verifies the owner before unlinking.
 */
class DaemonRuntimeLock {
  readonly lockPath: string;
  private readonly token: string;

  private constructor(lockPath: string, token: string) {
    this.lockPath = lockPath;
    this.token = token;
  }

  static async acquire(stateDbPath: string): Promise<DaemonRuntimeLock> {
    await mkdir(path.dirname(stateDbPath), { recursive: true });
    // Any symlink alias of the same database must map to the same lock file.
    const lockPath = `${canonicalPath(stateDbPath)}.lock`;
    await mkdir(path.dirname(lockPath), { recursive: true });

    const token = randomUUID();
    const payload = JSON.stringify({
      pid: process.pid,
      token,
      startedAt: new Date().toISOString(),
    } satisfies DaemonLockOwner);

    for (let attempt = 0; attempt < LOCK_RETRY_ATTEMPTS; attempt += 1) {
      if (publishLock(lockPath, payload)) {
        return new DaemonRuntimeLock(lockPath, token);
      }

      // `EEXIST`: the lock was published atomically with complete JSON, so a
      // live owner is detected before SQLite is opened or recovery runs.
      const observed = await readLockFile(lockPath);
      const owner = observed?.owner ?? null;
      if (owner !== null && isProcessAlive(owner.pid)) {
        throw new DaemonAlreadyRunningError(lockPath, owner.pid);
      }

      await reclaimStaleLock(lockPath);
      await delay(LOCK_RETRY_DELAY_MS);
    }

    throw new Error(`Could not acquire Kuro Daemon lock: ${lockPath}`);
  }

  async release(): Promise<void> {
    // Only the instance that still owns the lock may delete it.
    const current = await readLockFile(this.lockPath);
    if (current === null || current.owner?.token !== this.token) return;
    try {
      await unlink(this.lockPath);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
  }
}

/**
 * Writes the complete lock payload to a unique temporary file and atomically
 * publishes it with a hard link. `lockPath` is therefore born with its content
 * already present: there is no empty-file window for a rival Daemon to observe.
 */
function publishLock(lockPath: string, payload: string): boolean {
  const tmpPath = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    linkSync(tmpPath, lockPath);
    return true;
  } catch (error) {
    if (isErrno(error, "EEXIST")) return false;
    throw error;
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Already published (the link shares the inode) or never created.
    }
  }
}

async function reclaimStaleLock(lockPath: string): Promise<void> {
  const mutexPath = `${lockPath}.reclaiming`;
  if (!(await acquireReclaimMutex(mutexPath))) return;

  try {
    // Re-read inside the mutex: a lock published by a concurrently starting
    // Daemon is live and must win; only a still-dead/invalid lock is reclaimed.
    const current = await readLockFile(lockPath);
    if (current === null) return;
    if (current.owner !== null && isProcessAlive(current.owner.pid)) {
      throw new DaemonAlreadyRunningError(lockPath, current.owner.pid);
    }
    try {
      await unlink(lockPath);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
  } finally {
    try {
      rmdirSync(mutexPath);
    } catch {
      // Best effort: a leftover empty mutex is aged out by the next reclaimer.
    }
  }
}

async function acquireReclaimMutex(mutexPath: string): Promise<boolean> {
  for (let attempt = 0; attempt < LOCK_RETRY_ATTEMPTS; attempt += 1) {
    try {
      mkdirSync(mutexPath, { mode: 0o700 });
      return true;
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
    }

    if (reclaimMutexIsStale(mutexPath)) {
      try {
        rmdirSync(mutexPath);
      } catch {
        // Another reclaimer removed it first.
      }
      continue;
    }

    await delay(LOCK_RETRY_DELAY_MS * (1 + (attempt % 5)));
  }
  return false;
}

function reclaimMutexIsStale(mutexPath: string): boolean {
  try {
    return Date.now() - statSync(mutexPath).mtimeMs > RECLAIM_MUTEX_STALE_MS;
  } catch {
    return false;
  }
}

async function readLockFile(
  lockPath: string,
): Promise<LockFileSnapshot | null> {
  let raw: string;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    // Unreadable (e.g. a directory): treat it as an invalid, reclaimable lock.
    return { raw: "", owner: null };
  }
  return { raw, owner: parseLockOwner(raw) };
}

function parseLockOwner(raw: string): DaemonLockOwner | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { pid, token, startedAt } = parsed as {
      pid?: unknown;
      token?: unknown;
      startedAt?: unknown;
    };
    if (
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof startedAt !== "string"
    ) {
      return null;
    }
    return {
      pid,
      token: typeof token === "string" ? token : "",
      startedAt,
    };
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrno(error, "EPERM");
  }
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Minimal seam so tests can inject deterministic Harness discovery. */
export interface HarnessDiscovery {
  discover(): Promise<HarnessDescriptor[]>;
}

export interface CreateDaemonOptions {
  homeRepoPath?: string;
  stateDbPath?: string;
  host?: string;
  port?: number;
  /** Replace only the Harness adapters; everything else stays real. */
  adapters?: readonly HarnessAdapter[];
  /** Replace host CLI discovery entirely (takes precedence over adapters). */
  discovery?: HarnessDiscovery;
  now?: () => Date;
  idFactory?: () => string;
}

export interface DaemonAddress {
  host: string;
  port: number;
  url: string;
}

/**
 * The local TypeScript control plane (ADR-0002, ADR-0007): boots the Home Repo,
 * discovers Harnesses, opens the runtime store, recovers in-flight state, and
 * serves the Zod-validated local HTTP/SSE API.
 */
export class KuroDaemon {
  readonly homeRepo: HomeRepo;
  readonly store: RuntimeStore;
  readonly runner: MissionRunner;
  readonly bus: MissionEventBus;
  readonly app: Hono;
  readonly descriptors: readonly HarnessDescriptor[];
  readonly adapters: HarnessAdapterRegistry;
  readonly paths: DaemonPaths;
  readonly recovery: InterruptedRecoverySummary;

  private readonly lock: DaemonRuntimeLock;
  private server: ServerType | null = null;
  private address: DaemonAddress | null = null;
  private stopped = false;

  constructor(params: {
    paths: DaemonPaths;
    homeRepo: HomeRepo;
    store: RuntimeStore;
    bus: MissionEventBus;
    runner: MissionRunner;
    adapters: HarnessAdapterRegistry;
    descriptors: readonly HarnessDescriptor[];
    recovery: InterruptedRecoverySummary;
    lock: DaemonRuntimeLock;
  }) {
    this.paths = params.paths;
    this.homeRepo = params.homeRepo;
    this.store = params.store;
    this.bus = params.bus;
    this.runner = params.runner;
    this.adapters = params.adapters;
    this.descriptors = params.descriptors;
    this.recovery = params.recovery;
    this.lock = params.lock;
    this.app = createHttpApp({
      homeRepo: this.homeRepo,
      store: this.store,
      runner: this.runner,
      descriptors: this.descriptors,
      bus: this.bus,
      stateDbPath: this.paths.stateDbPath,
    });
  }

  async start(): Promise<DaemonAddress> {
    if (this.server) return this.address as DaemonAddress;
    const server = serve({
      fetch: this.app.fetch,
      hostname: this.paths.host,
      port: this.paths.port,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const onListening = (): void => {
          server.off("error", onError);
          resolve();
        };
        const onError = (error: Error): void => {
          server.off("listening", onListening);
          reject(error);
        };
        server.once("listening", onListening);
        server.once("error", onError);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Daemon HTTP server did not expose a TCP address");
      }
      this.server = server;
      this.address = {
        host: this.paths.host,
        port: address.port,
        url: `http://${this.paths.host}:${address.port}`,
      };
      return this.address;
    } catch (error) {
      // A bind failure after lock acquisition must release ownership so the
      // next Daemon boot can recover the interrupted runtime state.
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.bus.clear();
    this.runner.abortAll();
    await this.runner.settledAll();

    const server = this.server;
    this.server = null;
    if (server) {
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      (server as unknown as { closeAllConnections?: () => void })
        .closeAllConnections?.();
      await closed;
    }
    try {
      this.store.close();
    } finally {
      await this.lock.release();
    }
  }
}

export async function createDaemon(
  options: CreateDaemonOptions = {},
): Promise<KuroDaemon> {
  const envPaths = resolveDaemonPaths();
  const paths: DaemonPaths = {
    homeRepoPath: path.resolve(options.homeRepoPath ?? envPaths.homeRepoPath),
    stateDbPath: path.resolve(options.stateDbPath ?? envPaths.stateDbPath),
    host: options.host ?? envPaths.host,
    port: options.port ?? envPaths.port,
  };

  if (
    canonicalPath(paths.stateDbPath) === canonicalPath(paths.homeRepoPath) ||
    isPathInside(paths.stateDbPath, paths.homeRepoPath)
  ) {
    throw new RuntimeStoreIsolationError(
      paths.stateDbPath,
      paths.homeRepoPath,
    );
  }

  const lock = await DaemonRuntimeLock.acquire(paths.stateDbPath);

  try {
    // Discovery runs before Home Repo seeding so starter Agents can bind to a
    // Harness that is actually usable on this machine.
    const descriptors = await resolveDescriptors(options);
    const injectedAdapters = options.adapters;
    const adapters = new HarnessAdapterRegistry(
      injectedAdapters ??
        descriptors
          .filter((descriptor) => descriptor.installed)
          .map((descriptor) => new CliHarnessAdapter(descriptor)),
    );
    const availableHarnesses = injectedAdapters
      ? [...new Set(injectedAdapters.map((adapter) => adapter.descriptor.id))]
      : descriptors
          .filter((descriptor) => descriptor.installed)
          .map((descriptor) => descriptor.id);

    const homeRepo = new HomeRepo({
      path: paths.homeRepoPath,
      stateDbPath: paths.stateDbPath,
      now: options.now,
      idFactory: options.idFactory,
    });
    await homeRepo.init({ availableHarnesses });

    // The runtime store may also never hide inside an already registered
    // Project repository (ADR-0009).
    for (const project of await homeRepo.listProjects()) {
      if (isPathInside(paths.stateDbPath, project.path)) {
        throw new RuntimeStoreIsolationError(
          paths.stateDbPath,
          project.path,
          "registered Project",
        );
      }
    }

    let store: RuntimeStore | null = null;
    try {
      store = new RuntimeStore({
        path: paths.stateDbPath,
        now: options.now,
      });
      const recovery = store.markInflightAsInterrupted("daemon_restart");

      const bus = new MissionEventBus();
      const runner = new MissionRunner({
        store,
        homeRepo,
        adapters,
        bus,
        idFactory: options.idFactory,
        now: options.now,
      });

      return new KuroDaemon({
        paths,
        homeRepo,
        store,
        bus,
        runner,
        adapters,
        descriptors,
        recovery,
        lock,
      });
    } catch (error) {
      store?.close();
      throw error;
    }
  } catch (error) {
    await lock.release();
    throw error;
  }
}

/**
 * Injected adapters imply a deterministic descriptor set: no host CLI binary is
 * spawned during tests. Real discovery only runs when neither an adapter set
 * nor an explicit discovery override is supplied.
 */
async function resolveDescriptors(
  options: CreateDaemonOptions,
): Promise<HarnessDescriptor[]> {
  if (options.discovery) return options.discovery.discover();
  if (options.adapters) {
    const injected = new Map<HarnessDescriptor["id"], HarnessDescriptor>(
      options.adapters.map((adapter) => [adapter.descriptor.id, adapter.descriptor]),
    );
    return HARNESS_SPECS.map(
      (spec) =>
        injected.get(spec.id) ??
        descriptorFor(spec, {
          installed: false,
          version: null,
          binaryPath: null,
        }),
    );
  }
  return new LocalHarnessDiscovery().discover();
}
