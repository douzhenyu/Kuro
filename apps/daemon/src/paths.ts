import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface DaemonPaths {
  homeRepoPath: string;
  stateDbPath: string;
  host: string;
  /** 0 asks the OS for an ephemeral local port (used by integration tests). */
  port: number;
  /** Optional runtime Context Budget cap in tokens (defaults to compiler cap). */
  contextCapTokens?: number;
  /** Read-only external Skill roots discovered after the Home Repo (ADR-0003). */
  externalSkillsDirs: string[];
  /** Browser origins trusted to call the Daemon (Desktop app only). */
  allowedOrigins: string[];
  /**
   * Where `start()` publishes the human control token (mode `0600`). It lives
   * beside the runtime store so a trusted local client (the Desktop app) can read
   * it without the token ever entering a Harness environment.
   */
  controlTokenPath: string;
  /** A control token forced by `KURO_CONTROL_TOKEN`; minted per Daemon otherwise. */
  controlToken?: string;
}

export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 4317;

/**
 * The Desktop app's own origins: the Vite dev server on 1420 and the Tauri
 * webview. Only these may make browser-originated calls to the Daemon; an
 * unrelated loopback port is still an untrusted page.
 */
export const DEFAULT_ALLOWED_ORIGINS: readonly string[] = [
  "http://localhost:1420",
  "http://127.0.0.1:1420",
  "http://[::1]:1420",
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
];

/**
 * The runtime store must stay physically separate from every Git-backed
 * knowledge root (ADR-0009): it can never live inside the Home Repo or inside a
 * registered Project repository.
 */
export class RuntimeStoreIsolationError extends Error {
  readonly stateDbPath: string;
  readonly containerPath: string;

  constructor(
    stateDbPath: string,
    containerPath: string,
    containerDescription = "the Home Repo",
  ) {
    super(
      `Runtime store ${stateDbPath} must not live inside ${containerDescription} ${containerPath}`,
    );
    this.name = "RuntimeStoreIsolationError";
    this.stateDbPath = stateDbPath;
    this.containerPath = containerPath;
  }
}

/**
 * How the Daemon learns which Harnesses are installed (ADR-0008, ADR-0014).
 *
 * `local` (the production default) probes the host PATH. `none` reports every
 * Harness as not installed without executing ANY host binary, which is what the
 * deterministic test suite needs: `pnpm test` must never run a real CLI, even
 * when it spawns the real Daemon entry point.
 */
export type HarnessDiscoveryMode = "local" | "none";

export const DEFAULT_HARNESS_DISCOVERY_MODE: HarnessDiscoveryMode = "local";

export class HarnessDiscoveryModeError extends Error {
  constructor(value: string) {
    super(
      `Invalid KURO_HARNESS_DISCOVERY: ${value} (expected "local" or "none")`,
    );
    this.name = "HarnessDiscoveryModeError";
  }
}

/**
 * Resolves the discovery mode from the environment. `KURO_SKIP_HARNESS_DISCOVERY`
 * is accepted as a convenience switch for a test or a headless run.
 */
export function resolveHarnessDiscoveryMode(
  env: NodeJS.ProcessEnv = process.env,
): HarnessDiscoveryMode {
  if (
    env.KURO_SKIP_HARNESS_DISCOVERY !== undefined &&
    ["1", "true", "yes", "on"].includes(
      env.KURO_SKIP_HARNESS_DISCOVERY.trim().toLowerCase(),
    )
  ) {
    return "none";
  }
  const raw = env.KURO_HARNESS_DISCOVERY?.trim().toLowerCase();
  if (!raw) return DEFAULT_HARNESS_DISCOVERY_MODE;
  if (raw === "local" || raw === "none") return raw;
  throw new HarnessDiscoveryModeError(raw);
}

/** The default control-token file, always beside the runtime store. */
export function defaultControlTokenPath(stateDbPath: string): string {
  return path.join(path.dirname(stateDbPath), "control.token");
}

/**
 * The Daemon-owned paths a Harness process must never READ (ADR-0012): the human
 * control token, the runtime store and its SQLite sidecars, and — when it does
 * not contain the worktrees root — their whole directory.
 *
 * The exception matters: the DEFAULT worktrees root lives at
 * `<state dir>/worktrees/worktrees-<store>-<hash>`, so denying the state
 * directory outright would make a Worker Run's own checkout unreadable (and its
 * sandbox could not open a single file in the worktree). The token file itself is
 * therefore ALWAYS denied, and the directory joins the list only when no
 * worktree can live inside it.
 */
export function deniedHarnessReadPaths(input: {
  stateDbPath: string;
  controlTokenPath: string;
  worktreesRoot: string;
}): string[] {
  const denied = new Set<string>([
    input.controlTokenPath,
    input.stateDbPath,
    `${input.stateDbPath}-wal`,
    `${input.stateDbPath}-shm`,
    `${input.stateDbPath}-journal`,
  ]);
  for (const directory of [
    path.dirname(input.stateDbPath),
    path.dirname(input.controlTokenPath),
  ]) {
    const canonicalDirectory = canonicalPath(directory);
    const canonicalWorktrees = canonicalPath(input.worktreesRoot);
    const containsWorktrees =
      canonicalWorktrees === canonicalDirectory ||
      isPathInside(canonicalWorktrees, canonicalDirectory);
    if (!containsWorktrees) denied.add(directory);
  }
  return [...denied];
}

/**
 * Resolves Kuro's two storage roots (ADR-0009):
 * - Home Repo: human-readable Git-backed knowledge, default `~/kuro-home`.
 * - Local runtime store: `~/.kuro/state.db`, never inside the Home Repo.
 */
