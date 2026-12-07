import path from "node:path";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { serve, type ServerType } from "@hono/node-server";
import type { Hono } from "hono";
import type { HarnessAdapter, HarnessDescriptor } from "@kuro/core";
import { CliHarnessAdapter } from "./harness/cliAdapter.ts";
import { LocalHarnessDiscovery } from "./harness/discovery.ts";
import { HarnessAdapterRegistry } from "./harness/registry.ts";
import { HARNESS_SPECS, descriptorFor } from "./harness/specs/index.ts";
import { ControlSessionAuth } from "./kernel/auth.ts";
import { DaemonAlreadyRunningError, RuntimeStore } from "./kernel/db.ts";
import { EventLog } from "./kernel/eventLog.ts";
import { gitEnclosingRepository } from "./kernel/git/index.ts";
import {
  RuntimeStoreIsolationError,
  assertLoopbackBindHost,
  assertValidPort,
  canonicalPath,
  defaultControlTokenPath,
  deniedHarnessReadPaths,
  resolveDaemonPaths,
  resolveHarnessDiscoveryMode,
  resolvePublishControlToken,
  type DaemonPaths,
  type HarnessDiscoveryMode,
} from "./kernel/paths.ts";
import { CheckpointService } from "./workspace/checkpointService.ts";
import { ProjectStore } from "./workspace/projectStore.ts";
import { TerminalService } from "./workspace/terminalService.ts";
import {
  WorktreeManager,
  defaultWorktreesRoot,
} from "./workspace/worktreeManager.ts";
import { Delegator } from "./runtime/delegator.ts";
import { PermissionGateService } from "./runtime/permissionGate.ts";
import { ThreadStore } from "./runtime/threadStore.ts";
import { TurnRunner } from "./runtime/turnRunner.ts";
import { createHttpApp } from "./transport/http/app.ts";
import { ControlMcpServer, type ControlSurface } from "./transport/mcp/server.ts";
import { RealtimeWsGateway } from "./transport/ws/server.ts";

export { DaemonAlreadyRunningError, RuntimeStoreIsolationError };

/** How the Daemon learns which Harnesses are installed. */
export interface HarnessDiscovery {
  discover(): Promise<HarnessDescriptor[]>;
}

export interface CreateDaemonOptions {
  stateDbPath?: string;
  host?: string;
  port?: number;
  /** Injected adapters (tests); discovery is skipped when present. */
  adapters?: readonly HarnessAdapter[];
  discovery?: HarnessDiscovery;
  harnessDiscovery?: HarnessDiscoveryMode;
  allowedOrigins?: readonly string[];
  worktreesRoot?: string;
  controlToken?: string;
  controlTokenPath?: string;
  /**
   * `false` (or `KURO_EPHEMERAL_TOKEN=1`) keeps the human control token in
   * memory only: the supervising shell owns it and no `control.token` file is
   * written. Headless runs keep the default `0600` publication.
   */
  publishControlToken?: boolean;
  /** Test-only override for the WebSocket replay backlog cap. */
  replayBacklogLimit?: number;
  now?: () => string;
  idFactory?: () => string;
}

export interface DaemonAddress {
  host: string;
  port: number;
  url: string;
}

/** What the startup sweep cleared, for the banner and the shell. */
export interface InterruptedRecoverySummary {
  threads: number;
  turns: number;
  subtasks: number;
  permissions: number;
}

/**
 * The Composition Root (`control-plane.md` §4).
 *
 * This is the ONLY file that knows all five modules exist: it instantiates every
 * service in dependency order, hands the transport layer a narrow dependency
 * object, and mounts the REST app and the WebSocket upgrade on one port. Nothing
 * below it ever imports it back.
 */
