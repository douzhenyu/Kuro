import path from "node:path";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { serve, type ServerType } from "@hono/node-server";
import type { Hono } from "hono";
import type { HarnessAdapter, HarnessDescriptor, InterruptedRecoverySummary } from "@kuro/core";
import { BriefStoreV2 } from "./brainV2/briefStore.ts";
import { ControlMcpEndpointV2, ControlSessionAuthV2 } from "./brainV2/controlApi.ts";
import { EvolutionEventBus, MissionEventBus } from "./eventBus.ts";
import { EvolutionService } from "./evolution.ts";
import { gitEnclosingRepository, gitShowFile } from "./git.ts";
import { HistoryScanService } from "./historyScan.ts";
import { CliHarnessAdapter } from "./harness/cliAdapter.ts";
import { LocalHarnessDiscovery } from "./harness/discovery.ts";
import { HarnessAdapterRegistry } from "./harness/registry.ts";
import { HARNESS_SPECS, descriptorFor } from "./harness/specs.ts";
import { assertExternalSkillRootsSafe } from "./home/skills.ts";
import { HomeStoreV2 } from "./home/store.ts";
import { createHttpApp } from "./http.ts";
import { IntakeServiceV2 } from "./orchestration/intake.ts";
import { MissionControllerV2 } from "./orchestration/missionController.ts";
import { PermissionGateServiceV2 } from "./orchestration/permissions.ts";
import { WorktreeManagerV2, defaultWorktreesRoot } from "./orchestration/worktree.ts";
import {
  assertValidContextCapTokens, assertValidPort, canonicalPath, defaultControlTokenPath,
  deniedHarnessReadPaths, isPathInside, resolveDaemonPaths, resolveHarnessDiscoveryMode,
  type DaemonPaths, type HarnessDiscoveryMode, RuntimeStoreIsolationError,
} from "./paths.ts";
import { isKuroHomeMarker } from "./starter.ts";
import { DaemonAlreadyRunningError, RuntimeStore } from "./store.ts";
import type { ExternalLauncher } from "./externalLauncher.ts";
export { DaemonAlreadyRunningError, RuntimeStoreIsolationError };
export interface HarnessDiscovery {
  discover(): Promise<HarnessDescriptor[]>;
}
export interface CreateDaemonOptions {
  homeRepoPath?: string; stateDbPath?: string; host?: string; port?: number;
  adapters?: readonly HarnessAdapter[]; discovery?: HarnessDiscovery; harnessDiscovery?: HarnessDiscoveryMode;
  contextCapTokens?: number; externalSkillsDirs?: readonly string[]; allowedOrigins?: readonly string[];
  worktreesRoot?: string; evolutionReflection?: boolean; reflectionTimeoutMs?: number; evolutionDailyLimit?: number;
  historyScan?: boolean; historyClaudeRoot?: string; historyCodexRoot?: string;
  controlToken?: string; controlTokenPath?: string; externalLauncher?: ExternalLauncher;
  now?: () => Date; idFactory?: () => string;
}
export interface DaemonAddress { host: string; port: number; url: string }

export class KuroDaemon {
  readonly homeStoreV2!: HomeStoreV2;
  readonly store!: RuntimeStore; readonly bus!: MissionEventBus; readonly evolutionBus!: EvolutionEventBus;
  readonly evolution!: EvolutionService; readonly onboarding!: HistoryScanService;
  readonly briefStoreV2!: BriefStoreV2; readonly controlAuthV2!: ControlSessionAuthV2;
  readonly controlMcpV2!: ControlMcpEndpointV2; readonly permissionsV2!: PermissionGateServiceV2;
  readonly worktreesV2!: WorktreeManagerV2; readonly missions!: MissionControllerV2;
  readonly intakes!: IntakeServiceV2; readonly app!: Hono;
  readonly descriptors!: readonly HarnessDescriptor[]; readonly adapters!: HarnessAdapterRegistry;
  readonly paths!: DaemonPaths; readonly recovery!: InterruptedRecoverySummary; readonly controlToken!: string;
  private server: ServerType | null = null;
  private address: DaemonAddress | null = null;
  private starting: Promise<DaemonAddress> | null = null;
  private stopping: Promise<void> | null = null;
  private stopped = false;

