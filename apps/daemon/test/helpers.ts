import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Real temporary directory used for Project repositories and Daemon state. */
export async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), `kuro-${prefix}-`));
}

export async function removeDir(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true });
}

/**
 * A loopback port that is free right now, so a test can prove a Daemon released
 * it instead of leaking a listener.
 */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === "string") {
    throw new Error("failed to reserve a loopback port");
  }
  return address.port;
}

/** Fails a test instead of hanging when a Daemon lifecycle promise never settles. */
export async function settleWithin<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = 10_000,
): Promise<{ value: T } | { error: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)),
      timeoutMs,
    );
  });
  const settled = promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Real Git repository with one initial commit, as a user's business repo. */
export async function makeGitRepository(
  parent: string,
  name = "business-repo",
): Promise<string> {
  const repo = path.join(parent, name);
  await runGit(parent, ["init", "--initial-branch=main", repo]);
  await writeFile(path.join(repo, "README.md"), "# Business repo\n", "utf8");
  await writeFile(
    path.join(repo, "src.ts"),
    "export const answer = 42;\n",
    "utf8",
  );
  await runGit(repo, ["add", "--all"]);
  await gitCommit(repo, "chore: initial commit");
  // Every test repository REQUIRES an explicit identity. `user.useConfigOnly`
  // disables Git's GECOS fallback, so a Kuro Git write that forgets to supply one
  // fails here exactly as it does on a Linux CI runner whose user has no GECOS
  // name instead of silently passing on macOS.
  await runGit(repo, ["config", "user.useConfigOnly", "true"]);
  return repo;
}

/**
 * Repository-locating Git variables are stripped so tests observe the Git
 * directory they name, never one inherited from the developer's shell.
 */
const GIT_REPOSITORY_LOCATOR_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_SUPER_PREFIX",
] as const;

export async function runGit(
  cwd: string,
  args: readonly string[],
  overrides: NodeJS.ProcessEnv = {},
): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
  for (const name of GIT_REPOSITORY_LOCATOR_ENV) delete env[name];
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  const { stdout } = await execFileAsync("git", [...args], { cwd, env });
  return stdout.trim();
}

export async function gitCommit(cwd: string, message: string): Promise<void> {
  await runGit(cwd, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--no-verify",
    "-m",
    message,
  ]);
}

/**
 * Repository fingerprint proving Kuro wrote nothing into the target repo. It
 * covers entry type, symlink target, POSIX mode, and content hashes so a
 * rewritten ignored file such as `.env`, a retargeted symlink, a `chmod`, or a
 * leaked worktree cannot hide behind an identical file listing.
 */
export async function repositoryFingerprint(repo: string): Promise<{
  head: string;
  status: string;
  files: string[];
  contentHashes: Record<string, string>;
  ignoredHashes: Record<string, string>;
  entries: Record<string, string>;
}> {
  const found = await readdir(repo, { recursive: true, withFileTypes: true });
  const entries: Record<string, string> = {};
  const files: string[] = [];
  for (const entry of found.sort((a, b) =>
    a.parentPath.localeCompare(b.parentPath) || a.name.localeCompare(b.name),
  )) {
    const absolute = path.join(entry.parentPath, entry.name);
    const relative = path.relative(repo, absolute);
    if (relative.split(path.sep).includes(".git")) continue;
    entries[relative] = await describeEntry(absolute);
    if (entry.isFile()) files.push(absolute);
  }
  files.sort();

  const contentHashes: Record<string, string> = {};
  for (const file of files) {
    contentHashes[file] = createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
  }

  const ignored = await runGit(repo, [
    "status",
    "--porcelain",
    "--ignored",
    "--untracked-files=all",
  ]);
  const ignoredHashes: Record<string, string> = {};
  for (const line of ignored.split("\n")) {
    if (!line.startsWith("!! ")) continue;
    const relative = line.slice(3).replace(/\/$/, "");
    ignoredHashes[relative] = entries[relative] ?? "not-a-regular-file";
  }
  return {
    head: await runGit(repo, ["rev-parse", "HEAD"]),
    status: await runGit(repo, ["status", "--porcelain"]),
    files,
    contentHashes,
    ignoredHashes,
    entries,
  };
}

/** Type, POSIX mode, symlink target, and (for files) content of one entry. */
async function describeEntry(absolute: string): Promise<string> {
  const info = await lstat(absolute);
  const mode = (info.mode & 0o777).toString(8).padStart(3, "0");
  if (info.isSymbolicLink()) {
    return `symlink:${await readlink(absolute)}:mode:${mode}`;
  }
  if (info.isDirectory()) {
    return `directory:mode:${mode}`;
  }
  if (!info.isFile()) {
    return `other:mode:${mode}`;
  }
  const digest = createHash("sha256")
    .update(await readFile(absolute))
    .digest("hex");
  return `file:sha256:${digest}:mode:${mode}`;
}

/**
 * The human control token each booted Daemon published, keyed by origin.
 *
 * Test files run in separate processes and Node's top-level tests run serially,
 * but keying by origin keeps two Daemons in one test isolated. Explicit
 * `authorization` (even an empty string) always wins, so an auth-refusal test
 * can opt out of the automatic header.
 */
const controlTokens = new Map<string, string>();

export function registerControlToken(baseUrl: string, token: string): void {
  controlTokens.set(new URL(baseUrl).origin, token.trim());
}

function authHeaders(
  url: string,
  headers: Record<string, string>,
): Record<string, string> {
  if (Object.hasOwn(headers, "authorization") || Object.hasOwn(headers, "Authorization")) {
    return headers;
  }
  const token = controlTokens.get(new URL(url).origin);
  return token === undefined || token.length === 0
    ? headers
    : { ...headers, authorization: `Bearer ${token}` };
}

export async function getJson<T>(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: T }> {
  const response = await fetch(url, { headers: authHeaders(url, headers) });
  return { status: response.status, body: (await response.json()) as T };
}

export async function postJson<T>(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: T }> {
  const response = await fetch(url, {
    method: "POST",
    headers: authHeaders(url, { "content-type": "application/json", ...headers }),
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as T };
}

export async function patchJson<T>(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: T }> {
  const response = await fetch(url, {
    method: "PATCH",
    headers: authHeaders(url, { "content-type": "application/json", ...headers }),
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as T };
}

export async function deleteRequest(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
  const response = await fetch(url, {
    method: "DELETE",
    headers: authHeaders(url, headers),
  });
  return { status: response.status, text: await response.text() };
}

export async function waitFor<T>(
  check: () => Promise<T | null | undefined>,
  options: { timeoutMs?: number; intervalMs?: number; label: string },
): Promise<T> {
  const deadline = Date.now() + (options.timeoutMs ?? 10_000);
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== null && value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 10));
  }
  throw new Error(`Timed out waiting for ${options.label}`);
}