export class KuroDaemon {
  readonly paths!: DaemonPaths;
  readonly store!: RuntimeStore;
  readonly eventLog!: EventLog;
  readonly auth!: ControlSessionAuth;
  readonly projects!: ProjectStore;
  readonly worktrees!: WorktreeManager;
  readonly checkpoints!: CheckpointService;
  readonly terminals!: TerminalService;
  readonly threads!: ThreadStore;
  readonly permissions!: PermissionGateService;
  readonly delegator!: Delegator;
  readonly turnRunner!: TurnRunner;
  readonly mcp!: ControlMcpServer;
  readonly surface!: ControlSurface;
  readonly app!: Hono;
  readonly wsGateway!: RealtimeWsGateway;
  readonly adapters!: HarnessAdapterRegistry;
  readonly descriptors!: readonly HarnessDescriptor[];
  readonly recovery!: InterruptedRecoverySummary;
  readonly controlToken!: string;
  /** `false` when a supervising shell already owns the token (no file is written). */
  readonly publishesControlToken!: boolean;

  private server: ServerType | null = null;
  private address: DaemonAddress | null = null;
  private starting: Promise<DaemonAddress> | null = null;
  private stopping: Promise<void> | null = null;
  private stopped = false;

  constructor(params: {
    paths: DaemonPaths;
    store: RuntimeStore;
    eventLog: EventLog;
    auth: ControlSessionAuth;
    projects: ProjectStore;
    worktrees: WorktreeManager;
    checkpoints: CheckpointService;
    terminals: TerminalService;
    threads: ThreadStore;
    permissions: PermissionGateService;
    delegator: Delegator;
    turnRunner: TurnRunner;
    mcp: ControlMcpServer;
    surface: ControlSurface;
    app: Hono;
    wsGateway: RealtimeWsGateway;
    adapters: HarnessAdapterRegistry;
    descriptors: readonly HarnessDescriptor[];
    recovery: InterruptedRecoverySummary;
    controlToken: string;
    publishesControlToken: boolean;
  }) {
    Object.assign(this, params);
  }

  async start(): Promise<DaemonAddress> {
    if (this.stopped) throw new DaemonShuttingDownError();
    if (this.starting !== null) return this.starting;
    if (this.address !== null) return this.address;
    const starting = this.bind();
    this.starting = starting;
    try {
      return await starting;
    } finally {
      if (this.starting === starting) this.starting = null;
    }
  }

  /** The listening URL, or `null` before the socket is bound. */
  url(): string | null {
    return this.address?.url ?? null;
  }

  async stop(): Promise<void> {
    if (this.stopping !== null) return this.stopping;
    this.stopped = true;
    this.stopping = this.teardown();
    return this.stopping;
  }

  private async bind(): Promise<DaemonAddress> {
    try {
      const server = serve({
        fetch: this.app.fetch,
        hostname: this.paths.host,
        port: this.paths.port,
      });
      this.server = server;
      await waitForListening(server);
      if (this.stopped) throw new DaemonShuttingDownError();

      const bound = server.address();
      if (bound === null || typeof bound === "string") {
        throw new Error("Daemon HTTP server did not expose a TCP address");
      }
      this.address = {
        host: this.paths.host,
        port: bound.port,
        url: formatDaemonUrl(this.paths.host, bound.port),
      };
      this.wsGateway.attach(server);
      await this.publishControlToken();
      return this.address;
    } catch (error) {
      await this.stop().catch(() => undefined);
      throw error;
    }
  }