  constructor(params: {
    paths: DaemonPaths; homeStoreV2: HomeStoreV2; store: RuntimeStore; bus: MissionEventBus;
    evolutionBus: EvolutionEventBus; evolution: EvolutionService; onboarding: HistoryScanService;
    briefStoreV2: BriefStoreV2; controlAuthV2: ControlSessionAuthV2; controlMcpV2: ControlMcpEndpointV2;
    permissionsV2: PermissionGateServiceV2; worktreesV2: WorktreeManagerV2; missions: MissionControllerV2;
    intakes: IntakeServiceV2; adapters: HarnessAdapterRegistry; descriptors: readonly HarnessDescriptor[];
    recovery: InterruptedRecoverySummary; controlToken: string; app: Hono;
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

  private async bind(): Promise<DaemonAddress> {
    try {
      const server = serve({ fetch: this.app.fetch, hostname: this.paths.host, port: this.paths.port });
      this.server = server;
      await new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          server.off("listening", onListening);
          server.off("error", onError);
          server.off("close", onClose);
        };
        const onListening = (): void => { cleanup(); resolve(); };
        const onError = (error: Error): void => { cleanup(); reject(error); };
        const onClose = (): void => { cleanup(); reject(new DaemonShuttingDownError()); };
        server.once("listening", onListening);
        server.once("error", onError);
        server.once("close", onClose);
      });
      if (this.stopped) throw new DaemonShuttingDownError();
      const bound = server.address();
      if (!bound || typeof bound === "string") throw new Error("Daemon HTTP server did not expose a TCP address");
      this.address = { host: this.paths.host, port: bound.port, url: formatDaemonUrl(this.paths.host, bound.port) };
      await this.publishControlToken();
      return this.address;
    } catch (error) {
      await this.stop().catch(() => {
      });
      throw error;
    }
  }

  private async publishControlToken(): Promise<void> {
    await mkdir(path.dirname(this.paths.controlTokenPath), { recursive: true, mode: 0o700 });
    await writeFile(this.paths.controlTokenPath, this.controlToken, { mode: 0o600 });
    await chmod(this.paths.controlTokenPath, 0o600);
  }

    url(): string | null {
    return this.address?.url ?? null;
  }

  async stop(): Promise<void> {
    if (this.stopping !== null) return this.stopping;
    this.stopped = true;
    this.stopping = this.teardown();
    return this.stopping;
  }

    private async teardown(): Promise<void> {
    this.missions.shutdown();
    this.evolution.shutdown();
    this.permissionsV2.shutdown();
    const server = this.server;
    this.server = null;
    await Promise.allSettled([
      server === null ? Promise.resolve() : closeServer(server),
      this.missions.settledAll(),
      this.evolution.settledAll(),
    ]);
    this.bus.clear();
    this.evolutionBus.clear();
    await rm(this.paths.controlTokenPath, { force: true }).catch(() => {
    });
    this.store.close();
  }
}

export class DaemonShuttingDownError extends Error {
  constructor() {
    super("The Daemon is shutting down and accepts no new work");
    this.name = "DaemonShuttingDownError";
  }
}

