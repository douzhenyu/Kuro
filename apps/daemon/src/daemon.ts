import { mkdir, open, readFile, unlink } from "node:fs/promises";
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
import { HomeRepo } from "./homeRepo.ts";
import { createHttpApp } from "./http.ts";
import { MissionRunner } from "./missionRunner.ts";
import {
  canonicalPath,
  isPathInside,
  resolveDaemonPaths,
  type DaemonPaths,
} from "./paths.ts";
import { RuntimeStore } from "./store.ts";

export class RuntimeStoreIsolationError extends Error {
  readonly stateDbPath: string;
  readonly homeRepoPath: string;

  constructor(stateDbPath: string, homeRepoPath: string) {
    super(
      `Runtime store ${stateDbPath} must not live inside the Home Repo ${homeRepoPath}`,
    );
    this.name = "RuntimeStoreIsolationError";
    this.stateDbPath = stateDbPath;
    this.homeRepoPath = homeRepoPath;
  }
}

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
  startedAt: string;
}

/**
 * Exclusive ownership of one runtime store. A stale lock from a dead process is
 * reclaimed; a live owner blocks a second Daemon before SQLite is opened or any
 * in-flight Mission is marked interrupted.
 */
class DaemonRuntimeLock {
  readonly lockPath: string;

  private constructor(lockPath: string) {
    this.lockPath = lockPath;
  }

  static async acquire(stateDbPath: string): Promise<DaemonRuntimeLock> {
    const lockPath = `${stateDbPath}.lock`;
    await mkdir(path.dirname(lockPath), { recursive: true });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const handle = await open(lockPath, "wx");
        try {
          const owner: DaemonLockOwner = {
            pid: process.pid,
            startedAt: new Date().toISOString(),
          };
          await handle.writeFile(JSON.stringify(owner), "utf8");
        } finally {
          await handle.close();
        }
        return new DaemonRuntimeLock(lockPath);
      } catch (error) {
        if (!isErrno(error, "EEXIST")) throw error;
      }

      const owner = await readLockOwner(lockPath);
      if (owner !== null && isProcessAlive(owner.pid)) {
        throw new DaemonAlreadyRunningError(lockPath, owner.pid);
      }

      // Re-check immediately before reclaiming so a concurrently starting
      // Daemon that just wrote a live lock is never clobbered.
      const current = await readLockOwner(lockPath);
      if (current !== null && isProcessAlive(current.pid)) {
        throw new DaemonAlreadyRunningError(lockPath, current.pid);
      }
      try {
        await unlink(lockPath);
      } catch (error) {
        if (!isErrno(error, "ENOENT")) throw error;
      }
    }

    throw new Error(`Could not acquire Kuro Daemon lock: ${lockPath}`);
  }

  async release(): Promise<void> {
    const owner = await readLockOwner(this.lockPath);
    if (owner === null || owner.pid !== process.pid) return;
    try {
      await unlink(this.lockPath);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
  }
}

async function readLockOwner(lockPath: string): Promise<DaemonLockOwner | null> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const pid = (parsed as { pid?: unknown }).pid;
    const startedAt = (parsed as { startedAt?: unknown }).startedAt;
    if (
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof startedAt !== "string"
    ) {
      return null;
    }
    return { pid, startedAt };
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

export interface CreateDaemonOptions {
  homeRepoPath?: string;
  stateDbPath?: string;
  host?: string;
  port?: number;
  /** Replace only the Harness adapters; everything else stays real. */
  adapters?: readonly HarnessAdapter[];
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
    const descriptors = await new LocalHarnessDiscovery().discover();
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
      now: options.now,
      idFactory: options.idFactory,
    });
    await homeRepo.init({ availableHarnesses });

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
