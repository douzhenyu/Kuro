import { homedir } from "node:os";
import path from "node:path";

export interface DaemonPaths {
  homeRepoPath: string;
  stateDbPath: string;
  host: string;
  /** 0 asks the OS for an ephemeral local port (used by integration tests). */
  port: number;
}

export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 4317;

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
  return {
    homeRepoPath,
    stateDbPath,
    host: env.KURO_HOST?.trim() || DEFAULT_DAEMON_HOST,
    port,
  };
}

export function isPathInside(candidate: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return (
    relative !== "" &&
    !relative.startsWith("..") &&
    !path.isAbsolute(relative)
  );
}

function parsePort(value: string | undefined): number {
  if (!value?.trim()) return DEFAULT_DAEMON_PORT;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid KURO_PORT: ${value}`);
  }
  return parsed;
}