export async function createDaemon(options: CreateDaemonOptions = {}): Promise<KuroDaemon> {
  const envPaths = resolveDaemonPaths();
  const contextCapTokens = options.contextCapTokens ?? envPaths.contextCapTokens;
  if (contextCapTokens !== undefined) assertValidContextCapTokens(contextCapTokens);
  const paths: DaemonPaths = {
    homeRepoPath: path.resolve(options.homeRepoPath ?? envPaths.homeRepoPath),
    stateDbPath: path.resolve(options.stateDbPath ?? envPaths.stateDbPath),
    host: options.host ?? envPaths.host,
    port: options.port ?? envPaths.port,
    externalSkillsDirs: options.externalSkillsDirs !== undefined
      ? options.externalSkillsDirs.map((directory) => path.resolve(directory))
      : envPaths.externalSkillsDirs,
    allowedOrigins: options.allowedOrigins !== undefined
      ? options.allowedOrigins.map((origin) => origin.trim()).filter((origin) => origin.length > 0)
      : envPaths.allowedOrigins,
    controlTokenPath: path.resolve(
      options.controlTokenPath ??
        (options.stateDbPath === undefined && process.env.KURO_CONTROL_TOKEN_FILE?.trim()
          ? envPaths.controlTokenPath
          : defaultControlTokenPath(path.resolve(options.stateDbPath ?? envPaths.stateDbPath))),
    ),
    ...(contextCapTokens !== undefined ? { contextCapTokens } : {}),
    ...(envPaths.controlToken !== undefined ? { controlToken: envPaths.controlToken } : {}),
  };

  assertValidPort(paths.port);
  assertRuntimeStoreOutside(paths.stateDbPath, paths.homeRepoPath, "the Home Repo");
  assertRuntimeStoreOutside(paths.controlTokenPath, paths.homeRepoPath, "the Home Repo");
  await assertRuntimeStoreOutsideRepositories(paths.stateDbPath);
  await assertRuntimeStoreOutsideRepositories(paths.controlTokenPath);

  const worktreesRoot = options.worktreesRoot ?? defaultWorktreesRoot(paths.stateDbPath);
  assertExternalSkillRootsSafe({
    externalSkillsDirs: paths.externalSkillsDirs,
    homeRepoPath: paths.homeRepoPath,
    stateDbPath: paths.stateDbPath,
    worktreesRoot,
  });

  const harnessDiscovery = options.harnessDiscovery ?? resolveHarnessDiscoveryMode(process.env);
  const descriptors = await resolveDescriptors(options, harnessDiscovery);
  const injectedAdapters = options.adapters;
  const deniedReadPaths = deniedHarnessReadPaths({
    stateDbPath: paths.stateDbPath,
    controlTokenPath: paths.controlTokenPath,
    worktreesRoot,
  });
  const adapters = new HarnessAdapterRegistry(
    injectedAdapters ??
      descriptors.filter((descriptor) => descriptor.installed)
        .map((descriptor) => new CliHarnessAdapter(descriptor, { deniedReadPaths })),
  );

  await assertAdoptableHomeRepo(paths.homeRepoPath);
  const store = new RuntimeStore({ path: paths.stateDbPath, now: options.now });
  try {
    const homeStoreV2 = new HomeStoreV2({
      homeRepoPath: paths.homeRepoPath,
      externalSkillsDirs: paths.externalSkillsDirs,
    });
    await homeStoreV2.ensureInitialized();
    const briefStoreV2 = new BriefStoreV2(store.rawDb());
    const controlAuthV2 = new ControlSessionAuthV2();
    const bus = new MissionEventBus();
    const evolutionBus = new EvolutionEventBus();
    let daemon: KuroDaemon | null = null;
    const controlToken = options.controlToken ?? paths.controlToken ?? randomBytes(32).toString("hex");
    const nowIso = (): string => (options.now ?? (() => new Date()))().toISOString();
    const worktreesV2 = new WorktreeManagerV2({ root: worktreesRoot });
    const permissionsV2 = new PermissionGateServiceV2({ db: store.rawDb(), bus, now: nowIso });
    const apiBaseUrl = (): string | null => daemon?.url() ?? null;
    const runtime = {
      adapters, permissions: permissionsV2, auth: controlAuthV2, bus, apiBaseUrl,
      binDir: path.resolve(import.meta.dirname, "bin"),
    };
    const missions = new MissionControllerV2({
      db: store.rawDb(), homeStore: homeStoreV2, briefStore: briefStoreV2, worktrees: worktreesV2,
      auth: controlAuthV2, bus, runtime, now: nowIso,
      ...(options.idFactory ? { idFactory: options.idFactory } : {}),
    });
    const intakes = new IntakeServiceV2({
      db: store.rawDb(), homeStore: homeStoreV2, briefStore: briefStoreV2, auth: controlAuthV2, runtime, missions,
      now: nowIso, ...(options.idFactory ? { idFactory: options.idFactory } : {}),
    });
    const controlMcpV2 = new ControlMcpEndpointV2({
      auth: controlAuthV2,
      homeStore: homeStoreV2,
      briefStore: briefStoreV2,
      orchestration: {
        proposeLaunch: (session, input) => intakes.proposeLaunch(session, input),
        delegate: (session, input) => missions.handleDelegate(session, input),
        askHuman: (session, input) => missions.handleAskHuman(session, input),
      },
    });
    const recovered = missions.recoverInterrupted();
    const recovery: InterruptedRecoverySummary = {
      missions: recovered.missions, tasks: recovered.tasks, workerRuns: 0,
    };
    const evolution = new EvolutionService({
      db: store.rawDb(), homeStore: homeStoreV2, briefStore: briefStoreV2, missions, adapters,
      missionBus: bus, bus: evolutionBus,
      ...(options.idFactory ? { idFactory: options.idFactory } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.evolutionReflection !== undefined ? { enabled: options.evolutionReflection } : {}),
      ...(options.reflectionTimeoutMs !== undefined ? { reflectionTimeoutMs: options.reflectionTimeoutMs } : {}),
      ...(options.evolutionDailyLimit !== undefined ? { dailyLimit: options.evolutionDailyLimit } : {}),
    });
    evolution.start();
    const onboarding = new HistoryScanService({
      evolutionStore: evolution.store, homeStore: homeStoreV2, bus: evolutionBus,
      ...(options.historyClaudeRoot !== undefined ? { claudeRoot: options.historyClaudeRoot } : {}),
      ...(options.historyCodexRoot !== undefined ? { codexRoot: options.historyCodexRoot } : {}),
      ...(options.historyScan !== undefined ? { enabled: options.historyScan } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.idFactory ? { idFactory: options.idFactory } : {}),
    });
    const app = createHttpApp({
      homeStore: homeStoreV2, store, evolution, evolutionBus, onboarding, descriptors, bus,
      stateDbPath: paths.stateDbPath, controlToken, allowedOrigins: paths.allowedOrigins,
      permissions: permissionsV2,
      controlV2: {
        auth: controlAuthV2, homeStore: homeStoreV2, briefStore: briefStoreV2, mcp: controlMcpV2,
        orchestration: {
          proposeLaunch: (session, input) => intakes.proposeLaunch(session, input),
          delegate: (session, input) => missions.handleDelegate(session, input),
          askHuman: (session, input) => missions.handleAskHuman(session, input),
        },
      },
      missions, intakes,
    });
    daemon = new KuroDaemon({
      paths, homeStoreV2, store, bus, evolutionBus, evolution, onboarding, briefStoreV2, controlAuthV2,
      controlMcpV2, permissionsV2, worktreesV2, missions, intakes, adapters, descriptors, recovery, controlToken, app,
    });
    return daemon;
  } catch (error) {
    store.close();
    throw error;
  }
}

