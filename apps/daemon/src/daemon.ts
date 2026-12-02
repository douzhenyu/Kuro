import path from "node:path";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { serve, type ServerType } from "@hono/node-server";
import type { Hono } from "hono";
import type {
  HarnessAdapter,
  HarnessDescriptor,
  InterruptedRecoverySummary,
} from "@kuro/core";
import { ContinuityRunner } from "./continuityRunner.ts";
import { CommanderSessionAuth } from "./commander/auth.ts";
import { MissionDeliveryService } from "./commander/delivery.ts";
import { CommanderMcpEndpoint } from "./commander/mcp.ts";
import { MissionPlanService } from "./commander/plan.ts";
import { WorkerDispatchService } from "./commander/dispatch.ts";
import { WorkerInterventionService } from "./commander/intervention.ts";
import { PermissionGateService } from "./commander/permissions.ts";
import {
  WorktreeManager,
  defaultWorktreesRoot,
} from "./commander/worktree.ts";
import { EvolutionEventBus, MissionEventBus } from "./eventBus.ts";
import { EvolutionService } from "./evolution.ts";
import { DreamService } from "./dream.ts";
import { HistoryScanService } from "./historyScan.ts";
import { gitEnclosingRepository } from "./git.ts";
import { CliHarnessAdapter } from "./harness/cliAdapter.ts";
import { LocalHarnessDiscovery } from "./harness/discovery.ts";
import { HarnessAdapterRegistry } from "./harness/registry.ts";
import { LeaderInterjectionChannels } from "./harness/liveChannel.ts";
import { HARNESS_SPECS, descriptorFor } from "./harness/specs.ts";
import { HomeRepo, assertExternalSkillRootsSafe } from "./homeRepo.ts";
import { createHttpApp } from "./http.ts";
import { MissionContextService } from "./missionContext.ts";
import { DaemonShuttingDownError, MissionRunner } from "./missionRunner.ts";
import {
  assertValidContextCapTokens,
  assertValidPort,
  canonicalPath,
  defaultControlTokenPath,
  deniedHarnessReadPaths,
  isPathInside,
  resolveDaemonPaths,
  resolveHarnessDiscoveryMode,
  type DaemonPaths,
  type HarnessDiscoveryMode,
  RuntimeStoreIsolationError,
} from "./paths.ts";
import { DEFAULT_WORKER_TIMEOUT_MS } from "./attemptSettlement.ts";
import { DaemonAlreadyRunningError, RuntimeStore } from "./store.ts";
import {
  defaultExternalLauncher,
  type ExternalLauncher,
} from "./externalLauncher.ts";
import { WorkbenchService } from "./workbench.ts";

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
  /**
   * `none` reports every Harness as not installed WITHOUT executing a host
   * binary. Defaults to `KURO_HARNESS_DISCOVERY` (`local` unless it says
   * `none`, or `KURO_SKIP_HARNESS_DISCOVERY=1` is set).
   */
  harnessDiscovery?: HarnessDiscoveryMode;
  /** Runtime Context Budget cap in tokens passed to the Context Compiler. */
  contextCapTokens?: number;
  /** Read-only external Skill roots (default `KURO_EXTERNAL_SKILLS_DIRS`). */
  externalSkillsDirs?: readonly string[];
  /** Browser origins trusted to call the Daemon (default `KURO_ALLOWED_ORIGINS`). */
  allowedOrigins?: readonly string[];
  /** Daemon-owned root for writable Worker Run worktrees. */
  worktreesRoot?: string;
  /** Wall-clock bound for a Worker Run that omits its own `timeoutMs`. */
  defaultWorkerTimeoutMs?: number;
  /** Wall-clock bound for a Project's worktree setup hook. */
  worktreeSetupTimeoutMs?: number;
  /** Wall-clock bound on plan_submit waiting for a human decision. */
  planApprovalTimeoutMs?: number;
  /**
   * Set false to disable the post-Mission reflection pass entirely. It is on by
   * default: a completed Mission with an observed outcome signal is reflected
   * on, and only a real lesson produces a Home Repo commit (ADR-0005).
   */
  evolutionReflection?: boolean;
  /** Wall-clock bound on one reflection turn (default 120s). */
  reflectionTimeoutMs?: number;
  /**
   * Idle `Dream` consolidation (Issue #10). On by default: it runs asynchronously
   * on a slow cadence and only when no Mission is in flight.
   */
  idleDream?: boolean;
  /** Slow cadence between idle Dream passes (default 30 minutes). */
  dreamIntervalMs?: number;
  /** Max atomic commits one Dream pass may create (default 8). */
  dreamMaxActions?: number;
  /**
   * Opt-in local history-scan onboarding. The roots are configurable for
   * deterministic tests; NOTHING is read until the user explicitly scans.
   */
  historyScan?: boolean;
  historyClaudeRoot?: string;
  historyCodexRoot?: string;
  /** Daemon-enforced cap on automatic Reviewer rework attempts. */
  maxReworkAttempts?: number;
  /**
   * Bearer token required by the human control endpoints (permission decisions
   * and Worker Run messages). Generated per Daemon when omitted; it is NEVER
   * handed to a child Harness process.
   */
  controlToken?: string;
  /** Where the control token is published (default beside the runtime store). */
  controlTokenPath?: string;
  /**
   * The seam through which the Acceptance Boundary opens an Integration
   * worktree in an editor or terminal. Tests inject a recording launcher so a
   * test run never pops a real GUI application.
   */
  externalLauncher?: ExternalLauncher;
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
  readonly context: MissionContextService;
  readonly runner: MissionRunner;
  readonly continuity: ContinuityRunner;
  readonly dispatch: WorkerDispatchService;
  readonly worktrees: WorktreeManager;
  readonly plans: MissionPlanService;
  readonly delivery: MissionDeliveryService;
  readonly commander: CommanderMcpEndpoint;
  readonly commanderAuth: CommanderSessionAuth;
  readonly permissions: PermissionGateService;
  readonly interventions: WorkerInterventionService;
  readonly workbench: WorkbenchService;
  readonly leaderChannels: LeaderInterjectionChannels;
  readonly bus: MissionEventBus;
  readonly evolutionBus: EvolutionEventBus;
  readonly evolution: EvolutionService;
  readonly dream: DreamService;
  readonly onboarding: HistoryScanService;
  readonly app: Hono;
  readonly descriptors: readonly HarnessDescriptor[];
  readonly adapters: HarnessAdapterRegistry;
  readonly paths: DaemonPaths;
  readonly recovery: InterruptedRecoverySummary;
  /**
   * Bearer token for the human control endpoints. It authenticates a human (or
   * the Desktop app), never a Harness: no child process receives it.
   */
  readonly controlToken: string;

  private server: ServerType | null = null;
  private address: DaemonAddress | null = null;
  private starting: Promise<DaemonAddress> | null = null;
  private stopping: Promise<void> | null = null;
  private stopped = false;

  constructor(params: {
    paths: DaemonPaths;
    homeRepo: HomeRepo;
    store: RuntimeStore;
    bus: MissionEventBus;
    context: MissionContextService;
    runner: MissionRunner;
    continuity: ContinuityRunner;
    dispatch: WorkerDispatchService;
    worktrees: WorktreeManager;
    plans: MissionPlanService;
    delivery: MissionDeliveryService;
    commander: CommanderMcpEndpoint;
    commanderAuth: CommanderSessionAuth;
    permissions: PermissionGateService;
    interventions: WorkerInterventionService;
    workbench: WorkbenchService;
    leaderChannels: LeaderInterjectionChannels;
    evolutionBus: EvolutionEventBus;
    evolution: EvolutionService;
    dream: DreamService;
    onboarding: HistoryScanService;
    adapters: HarnessAdapterRegistry;
    descriptors: readonly HarnessDescriptor[];
    recovery: InterruptedRecoverySummary;
    controlToken: string;
  }) {
    this.paths = params.paths;
    this.homeRepo = params.homeRepo;
    this.store = params.store;
    this.bus = params.bus;
    this.context = params.context;
    this.runner = params.runner;
    this.continuity = params.continuity;
    this.dispatch = params.dispatch;
    this.worktrees = params.worktrees;
    this.plans = params.plans;
    this.delivery = params.delivery;
    this.commander = params.commander;
    this.commanderAuth = params.commanderAuth;
    this.permissions = params.permissions;
    this.interventions = params.interventions;
    this.workbench = params.workbench;
    this.leaderChannels = params.leaderChannels;
    this.evolutionBus = params.evolutionBus;
    this.evolution = params.evolution;
    this.dream = params.dream;
    this.onboarding = params.onboarding;
    this.adapters = params.adapters;
    this.descriptors = params.descriptors;
    this.recovery = params.recovery;
    this.controlToken = params.controlToken;
    this.app = createHttpApp({
      homeRepo: this.homeRepo,
      store: this.store,
      runner: this.runner,
      continuity: this.continuity,
      plans: this.plans,
      delivery: this.delivery,
      commander: this.commander,
      permissions: this.permissions,
      interventions: this.interventions,
      workbench: this.workbench,
      descriptors: this.descriptors,
      evolution: this.evolution,
      evolutionBus: this.evolutionBus,
      dream: this.dream,
      onboarding: this.onboarding,
      bus: this.bus,
      stateDbPath: this.paths.stateDbPath,
      allowedOrigins: this.paths.allowedOrigins,
      controlToken: this.controlToken,
    });
  }

  /**
   * Binds the HTTP server once. Concurrent calls share one bind, and ownership of
   * the listener is published before the bind completes so `stop()` can always
   * close it — a live server must never outlive the runtime store it serves.
   */
  async start(): Promise<DaemonAddress> {
    if (this.stopped) throw new DaemonShuttingDownError();
    if (this.starting) return this.starting;
    if (this.address) return this.address;
    const starting = this.bind();
    this.starting = starting;
    try {
      return await starting;
    } finally {
      if (this.starting === starting) this.starting = null;
    }
  }

  /**
   * Boots the HTTP listener and hands back its address. `serve()` itself is
   * entered inside the `try` so a synchronous throw from it releases the
   * runtime store through the same teardown path as a failed bind. A `stop()`
   * that runs while the bind is still in flight closes the server out from
   * under it, so the wait also settles on `'close'` and reports shutdown
   * instead of resolving a URL that was already decommissioned.
   */
  private async bind(): Promise<DaemonAddress> {
    try {
      const server = serve({
        fetch: this.app.fetch,
        hostname: this.paths.host,
        port: this.paths.port,
      });
      // Published before `'listening'`: a concurrent `stop()` owns a handle it
      // can close even while the OS bind is still pending.
      this.server = server;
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
      // `stop()` may have raced the bind: the listener and its store are gone, so
      // the caller must never receive a usable-looking address.
      if (this.stopped) throw new DaemonShuttingDownError();
      const bound = server.address();
      if (!bound || typeof bound === "string") {
        throw new Error("Daemon HTTP server did not expose a TCP address");
      }
      this.address = {
        host: this.paths.host,
        port: bound.port,
        url: formatDaemonUrl(this.paths.host, bound.port),
      };
      // Publish the human control token only once the Daemon actually listens. A
      // failure to publish is fatal: no trusted local client could authenticate.
      await this.publishControlToken();
      return this.address;
    } catch (error) {
      // A bind failure after ownership acquisition must release the runtime
      // store so the next Daemon boot can recover the interrupted state. A
      // teardown failure must never mask the error that caused it.
      await this.stop().catch(() => {
        // Best effort: the bind error is the one worth reporting.
      });
      throw error;
    }
  }

  /**
   * Writes the control token to `paths.controlTokenPath` with mode `0600`, so a
   * trusted local client (the Desktop app) can read it. The bytes are `chmod`ed
   * after creation because `writeFile`'s mode is still masked by the umask.
   */
  private async publishControlToken(): Promise<void> {
    await mkdir(path.dirname(this.paths.controlTokenPath), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(this.paths.controlTokenPath, this.controlToken, {
      mode: 0o600,
    });
    await chmod(this.paths.controlTokenPath, 0o600);
  }

  /**
   * True while any Leader turn of this Mission is still executing — a Mission
   * turn (`MissionRunner`) or a follow-up Leader Session (`ContinuityRunner`).
   *
   * A Commander tool call can reach a terminal Mission state in the middle of the
   * turn, so a client that stops at the first state change can read the Mission
   * before its final assistant turn and final Token usage are persisted. This is
   * the settlement boundary such a client must wait for.
   */
  isLeaderTurnActive(missionId: string): boolean {
    return (
      this.runner.isTurnInFlight(missionId) ||
      this.continuity.isTurnInFlight(missionId)
    );
  }

  /** The listening base URL, or `null` before the socket is bound. */
  url(): string | null {
    return this.address?.url ?? null;
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    this.stopping = this.teardown();
    return this.stopping;
  }

  /**
   * Tears the Daemon down (ADR-0009, ADR-0014).
   *
   * Every subsystem is aborted FIRST, in one synchronous pass, and only then are
   * they drained — all in parallel. Doing this sequentially would multiply the
   * worst case: a Worker Run needs its own 3s SIGTERM→SIGKILL escalation plus up
   * to 5s of process-group reaping, and a follow-up Leader turn needs the same,
   * so six sequential drains could outlast the desktop shell's 10s grace and get
   * the Daemon SIGKILLed mid-reap (orphaning detached Harness groups). Aborting
   * everywhere first puts every escalation and every reap inside ONE window.
   */
  private async teardown(): Promise<void> {
    // Admission closes before draining: every Mission that starts from here on
    // is rejected, so draining can never race a newly registered Worker Run.
    this.runner.beginShutdown();
    this.continuity.beginShutdown();
    this.interventions.beginShutdown();

    // A server still binding is closed too: `close()` releases the pending bind
    // and settles the `start()` that was waiting on it.
    const server = this.server;
    this.server = null;

    // ONE abort pass, before any await: a plan-blocked Leader, a pending
    // permission gate, a Worker Run, a follow-up Leader turn, a reflection turn,
    // and an idle Dream pass are all told to stop at the same instant.
    this.plans.abortAll();
    this.permissions.abortAll();
    this.runner.abortAll();
    this.dispatch.abortAll();
    this.continuity.abortAll();
    // A Leader pipe blocked on a message must be released or its turn never ends.
    this.leaderChannels.closeAll();
    // A reflection/Dream turn still running would write to a closed runtime
    // store, so it is stopped BEFORE SQLite is released.
    this.evolution.shutdown();
    this.dream.shutdown();

    // ONE drain window: every escalation and every process-group reap overlaps.
    await Promise.allSettled([
      server === null ? Promise.resolve() : closeServer(server),
      this.runner.settledAll(),
      this.dispatch.settledAll(),
      this.continuity.settledAll(),
      this.evolution.settledAll(),
      this.dream.settledAll(),
    ]);

    this.bus.clear();
    this.evolutionBus.clear();
    // The published control token is live authority for the running Daemon only:
    // it must never outlive the process that minted it.
    await rm(this.paths.controlTokenPath, { force: true }).catch(() => {
      // Already gone (or never written): nothing to revoke.
    });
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
  const contextCapTokens =
    options.contextCapTokens ?? envPaths.contextCapTokens;
  if (contextCapTokens !== undefined) {
    assertValidContextCapTokens(contextCapTokens);
  }
  const paths: DaemonPaths = {
    homeRepoPath: path.resolve(options.homeRepoPath ?? envPaths.homeRepoPath),
    stateDbPath: path.resolve(options.stateDbPath ?? envPaths.stateDbPath),
    host: options.host ?? envPaths.host,
    port: options.port ?? envPaths.port,
    externalSkillsDirs:
      options.externalSkillsDirs !== undefined
        ? options.externalSkillsDirs.map((directory) => path.resolve(directory))
        : envPaths.externalSkillsDirs,
    allowedOrigins:
      options.allowedOrigins !== undefined
        ? options.allowedOrigins.map((origin) => origin.trim()).filter((origin) => origin.length > 0)
        : envPaths.allowedOrigins,
    // The default token file follows the EFFECTIVE store path. A caller that
    // names an explicit `stateDbPath` gets a token file beside THAT store, even
    // when the developer's shell exports `KURO_CONTROL_TOKEN_FILE`: otherwise an
    // in-process test (or the benchmark) would write to — and then DELETE — a
    // live Daemon's real token file. `KURO_CONTROL_TOKEN_FILE` only applies when
    // no state path was passed and no token path was named explicitly.
    controlTokenPath: path.resolve(
      options.controlTokenPath ??
        (options.stateDbPath === undefined &&
        process.env.KURO_CONTROL_TOKEN_FILE?.trim()
          ? envPaths.controlTokenPath
          : defaultControlTokenPath(
              path.resolve(options.stateDbPath ?? envPaths.stateDbPath),
            )),
    ),
    ...(contextCapTokens !== undefined ? { contextCapTokens } : {}),
    ...(envPaths.controlToken !== undefined
      ? { controlToken: envPaths.controlToken }
      : {}),
  };

  // The port is validated before anything touches the disk so an invalid port
  // never acquires SQLite ownership of the runtime store.
  assertValidPort(paths.port);

  // The Home Repo check runs first: it needs no disk reads and no writes.
  assertRuntimeStoreOutside(
    paths.stateDbPath,
    paths.homeRepoPath,
    "the Home Repo",
  );
  // The published control token is live authority, so it may never land inside a
  // Git-backed knowledge root either.
  assertRuntimeStoreOutside(
    paths.controlTokenPath,
    paths.homeRepoPath,
    "the Home Repo",
  );

  // The runtime store may never live inside ANY Git repository — the Home Repo,
  // a registered Project, or a business repository Kuro has not been told about
  // yet. SQLite would otherwise create its directory and database file inside
  // Git-tracked knowledge before Project registration could reject the binding.
  await assertRuntimeStoreOutsideRepositories(paths.stateDbPath);
  await assertRuntimeStoreOutsideRepositories(paths.controlTokenPath);

  // The managed worktree root is resolved before SQLite is opened too: it is
  // one of the writable paths an external Skill root must be disjoint from.
  const worktreesRoot =
    options.worktreesRoot ?? defaultWorktreesRoot(paths.stateDbPath);

  // A read-only Skill root that overlaps a writable Daemon path is refused
  // BEFORE the runtime store is opened: a boot that can never be valid must not
  // create or lock a SQLite database (or a worktree root) first.
  assertExternalSkillRootsSafe({
    externalSkillsDirs: paths.externalSkillsDirs,
    homeRepoPath: paths.homeRepoPath,
    stateDbPath: paths.stateDbPath,
    worktreesRoot,
  });

  // Discovery runs before Home Repo seeding so starter Agents can bind to a
  // Harness that is actually usable on this machine. The mode is resolved before
  // anything can spawn a host binary, so `none` really means zero host CLI runs.
  const harnessDiscovery =
    options.harnessDiscovery ?? resolveHarnessDiscoveryMode(process.env);
  const descriptors = await resolveDescriptors(options, harnessDiscovery);
  const injectedAdapters = options.adapters;
  // The published control token is human authority: a Harness process must never
  // be able to READ it (nor the runtime state directory around it), so every real
  // CLI adapter carries those paths as deny rules.
  const deniedReadPaths = deniedHarnessReadPaths({
    stateDbPath: paths.stateDbPath,
    controlTokenPath: paths.controlTokenPath,
    worktreesRoot,
  });
  const adapters = new HarnessAdapterRegistry(
    injectedAdapters ??
      descriptors
        .filter((descriptor) => descriptor.installed)
        .map(
          (descriptor) =>
            new CliHarnessAdapter(descriptor, { deniedReadPaths }),
        ),
  );
  const availableHarnesses = injectedAdapters
    ? [...new Set(injectedAdapters.map((adapter) => adapter.descriptor.id))]
    : descriptors
        .filter((descriptor) => descriptor.installed)
        .map((descriptor) => descriptor.id);

  // The managed worktree root was resolved before the Home Repo was opened so an
  // external Skill root enclosing it is refused before `init()` writes a file.
  const homeRepo = new HomeRepo({
    path: paths.homeRepoPath,
    stateDbPath: paths.stateDbPath,
    externalSkillsDirs: paths.externalSkillsDirs,
    worktreesRoot,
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

    // `daemon` is assigned before `createDaemon` resolves, so the URL provider is
    // only read once a Mission can actually start.
    let daemon: KuroDaemon | null = null;
    const bus = new MissionEventBus();
    const evolutionBus = new EvolutionEventBus();
    const leaderChannels = new LeaderInterjectionChannels();
    const permissions = new PermissionGateService({
      store,
      bus,
      idFactory: options.idFactory,
      promptBaseUrl: () => daemon?.url() ?? null,
    });
    const context = new MissionContextService({
      store,
      homeRepo,
      idFactory: options.idFactory,
      capTokens: paths.contextCapTokens,
    });
    const commanderAuth = new CommanderSessionAuth();
    // A fresh cryptographically random control token per Daemon, minted before
    // anything can listen (or an operator-provided one from the environment). It
    // never enters a Harness environment.
    const controlToken =
      options.controlToken ??
      paths.controlToken ??
      randomBytes(32).toString("hex");

    const projects = await homeRepo.listProjects();
    const worktrees = new WorktreeManager({
      root: worktreesRoot,
      owner: paths.stateDbPath,
      ...(options.worktreeSetupTimeoutMs !== undefined
        ? { setupTimeoutMs: options.worktreeSetupTimeoutMs }
        : {}),
    });
    // A misconfigured root could be committed into a Project or swept over one,
    // so ownership is proven before a single directory is created or removed.
    worktrees.assertSafeRoot([
      paths.homeRepoPath,
      ...projects.map((project) => project.path),
    ]);
    await worktrees.ensureManagedRoot();
    // A previous Daemon killed mid-run leaves Mission worktrees behind. The
    // authoritative list of attempts to reclaim comes from SQLite (read before
    // any Git mutation), so recovery never invents or destroys other work.
    const projectPaths = new Map(
      projects.map((project) => [project.id, project.path]),
    );
    const abandoned = [];
    // A checkout whose checkpoint could not be committed holds uncommitted work
    // for a human: it is preserved across restarts, never reclaimed.
    const checkpointPreserveMissionIds = new Set<string>();
    for (const workerRun of store.listAllWorkerRuns()) {
      if (workerRun.worktreePath === null || workerRun.branch === null) continue;
      if (store.getChangeSetByWorkerRun(workerRun.id) !== null) continue;
      if (workerRun.preservedWorktree) {
        checkpointPreserveMissionIds.add(workerRun.missionId);
        continue;
      }
      const mission = store.getMission(workerRun.missionId);
      const repoPath = mission ? projectPaths.get(mission.projectId) : undefined;
      if (!repoPath) continue;
      abandoned.push({
        repoPath,
        worktreePath: workerRun.worktreePath,
        branch: workerRun.branch,
      });
    }
    // An integrated delivery waiting for human acceptance is live state: its
    // integration checkout must survive the boot sweep, not be reclaimed as an
    // abandoned Worker Run checkout.
    const acceptancePreserveMissionIds = store
      .listMissions()
      .filter((mission) => mission.state === "awaiting_acceptance")
      .filter((mission) => store.getMissionIntegration(mission.id)?.state === "merged")
      .map((mission) => mission.id);
    await worktrees.sweep({
      projectPaths: [...projectPaths.values()],
      abandoned,
      preserveMissionIds: [
        ...acceptancePreserveMissionIds,
        ...checkpointPreserveMissionIds,
      ],
    });

    // One shared wall-clock bound for EVERY writable attempt, delegated or Solo.
    const defaultWorkerTimeoutMs =
      options.defaultWorkerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
    const dispatch = new WorkerDispatchService({
      store,
      homeRepo,
      adapters,
      bus,
      context,
      worktrees,
      auth: commanderAuth,
      permissions,
      idFactory: options.idFactory,
      defaultTimeoutMs: defaultWorkerTimeoutMs,
    });
    const continuity = new ContinuityRunner({
      store,
      homeRepo,
      adapters,
      bus,
      context,
      dispatch,
      worktrees,
      commanderAuth,
      leaderChannels,
      // Only a listening Daemon exposes the Commander endpoint to a follow-up.
      commanderBaseUrl: () => daemon?.url() ?? null,
      idFactory: options.idFactory,
    });
    const runner = new MissionRunner({
      store,
      homeRepo,
      adapters,
      bus,
      context,
      dispatch,
      worktrees,
      permissions,
      defaultWorkerTimeoutMs,
      commanderAuth,
      leaderChannels,
      commanderBaseUrl: () => daemon?.url() ?? null,
      idFactory: options.idFactory,
      now: options.now,
    });
    const interventions = new WorkerInterventionService({
      store,
      bus,
      dispatch,
      adapters,
      leaderChannels,
      idFactory: options.idFactory,
    });
    const workbench = new WorkbenchService({
      store,
      worktreesRoot,
      launcher: options.externalLauncher ?? defaultExternalLauncher,
    });
    const plans = new MissionPlanService({
      store,
      homeRepo,
      bus,
      idFactory: options.idFactory,
      ...(options.planApprovalTimeoutMs !== undefined
        ? { approvalTimeoutMs: options.planApprovalTimeoutMs }
        : {}),
    });
    const delivery = new MissionDeliveryService({
      store,
      homeRepo,
      bus,
      worktrees,
      dispatch,
      continuity,
      idFactory: options.idFactory,
      ...(options.now ? { now: options.now } : {}),
      ...(options.maxReworkAttempts !== undefined
        ? { maxReworkAttempts: options.maxReworkAttempts }
        : {}),
    });
    const commander = new CommanderMcpEndpoint({
      store,
      dispatch,
      plans,
      delivery,
      interventions,
      auth: commanderAuth,
    });
    // The delivery boundary is constructed after the runner (it depends on the
    // Continuity runner), so the runner reads it back through this binding.
    runner.attachDelivery(delivery);

    // Post-Mission reflection (ADR-0005) listens to the Mission bus, so every
    // completion path — a Leader turn, the delivery boundary, or an acceptance
    // merge — triggers exactly one pass.
    const evolution = new EvolutionService({
      store,
      homeRepo,
      adapters,
      missionBus: bus,
      bus: evolutionBus,
      idFactory: options.idFactory,
      ...(options.now ? { now: options.now } : {}),
      ...(options.evolutionReflection !== undefined
        ? { enabled: options.evolutionReflection }
        : {}),
      ...(options.reflectionTimeoutMs !== undefined
        ? { reflectionTimeoutMs: options.reflectionTimeoutMs }
        : {}),
    });
    evolution.start();

    // Slow-cadence idle consolidation (Issue #10). Its timer is unref'd and its
    // first pass is deferred by one interval, so a boot never scans or writes.
    const dream = new DreamService({
      store,
      homeRepo,
      bus: evolutionBus,
      idFactory: options.idFactory,
      ...(options.now ? { now: options.now } : {}),
      ...(options.idleDream !== undefined ? { enabled: options.idleDream } : {}),
      ...(options.dreamIntervalMs !== undefined
        ? { intervalMs: options.dreamIntervalMs }
        : {}),
      ...(options.dreamMaxActions !== undefined
        ? { maxActions: options.dreamMaxActions }
        : {}),
    });
    dream.start();
    // The opt-in local history scanner. It holds only root paths here; no
    // transcript is read (or even listed) until an explicit API call.
    const onboarding = new HistoryScanService({
      store,
      homeRepo,
      bus: evolutionBus,
      ...(options.historyClaudeRoot !== undefined
        ? { claudeRoot: options.historyClaudeRoot }
        : {}),
      ...(options.historyCodexRoot !== undefined
        ? { codexRoot: options.historyCodexRoot }
        : {}),
      ...(options.historyScan !== undefined ? { enabled: options.historyScan } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.idFactory ? { idFactory: options.idFactory } : {}),
    });

    daemon = new KuroDaemon({
      paths,
      homeRepo,
      store,
      bus,
      context,
      runner,
      continuity,
      dispatch,
      worktrees,
      plans,
      delivery,
      commander,
      commanderAuth,
      permissions,
      interventions,
      workbench,
      leaderChannels,
      evolutionBus,
      evolution,
      dream,
      onboarding,
      adapters,
      descriptors,
      recovery,
      controlToken,
    });
    return daemon;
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
 * The published base URL for a bound listener. A literal IPv6 host must be
 * bracketed in a URL (`http://[::1]:4317`); without the brackets the authority is
 * unparseable, and the desktop shell (which accepts only a bracketed loopback
 * IPv6 form) would reject an otherwise valid handshake.
 */
export function formatDaemonUrl(host: string, port: number): string {
  const normalized = host.trim();
  const isBracketed = normalized.startsWith("[") && normalized.endsWith("]");
  // A bare IPv6 literal contains `:`; brackets are required for it to be a URL.
  const authority =
    !isBracketed && normalized.includes(":")
      ? `[${normalized}]`
      : normalized;
  return `http://${authority}:${port}`;
}

/**
 * Closes a bound — or still-binding — HTTP server and waits for the socket to be
 * released. A server closed before its bind completed reports
 * `ERR_SERVER_NOT_RUNNING`, which is not a teardown failure: nothing listens.
 */
async function closeServer(server: ServerType): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    (
      server as unknown as { closeAllConnections?: () => void }
    ).closeAllConnections?.();
  });
}

/**
 * Injected adapters imply a deterministic descriptor set: no host CLI binary is
 * spawned during tests. Real discovery only runs when neither an adapter set
 * nor an explicit discovery override is supplied.
 */
async function resolveDescriptors(
  options: CreateDaemonOptions,
  mode: HarnessDiscoveryMode,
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
  // `none` never probes the host: every Harness is reported as not installed,
  // so a deterministic run cannot execute a real CLI.
  if (mode === "none") {
    return HARNESS_SPECS.map((spec) =>
      descriptorFor(spec, {
        installed: false,
        version: null,
        binaryPath: null,
      }),
    );
  }
  return new LocalHarnessDiscovery().discover();
}