  private async publishControlToken(): Promise<void> {
    if (!this.publishesControlToken) return;
    await mkdir(path.dirname(this.paths.controlTokenPath), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(this.paths.controlTokenPath, this.controlToken, { mode: 0o600 });
    await chmod(this.paths.controlTokenPath, 0o600);
  }

  private async teardown(): Promise<void> {
    this.turnRunner.shutdown();
    this.delegator.shutdown();
    this.permissions.shutdown();
    this.terminals.closeAll();
    await this.wsGateway.close().catch(() => undefined);

    const server = this.server;
    this.server = null;
    await Promise.allSettled([
      server === null ? Promise.resolve() : closeServer(server),
      this.turnRunner.settledAll(),
      this.delegator.settledAll(),
    ]);
    if (this.publishesControlToken) {
      await rm(this.paths.controlTokenPath, { force: true }).catch(() => undefined);
    }
    this.store.close();
  }
}

export class DaemonShuttingDownError extends Error {
  constructor() {
    super("The Daemon is shutting down and accepts no new work");
    this.name = "DaemonShuttingDownError";
  }
}

export async function createDaemon(
  options: CreateDaemonOptions = {},
): Promise<KuroDaemon> {
  const envPaths = resolveDaemonPaths();
  const stateDbPath = path.resolve(options.stateDbPath ?? envPaths.stateDbPath);
  // Reject every non-loopback bind BEFORE SQLite, the token file, or a listener
  // exists: the control plane must never be reachable from another interface.
  const host = assertLoopbackBindHost(options.host ?? envPaths.host);
  const paths: DaemonPaths = {
    stateDbPath,
    host,
    port: options.port ?? envPaths.port,
    allowedOrigins:
      options.allowedOrigins !== undefined
        ? options.allowedOrigins
            .map((origin) => origin.trim())
            .filter((origin) => origin.length > 0)
        : envPaths.allowedOrigins,
    controlTokenPath: path.resolve(
      options.controlTokenPath ?? defaultControlTokenPath(stateDbPath),
    ),
    ...(envPaths.controlToken !== undefined
      ? { controlToken: envPaths.controlToken }
      : {}),
  };

  assertValidPort(paths.port);
  await assertRuntimeStoreOutsideRepositories(paths.stateDbPath);
  await assertRuntimeStoreOutsideRepositories(paths.controlTokenPath);

  const publishesControlToken =
    options.publishControlToken ?? resolvePublishControlToken(process.env);
  const worktreesRoot = options.worktreesRoot ?? defaultWorktreesRoot(stateDbPath);
  const harnessDiscovery =
    options.harnessDiscovery ?? resolveHarnessDiscoveryMode(process.env);
  const descriptors = await resolveDescriptors(options, harnessDiscovery);
  const deniedReadPaths = deniedHarnessReadPaths({
    stateDbPath,
    controlTokenPath: paths.controlTokenPath,
    worktreesRoot,
  });
  const adapters = new HarnessAdapterRegistry(
    options.adapters ??
      descriptors
        .filter((descriptor) => descriptor.installed)
        .map((descriptor) => new CliHarnessAdapter(descriptor, { deniedReadPaths })),
  );

  const nowIso = options.now ?? (() => new Date().toISOString());
  const idFactory = options.idFactory;
  const store = new RuntimeStore({
    path: stateDbPath,
    now: () => new Date(nowIso()),
  });

  try {
    const db = store.rawDb();
    const eventLog = new EventLog(db, { now: nowIso });
    const auth = new ControlSessionAuth();
    const projects = new ProjectStore(db, {
      stateDbPath,
      now: nowIso,
      ...(idFactory !== undefined ? { idFactory } : {}),
    });
    const worktrees = new WorktreeManager({ root: worktreesRoot });
    const checkpoints = new CheckpointService(db, {
      now: nowIso,
      ...(idFactory !== undefined ? { idFactory } : {}),
    });
    const terminals = new TerminalService();
    const threads = new ThreadStore(db, {
      now: nowIso,
      ...(idFactory !== undefined ? { idFactory } : {}),
    });

    let runner: TurnRunner | null = null;
    const permissions = new PermissionGateService({
      db,
      eventLog,
      now: nowIso,
      ...(idFactory !== undefined ? { idFactory } : {}),
      onRequested: (request) => runner?.recordPermissionRequested(request),
      onDecided: (request) => runner?.recordPermissionDecided(request),
    });

    let daemon: KuroDaemon | null = null;
    const apiBaseUrl = (): string | null => daemon?.url() ?? null;
    const runtime = {
      adapters,
      permissions,
      auth,
      apiBaseUrl,
      binDir: path.resolve(import.meta.dirname, "transport", "bin"),
    };

    const delegator = new Delegator({
      threads,
      projects,
      worktrees,
      eventLog,
      auth,
      runtime,
      now: nowIso,
      ...(idFactory !== undefined ? { idFactory } : {}),
      onBatchComplete: (threadId, summary) => runner?.wakeFromSubtasks(threadId, summary),
    });

    const turnRunner = new TurnRunner({
      projects,
      threads,
      worktrees,
      checkpoints,
      permissions,
      delegator,
      terminals,
      eventLog,
      auth,
      runtime,
      now: nowIso,
      ...(idFactory !== undefined ? { idFactory } : {}),
    });
    runner = turnRunner;

    const surface: ControlSurface = {
      delegate: async (session, input) => {
        // `delegate` fences the caller's Turn: the batch owns the checkout from
        // now on, so the parent Harness must stop writing instead of running on
        // while its sub-tasks merge serially into the same tree.
        const result = await delegator.handleDelegate(session, input);
        turnRunner.fenceActiveTurnStop(session.threadId, session.turnId);
        return result;
      },
      askHuman: (session, input) => turnRunner.handleAskHuman(session, input),
    };
    const mcp = new ControlMcpServer({ auth, threads, projects, surface });

    const recovered = turnRunner.recoverInterrupted();
    const permissionsExpired = permissions.recoverPending();
    const recovery: InterruptedRecoverySummary = {
      threads: recovered.threads,
      turns: recovered.turns,
      subtasks: recovered.subtasks,
      permissions: permissionsExpired,
    };

    const controlToken =
      options.controlToken ?? paths.controlToken ?? randomBytes(32).toString("hex");
    const wsGateway = new RealtimeWsGateway({
      eventLog,
      terminals,
      turnRunner,
      controlToken,
      allowedOrigins: paths.allowedOrigins,
      ...(options.replayBacklogLimit !== undefined
        ? { replayBacklogLimit: options.replayBacklogLimit }
        : {}),
    });
    const app = createHttpApp({
      stateDbPath,
      controlToken,
      allowedOrigins: paths.allowedOrigins,
      descriptors,
      eventLog,
      auth,
      projects,
      threads,
      checkpoints,
      permissions,
      turnRunner,
      mcp,
      surface,
    });

    daemon = new KuroDaemon({
      paths,
      store,
      eventLog,
      auth,
      projects,
      worktrees,
      checkpoints,
      terminals,
      threads,
      permissions,
      delegator,
      turnRunner,
      mcp,
      surface,
      app,
      wsGateway,
      adapters,
      descriptors,
      recovery,
      controlToken,
      publishesControlToken,
    });
    return daemon;
  } catch (error) {
    store.close();
    throw error;
  }
}

export function formatDaemonUrl(host: string, port: number): string {
  const normalized = host.trim();
  const authority =
    !normalized.startsWith("[") && normalized.includes(":")
      ? `[${normalized}]`
      : normalized;
  return `http://${authority}:${port}`;
}

async function assertRuntimeStoreOutsideRepositories(
  stateDbPath: string,
): Promise<void> {
  const enclosing = await gitEnclosingRepository(canonicalPath(stateDbPath));
  if (enclosing === null) return;
  throw new RuntimeStoreIsolationError(stateDbPath, enclosing.root, "a Git repository");
}

async function waitForListening(server: ServerType): Promise<void> {
  if (server.listening) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      server.off("listening", onListening);
      server.off("error", onError);
      server.off("close", onClose);
    };
    const onListening = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onClose = (): void => {
      cleanup();
      reject(new DaemonShuttingDownError());
    };
    server.once("listening", onListening);
    server.once("error", onError);
    server.once("close", onClose);
  });
}

async function closeServer(server: ServerType): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
  });
}

async function resolveDescriptors(
  options: CreateDaemonOptions,
  mode: HarnessDiscoveryMode,
): Promise<HarnessDescriptor[]> {
  const missing = (spec: (typeof HARNESS_SPECS)[number]): HarnessDescriptor =>
    descriptorFor(spec, { installed: false, version: null, binaryPath: null });
  if (options.discovery) return options.discovery.discover();
  if (options.adapters) {
    const injected = new Map(
      options.adapters.map((adapter) => [adapter.descriptor.id, adapter.descriptor]),
    );
    return HARNESS_SPECS.map((spec) => injected.get(spec.id) ?? missing(spec));
  }
  if (mode === "none") return HARNESS_SPECS.map(missing);
  return new LocalHarnessDiscovery().discover();
}