async function assertRuntimeStoreOutsideRepositories(stateDbPath: string): Promise<void> {
  const enclosing = await gitEnclosingRepository(canonicalPath(stateDbPath));
  if (enclosing === null) return;
  throw new RuntimeStoreIsolationError(stateDbPath, enclosing.root, "a Git repository");
}

function assertRuntimeStoreOutside(stateDbPath: string, containerPath: string, description: string): void {
  if (canonicalPath(stateDbPath) === canonicalPath(containerPath) || isPathInside(stateDbPath, containerPath))
    throw new RuntimeStoreIsolationError(stateDbPath, containerPath, description);
}

async function assertAdoptableHomeRepo(homeRepoPath: string): Promise<void> {
  const enclosing = await gitEnclosingRepository(homeRepoPath).catch(() => null);
  if (enclosing === null) return;
  if (canonicalPath(enclosing.root) !== canonicalPath(homeRepoPath))
    throw new RuntimeStoreIsolationError(homeRepoPath, enclosing.root, "nested inside a Git repository");
  const marker = await gitShowFile(homeRepoPath, "HEAD:kuro-home.yaml").catch(() => null);
  if (marker !== null && !isKuroHomeMarker(marker))
    throw new RuntimeStoreIsolationError(homeRepoPath, "kuro-home.yaml", "not a Kuro Home Repo marker");
}

export function formatDaemonUrl(host: string, port: number): string {
  const normalized = host.trim();
  const authority = !normalized.startsWith("[") && normalized.includes(":") ? `[${normalized}]` : normalized;
  return `http://${authority}:${port}`;
}

async function closeServer(server: ServerType): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
  });
}

async function resolveDescriptors(options: CreateDaemonOptions, mode: HarnessDiscoveryMode): Promise<HarnessDescriptor[]> {
  const missing = (spec: (typeof HARNESS_SPECS)[number]) =>
    descriptorFor(spec, { installed: false, version: null, binaryPath: null });
  if (options.discovery) return options.discovery.discover();
  if (options.adapters) {
    const injected = new Map(options.adapters.map((adapter) => [adapter.descriptor.id, adapter.descriptor]));
    return HARNESS_SPECS.map((spec) => injected.get(spec.id) ?? missing(spec));
  }
  if (mode === "none") return HARNESS_SPECS.map(missing);
  return new LocalHarnessDiscovery().discover();
}
