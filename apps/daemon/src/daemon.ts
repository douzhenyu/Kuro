import path from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import type { Hono } from "hono";
import type {
  HarnessAdapter,
  HarnessDescriptor,
  InterruptedRecoverySummary,
} from "@kuro/core";
import { MissionEventBus } from "./eventBus.ts";
import { gitEnclosingRepository } from "./git.ts";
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
import { DaemonAlreadyRunningError, RuntimeStore } from "./store.ts";

export { DaemonAlreadyRunningError, RuntimeStoreIsolationError };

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
  }) {
    this.paths = params.paths;
    this.homeRepo = params.homeRepo;
    this.store = params.store;
    this.bus = params.bus;
    this.runner = params.runner;
    this.adapters = params.adapters;
    this.descriptors = params.descriptors;
    this.recovery = params.recovery;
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
      // A bind failure after ownership acquisition must release the runtime
      // store so the next Daemon boot can recover the interrupted state.
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    // Admission closes before draining: every Mission that starts from here on
    // is rejected, so draining can never race a newly registered Worker Run.
    this.runner.beginShutdown();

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

    this.runner.abortAll();
    await this.runner.settledAll();
    this.bus.clear();
    // Closing the store releases SQLite's exclusive inode lock immediately.
    this.store.close();
  }
}

/**
 * Boots the Daemon (ADR-0002, ADR-0007).
 *
 * The runtime store is validated against the Home Repo and every registered
 * Project before its parent directory or database file is touched, so a
 * misconfigured store can never create an empty directory (or a file) inside a
 * Git-backed knowledge root. Ownership of the store is then claimed before the
 * Home Repo is seeded, so a losing boot writes no starter assets either.
 */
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

  // The Home Repo check runs first: it needs no disk reads and no writes.
  assertRuntimeStoreOutside(
    paths.stateDbPath,
    paths.homeRepoPath,
    "the Home Repo",
  );

  // The runtime store may never live inside ANY Git repository — the Home Repo,
  // a registered Project, or a business repository Kuro has not been told about
  // yet. SQLite would otherwise create its directory and database file inside
  // Git-tracked knowledge before Project registration could reject the binding.
  await assertRuntimeStoreOutsideRepositories(paths.stateDbPath);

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

  // Ownership is claimed before the Home Repo is seeded so exactly one Daemon
  // ever writes starter assets, and a losing boot touches no knowledge root.
  const store = new RuntimeStore({
    path: paths.stateDbPath,
    now: options.now,
  });
  try {
    await homeRepo.init({ availableHarnesses });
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
    });
  } catch (error) {
    store.close();
    throw error;
  }
}

/**
 * The runtime store may never live inside a Git repository of any kind
 * (ADR-0009), because SQLite would write Git-tracked state into a knowledge
 * root Kuro does not own. The nearest existing ancestor is inspected so a store
 * path that does not exist yet is judged by the repository it would land in,
 * and nothing is created here.
 */
async function assertRuntimeStoreOutsideRepositories(
  stateDbPath: string,
): Promise<void> {
  const enclosing = await gitEnclosingRepository(canonicalPath(stateDbPath));
  if (enclosing === null) return;
  throw new RuntimeStoreIsolationError(
    stateDbPath,
    enclosing.root,
    "a Git repository",
  );
}

/**
 * The runtime store may never equal or live inside a Git-backed knowledge root
 * (ADR-0009). Symlink aliases are canonicalized so both sides compare real
 * identities, and no filesystem write happens here.
 */
function assertRuntimeStoreOutside(
  stateDbPath: string,
  containerPath: string,
  containerDescription: string,
): void {
  if (
    canonicalPath(stateDbPath) === canonicalPath(containerPath) ||
    isPathInside(stateDbPath, containerPath)
  ) {
    throw new RuntimeStoreIsolationError(
      stateDbPath,
      containerPath,
      containerDescription,
    );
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