export function resolveDaemonPaths(
  env: NodeJS.ProcessEnv = process.env,
): DaemonPaths {
  const homeRepoPath = path.resolve(
    env.KURO_HOME_REPO?.trim() || path.join(homedir(), "kuro-home"),
  );
  const stateDbPath = path.resolve(
    env.KURO_STATE_DB?.trim() || path.join(homedir(), ".kuro", "state.db"),
  );
  const port = parsePort(env.KURO_PORT);
  const contextCapTokens = parseOptionalPositiveInt(
    env.KURO_CONTEXT_CAP_TOKENS,
    "KURO_CONTEXT_CAP_TOKENS",
  );
  const controlTokenPath = path.resolve(
    env.KURO_CONTROL_TOKEN_FILE?.trim() || defaultControlTokenPath(stateDbPath),
  );
  const controlToken = env.KURO_CONTROL_TOKEN?.trim() || undefined;
  return {
    homeRepoPath,
    stateDbPath,
    host: env.KURO_HOST?.trim() || DEFAULT_DAEMON_HOST,
    port,
    externalSkillsDirs: parseExternalSkillsDirs(env.KURO_EXTERNAL_SKILLS_DIRS),
    allowedOrigins: parseAllowedOrigins(env.KURO_ALLOWED_ORIGINS),
    controlTokenPath,
    ...(contextCapTokens !== undefined ? { contextCapTokens } : {}),
    ...(controlToken !== undefined ? { controlToken } : {}),
  };
}

/**
 * Parses `KURO_ALLOWED_ORIGINS` (comma-separated origins). Origins cannot use
 * the platform path delimiter because `:` is part of every scheme.
 */
export function parseAllowedOrigins(value: string | undefined): string[] {
  const raw = value?.trim();
  if (!raw) return [...DEFAULT_ALLOWED_ORIGINS];
  const origins = raw
    .split(",")
    .map((entry) => entry.trim().replace(/\/+$/, ""))
    .filter((entry) => entry.length > 0);
  return origins.length > 0 ? [...new Set(origins)] : [...DEFAULT_ALLOWED_ORIGINS];
}

/** The default read-only Skill root, matching ADR-0003. */
export function defaultExternalSkillsDirs(): string[] {
  return [path.join(homedir(), ".agents", "skills")];
}

/**
 * Parses `KURO_EXTERNAL_SKILLS_DIRS` (or any explicit list) into absolute,
 * deduplicated directories. Entries are separated by the platform path
 * delimiter; `~` is expanded because the variable is user-facing.
 */
export function parseExternalSkillsDirs(
  value: string | undefined,
): string[] {
  const raw = value?.trim();
  const entries = raw
    ? raw
        .split(path.delimiter)
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
    : defaultExternalSkillsDirs();
  const resolved: string[] = [];
  for (const entry of entries) {
    const expanded =
      entry === "~"
        ? homedir()
        : entry.startsWith(`~${path.sep}`)
          ? path.join(homedir(), entry.slice(2))
          : entry;
    const absolute = path.resolve(expanded);
    if (!resolved.includes(absolute)) resolved.push(absolute);
  }
  return resolved;
}

export function isPathInside(candidate: string, parent: string): boolean {
  const relative = path.relative(
    canonicalPath(parent),
    canonicalPath(candidate),
  );
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * Resolves symlinks in as much of `candidate` as currently exists, then re-joins
 * the remaining segments. This lets containment checks canonicalize paths that
 * have not been created yet without losing the real ancestor identity.
 */
export function canonicalPath(candidate: string): string {
  return canonicalize(path.resolve(candidate), 0);
}

function canonicalize(resolved: string, depth: number): string {
  const missing: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const real = realpathSync(current);
      return missing.length === 0 ? real : path.join(real, ...missing.reverse());
    } catch {
      // `realpath` cannot resolve a symlink whose target does not exist yet.
      // Follow it manually so a dangling alias into the parent cannot bypass
      // containment checks merely because the target file was never created.
      if (depth < 40) {
        try {
          if (lstatSync(current).isSymbolicLink()) {
            const target = path.resolve(
              path.dirname(current),
              readlinkSync(current),
            );
            const remainder = missing.reverse();
            return canonicalize(
              remainder.length === 0
                ? target
                : path.join(target, ...remainder),
              depth + 1,
            );
          }
        } catch {
          // Not a symlink (or already gone): keep walking up.
        }
      }
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Validates a resolved listening port before anything binds. `0` asks the OS
 * for an ephemeral local port; any other non-integer or out-of-range value could
 * never bind, so it must fail before the runtime store claims SQLite ownership.
 */
export function assertValidPort(
  port: number,
  label = "Daemon port",
): number {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid ${label}: ${port}`);
  }
  return port;
}

/**
 * `Number.parseInt` silently accepts `"1.5"` and `"12abc"`, so the shape is
 * checked first and only then delegated to the single range/integer validator
 * every other entry point uses.
 */
function parsePort(value: string | undefined): number {
  const trimmed = value?.trim();
  if (!trimmed) return DEFAULT_DAEMON_PORT;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid KURO_PORT: ${value}`);
  }
  return assertValidPort(Number.parseInt(trimmed, 10), "KURO_PORT");
}

export function assertValidContextCapTokens(
  value: number,
  label = "contextCapTokens",
): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return value;
}

function parseOptionalPositiveInt(
  value: string | undefined,
  label: string,
): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return assertValidContextCapTokens(Number.parseInt(trimmed, 10), label);
}
