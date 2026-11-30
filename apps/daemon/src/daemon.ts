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
    this.store.close();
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
    paths.stateDbPath === paths.homeRepoPath ||
    isPathInside(paths.stateDbPath, paths.homeRepoPath)
  ) {
    throw new RuntimeStoreIsolationError(
      paths.stateDbPath,
      paths.homeRepoPath,
    );
  }

  const homeRepo = new HomeRepo({
    path: paths.homeRepoPath,
    now: options.now,
    idFactory: options.idFactory,
  });
  await homeRepo.init();

  const descriptors = await new LocalHarnessDiscovery().discover();

  const adapters = new HarnessAdapterRegistry(
    options.adapters ??
      descriptors
        .filter((descriptor) => descriptor.installed)
        .map((descriptor) => new CliHarnessAdapter(descriptor)),
  );

  const store = new RuntimeStore({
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
  });
}
