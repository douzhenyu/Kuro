import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * A sandboxed execution boundary for benchmark verification (ADR-0012, ADR-0014).
 *
 * Benchmark Task verification must EXECUTE model-written code: a text check
 * cannot tell a working implementation from a plausible-looking one. Running that
 * code inside the benchmark process would be a real privilege escalation — the
 * Benchmark holds the Daemon's control token and the user's environment, and
 * nothing in a delivered module should ever be able to touch either.
 *
 * Every verification therefore runs in a separate `node` process, behind FOUR
 * layers:
 *
 * 1. **A minimal environment** — no `KURO_*`, no provider API keys, no tokens.
 * 2. **`--permission`** — read access to the throwaway verification directory and
 *    nothing else; no write or worker permission is granted (child processes only
 *    where `node --test` requires them). Node 24's `--permission` is defense in
 *    depth for trusted code, not an OS network or hostile-code boundary.
 * 3. **A preloaded runtime guard** — `fetch`, `WebSocket`, `EventSource`, and the
 *    shared `net`/`tls`/`dgram`/`http`/`https`/`dns` entry points throw before
 *    opening a socket on every platform (including Linux CI).
 * 4. **An OS-level default-deny sandbox** —
 *    - **macOS (`sandbox-exec`)**: a `(deny default)` Seatbelt profile with no
 *      wildcard read allow; it permits only the system libraries, Node's own
 *      runtime prefix, and the canonical verification directory (read-only),
 *      while kernel-denying `network*`, all filesystem writes outside `/dev`,
 *      and every other host file read (`$HOME`, `/etc/passwd`, other temp dirs).
 *    - **Linux (`bwrap` / bubblewrap)**: `--tmpfs /` with explicit read-only
 *      system/Node/`<verifyDir>` binds plus `--unshare-net --unshare-pid`, so
 *      host files outside `<verifyDir>` do not exist in the mount namespace,
 *      nothing is writable, and the network namespace is empty.
 *    Untrusted (`--real`) verification **fails closed** (`SandboxUnavailableError`)
 *    when neither OS sandbox is available.
 *
 * A hard wall-clock timeout escalates to a process-group SIGKILL.
 *
 * Note on `--allow-fs-read`: Node canonicalizes the entry path's ancestors, so the
 * allowed path must be the REAL path of the verification directory. Passing the
 * uncanonicalized `mkdtemp` path makes Node demand read access to `/var`.
 */

/** The OS-level confinement layer available on this host, if any. */
export type OsSandboxKind = "seatbelt" | "bwrap" | null;

/** True when macOS Seatbelt is available on this machine. */
export function seatbeltAvailable(): boolean {
    return process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
}

let bwrapBinaryCache: string | null | undefined;
let bwrapProbe: boolean | undefined;

/** Resolves the absolute `bwrap` executable once so probe and launch use the same binary. */
export function resolveBwrapBinary(): string | null {
    if (bwrapBinaryCache !== undefined) return bwrapBinaryCache;
    if (process.platform !== "linux") {
        bwrapBinaryCache = null;
        return null;
    }
    const candidates = [
        "/usr/bin/bwrap",
        "/bin/bwrap",
        "/usr/local/bin/bwrap",
        ...(process.env.PATH ?? "")
            .split(path.delimiter)
            .filter(Boolean)
            .map((dir) => path.join(dir, "bwrap")),
    ];
    for (const candidate of candidates) {
        if (existsSync(candidate)) {
            bwrapBinaryCache = candidate;
            return candidate;
        }
    }
    bwrapBinaryCache = null;
    return null;
}

/**
 * True when `bubblewrap` can build a default-deny mount + network sandbox.
 *
 * Probes the exact resolved `bwrap` binary under the same `sandboxEnv()` and
 * narrow read-only mount args that `runInSandbox()` uses, so probe and launch
 * never diverge on PATH or mount permissions.
 */
export function bwrapAvailable(): boolean {
    if (bwrapProbe !== undefined) return bwrapProbe;
    const binary = resolveBwrapBinary();
    if (binary === null) {
        bwrapProbe = false;
        return false;
    }
    try {
        const probeArgs = [
            "--unshare-net",
            "--unshare-pid",
            "--die-with-parent",
            "--tmpfs",
            "/",
            "--ro-bind-try",
            "/usr/lib",
            "/usr/lib",
            "--ro-bind-try",
            "/usr/lib64",
            "/usr/lib64",
            "--ro-bind-try",
            "/usr/share",
            "/usr/share",
            "--ro-bind-try",
            "/usr/bin",
            "/usr/bin",
            "--ro-bind-try",
            "/usr/local/lib",
            "/usr/local/lib",
            "--ro-bind-try",
            "/usr/local/bin",
            "/usr/local/bin",
            "--ro-bind-try",
            "/lib",
            "/lib",
            "--ro-bind-try",
            "/lib64",
            "/lib64",
            "--ro-bind-try",
            "/bin",
            "/bin",
            "--ro-bind-try",
            "/sbin",
            "/sbin",
            "--ro-bind-try",
            "/etc/ld.so.cache",
            "/etc/ld.so.cache",
            "--ro-bind-try",
            "/etc/ld.so.conf",
            "/etc/ld.so.conf",
            "--ro-bind-try",
            "/etc/ld.so.conf.d",
            "/etc/ld.so.conf.d",
            "--ro-bind-try",
            "/etc/localtime",
            "/etc/localtime",
            "--dev",
            "/dev",
            "--proc",
            "/proc",
            "/bin/true",
        ];
        const probe = spawnSync(binary, probeArgs, {
            env: sandboxEnv(),
            stdio: "ignore",
            timeout: 3_000,
        });
        bwrapProbe = probe.status === 0;
    } catch {
        bwrapProbe = false;
    }
    return bwrapProbe;
}

/**
 * Bare `unshare -r -n` is NOT a full sandbox: it isolates the network namespace
 * but leaves the whole filesystem readable/writable. It is not used as the OS
 * layer; real-LLM verification fails closed without `bwrap`.
 */
let unshareProbe: boolean | undefined;

/** True when bare `unshare -r -n` works (probed only for diagnostics; never accepted as OS sandbox). */
export function unshareAvailable(): boolean {
    if (unshareProbe !== undefined) return unshareProbe;
    if (process.platform !== "linux") {
        unshareProbe = false;
        return false;
    }
    try {
        const probe = spawnSync("unshare", ["-r", "-n", "/bin/true"], {
            stdio: "ignore",
            timeout: 3_000,
        });
        unshareProbe = probe.status === 0;
    } catch {
        unshareProbe = false;
    }
    return unshareProbe;
}

let detectedOsSandbox: OsSandboxKind | undefined;

/** Detects the strongest OS-level sandbox this host can actually run. */
export function detectOsSandbox(): OsSandboxKind {
    if (detectedOsSandbox !== undefined) return detectedOsSandbox;
    detectedOsSandbox = seatbeltAvailable()
        ? "seatbelt"
        : bwrapAvailable()
          ? "bwrap"
          : null;
    return detectedOsSandbox;
}

/** Raised when untrusted (real-LLM) verification has no OS-level sandbox. */
export class SandboxUnavailableError extends Error {
    constructor() {
        super(
            "Refusing to execute model-written benchmark code without OS-level isolation: " +
                "this host has neither macOS `sandbox-exec` nor a working Linux " +
                "`bwrap` (bubblewrap) mount+network sandbox. Install/enable one, " +
                "or run the deterministic `fake` mode instead.",
        );
        this.name = "SandboxUnavailableError";
    }
}

const BROAD_SHARED_PREFIXES = new Set(["/usr/local", "/opt/homebrew"]);

function isSafeNodePrefix(candidate: string): boolean {
    const normalized = path.resolve(candidate);
    if (BROAD_SHARED_PREFIXES.has(normalized)) return false;
    const segments = normalized.split(path.sep).filter(Boolean);
    // Never allow "/" or any single-segment top-level directory (/usr, /bin, /Users, /home, /var, /tmp, /etc).
    if (segments.length < 2) return false;
    // Also never allow a user's entire home directory (e.g., /Users/alice or /home/alice).
    if (
        segments.length === 2 &&
        (segments[0] === "Users" || segments[0] === "home" || segments[0] === "private")
    ) {
        return false;
    }
    return true;
}

function resolvedNodePrefixes(execPath: string = process.execPath): string[] {
    const prefixes = new Set<string>();
    const addPrefix = (binaryPath: string): void => {
        const parent = path.dirname(binaryPath);
        const grandparent = path.dirname(parent);
        if (isSafeNodePrefix(grandparent)) {
            prefixes.add(grandparent);
        } else if (isSafeNodePrefix(parent)) {
            prefixes.add(parent);
        }
    };
    addPrefix(execPath);
    try {
        addPrefix(realpathSync(execPath));
    } catch {
        // Keep the unresolved prefix when realpath fails.
    }
    return [...prefixes];
}

/**
 * The macOS Seatbelt profile.
 *
 * Strictly `(deny default)` with NO global `(allow file-read*)` wildcard and no
 * recursive `/Library`, `/private/var/db`, `/opt/homebrew`, or `/usr/local`:
 * only the narrow system runtime directories, Node's own prefix, and the
 * canonical verification `root` are readable; writes outside `/dev`, all
 * `network*`, and all arbitrary host reads (`$HOME`, `/etc/passwd`,
 * `/Library/Preferences`, `/private/var/db/dslocal`, other temp dirs, repos)
 * are kernel-denied with `EPERM`.
 */
export function seatbeltProfile(
    options: { root?: string; execPath?: string } = {},
): string {
    const readSubpaths = [
        "/System",
        "/usr/lib",
        "/usr/share",
        "/Library/Apple",
        "/dev",
        "/private/var/db/timezone",
        "/private/var/db/dyld",
        "/opt/homebrew/lib",
        "/opt/homebrew/opt",
        "/opt/homebrew/Cellar",
        "/opt/homebrew/bin",
        "/opt/homebrew/etc/openssl@3",
        "/usr/local/lib",
        "/usr/local/opt",
        "/usr/local/Cellar",
        "/usr/local/bin",
        "/usr/local/etc/openssl@3",
        ...resolvedNodePrefixes(options.execPath),
    ];
    if (options.root !== undefined) {
        readSubpaths.push(options.root);
        try {
            const canonical = realpathSync(options.root);
            if (canonical !== options.root) readSubpaths.push(canonical);
        } catch {
            // Keep provided root when not yet materialized.
        }
    }
    const uniqueSubpaths = [...new Set(readSubpaths)];
    return [
        "(version 1)",
        "(deny default)",
        "(allow process*)",
        "(allow sysctl*)",
        "(allow mach*)",
        "(allow ipc*)",
        "(allow file-read-metadata)",
        "(allow file-map-executable)",
        "(allow file-ioctl (subpath \"/dev\"))",
        `(allow file-read* ${uniqueSubpaths.map((entry) => `(subpath ${JSON.stringify(entry)})`).join(" ")} (literal "/") (literal "/private/etc/localtime"))`,
        "(allow file-write-data (subpath \"/dev\"))",
        "(deny network*)",
        "",
    ].join("\n");
}

/**
 * Builds the `bwrap` argv for a Linux default-deny mount + network sandbox.
 *
 * Starts from an empty `--tmpfs /` and read-only binds ONLY the minimal system
 * runtime directories, Node's own prefix (never `/` or any top-level root), and
 * the canonical verification `root`, so `$HOME`, `/etc/passwd`, other temp dirs,
 * and host repos do not exist inside the child's mount namespace.
 */
export function bwrapArgs(
    root: string,
    nodeArgs: readonly string[],
    execPath: string = process.execPath,
): string[] {
    // Narrow runtime-only binds: never mount whole `/usr` or `/usr/local`.
    const systemBinds = [
        "/usr/lib",
        "/usr/lib64",
        "/usr/share",
        "/usr/bin",
        "/usr/local/lib",
        "/usr/local/bin",
        "/lib",
        "/lib64",
        "/bin",
        "/sbin",
        "/etc/ld.so.cache",
        "/etc/ld.so.conf",
        "/etc/ld.so.conf.d",
        "/etc/localtime",
    ];
    const args: string[] = [
        "--unshare-net",
        "--unshare-pid",
        "--die-with-parent",
        "--tmpfs",
        "/",
    ];
    for (const target of systemBinds) {
        args.push("--ro-bind-try", target, target);
    }
    for (const prefix of resolvedNodePrefixes(execPath)) {
        if (!systemBinds.some((base) => prefix === base || prefix.startsWith(`${base}/`))) {
            args.push("--ro-bind-try", prefix, prefix);
        }
    }
    args.push(
        "--ro-bind",
        root,
        root,
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--chdir",
        root,
        execPath,
        ...nodeArgs,
    );
    return args;
}

/**
 * The runtime guard preloaded into every verification child (ALL platforms).
 *
 * Node 24's `--permission` model does NOT deny network access and is not a
 * hostile-code boundary. This guard patches the SHARED CommonJS exports of the
 * network modules — which ESM `import` sees, because a Node builtin's ESM
 * namespace forwards to the same exports object — so `net.connect`, `tls.connect`,
 * `http/https.request`, `dgram` sockets, and `dns` lookups all throw BEFORE
 * opening a socket, on macOS and on Linux CI alike.
 */
export const NETWORK_GUARD_SOURCE = `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const deny = () => {
  throw new Error("KURO_VERIFY: network access is disabled in the verifier");
};
// Common APIs.
for (const name of ["fetch", "WebSocket", "EventSource"]) {
  if (name in globalThis) {
    try {
      Object.defineProperty(globalThis, name, {
        value: name === "fetch" ? deny : class { constructor() { deny(); } },
        configurable: true,
        writable: true,
      });
    } catch {
      // A non-configurable global cannot be replaced; the patches below still apply.
    }
  }
}
// Socket APIs. Patching the prototype (and the module entry points) covers
// net.connect/createConnection, TLS sockets (a net.Socket subclass), and the
// http/https agents that build on them.
const patch = (object, keys) => {
  if (!object) return;
  for (const key of keys) {
    try {
      Reflect.set(object, key, deny);
    } catch {
      // A frozen export cannot be redefined; another layer still denies it.
    }
  }
};
const net = require("node:net");
patch(net.Socket?.prototype, ["connect"]);
patch(net, ["connect", "createConnection"]);
const tls = require("node:tls");
patch(tls, ["connect"]);
patch(tls.TLSSocket?.prototype, ["connect"]);
const dgram = require("node:dgram");
patch(dgram.Socket?.prototype, ["bind", "send", "connect"]);
patch(dgram, ["createSocket"]);
const http = require("node:http");
patch(http, ["request", "get"]);
const https = require("node:https");
patch(https, ["request", "get"]);
const dns = require("node:dns");
patch(dns, ["lookup", "resolve", "resolve4", "resolve6"]);
patch(dns.promises, ["lookup", "resolve"]);
`;

/** Which isolation layers were active for a run (reported in evidence). */
export interface SandboxIsolation {
    nodePermission: true;
    runtimeNetworkGuard: true;
    /** The OS-level layer, or `null` when only the runtime layers are active. */
    osSandbox: OsSandboxKind;
}

export function sandboxIsolationReport(
    osSandbox: OsSandboxKind = detectOsSandbox(),
): SandboxIsolation {
    return { nodePermission: true, runtimeNetworkGuard: true, osSandbox };
}

/** The only environment a verification child gets. */
export function sandboxEnv(): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    NODE_NO_WARNINGS: "1",
  };
}

export interface SandboxFile {
  /** POSIX path relative to the verification root, e.g. `src/math.ts`. */
  path: string;
  /** UTF-8 source text or raw binary bytes (preserved byte-for-byte on disk). */
  content: string | Uint8Array;
}

export interface SandboxRunOptions {
  /**
   * True for UNTRUSTED (real-LLM) verification: refuse to run when no OS-level
   * sandbox is available instead of falling back to the JS guard alone.
   */
  requireOsSandbox?: boolean;
  /** Test seam: overrides the detected OS sandbox (never used in production). */
  osSandbox?: OsSandboxKind;
  /**
   * Delivers the verification report over Node's IPC channel instead of stdout,
   * so delivered code cannot spoof it by printing.
   */
  reportViaIpc?: boolean;
  /**
   * Allows the child to spawn processes. `node:test`'s runner needs it; every
   * other permission and the OS layer still apply.
   */
  allowChildProcess?: boolean;
  /**
   * Runs this file with `node --test` and a reporter that streams every
   * individual test event over IPC, instead of executing `script`.
   */
  testFile?: string;
  /** Files to materialize inside the isolated verification directory. */
  files: readonly SandboxFile[];
  /** ESM source the child runs with `node -e` (may use top-level `await`). */
  script: string;
  timeoutMs?: number;
}

export interface SandboxResult {
  /** The last IPC message the driver sent, when `reportViaIpc` was requested. */
  report?: unknown;
  /** Every IPC message, in order (a test run sends one per test event). */
  messages: unknown[];
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** True when the child was killed for exceeding the timeout. */
  timedOut: boolean;
}

export const DEFAULT_SANDBOX_TIMEOUT_MS = 20_000;
const OUTPUT_LIMIT = 16_000;

/**
 * Materializes `files` in a fresh temporary directory and runs `script` there in
 * an isolated, permission-restricted child process.
 */
export async function runInSandbox(
  options: SandboxRunOptions,
): Promise<SandboxResult> {
  const created = await mkdtemp(path.join(tmpdir(), "kuro-verify-"));
  // `--allow-fs-read` must name the canonical path (see the module comment).
  const root = await realpath(created);
  try {
    for (const file of options.files) {
      const absolute = path.join(root, file.path);
      await mkdir(path.dirname(absolute), { recursive: true });
      if (typeof file.content === "string") {
        await writeFile(absolute, file.content, "utf8");
      } else {
        await writeFile(absolute, file.content);
      }
    }
    // Layer 3: the network guard is part of the verification directory.
    const guardFile = path.join(root, ".kuro-network-guard.mjs");
    await writeFile(guardFile, NETWORK_GUARD_SOURCE, "utf8");

    const testRunner =
      options.testFile === undefined
        ? null
        : (() => {
            const reporterFile = path.join(root, ".kuro-reporter.mjs");
            return { reporterFile };
          })();
    if (testRunner !== null) {
      await writeFile(testRunner.reporterFile, TEST_REPORTER_SOURCE, "utf8");
    }
    const nodeArgs = [
      // Layer 2: no write/worker/network permission is granted; the delivered
      // code may read only the verification directory. Child processes are only
      // allowed where the caller explicitly needs them (node:test's runner).
      "--permission",
      `--allow-fs-read=${root}`,
      ...(options.allowChildProcess === true ? ["--allow-child-process"] : []),
      // Layer 3: preloaded throw-on-use network stubs.
      "--import",
      guardFile,
      ...(testRunner !== null
        ? [
            // `--test` must come BEFORE its positional file argument.
            "--test",
            "--test-reporter=./.kuro-reporter.mjs",
            "--test-reporter-destination=stdout",
            `./${options.testFile}`,
          ]
        : ["--no-warnings", "--input-type=module", "-e", options.script]),
    ];

    const osSandbox =
      options.osSandbox !== undefined ? options.osSandbox : detectOsSandbox();
    // Untrusted (real-LLM) verification fails CLOSED: the JS guard and
    // `--permission` are defense in depth, not a hostile-code boundary.
    if (options.requireOsSandbox === true && osSandbox === null) {
      throw new SandboxUnavailableError();
    }
    if (osSandbox === "seatbelt") {
      // Layer 4a (macOS): default-deny OS Seatbelt confining reads to system/Node/root,
      // denying all writes outside /dev, and denying all network*.
      const profileFile = path.join(root, ".kuro-seatbelt.sb");
      await writeFile(profileFile, seatbeltProfile({ root }), "utf8");
      // The wrapped run is the run: if Seatbelt itself refuses, the evidence
      // says so instead of silently falling back to the weaker layers.
      return await runNode({
        cwd: root,
        executable: "/usr/bin/sandbox-exec",
        args: ["-f", profileFile, process.execPath, ...nodeArgs],
        timeoutMs: options.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS,
        reportViaIpc: options.reportViaIpc ?? false,
      });
    }
    if (osSandbox === "bwrap") {
      // Layer 4b (Linux): empty --tmpfs / with explicit read-only system/Node/root
      // binds, private PID namespace, and an empty network namespace.
      return await runNode({
        cwd: root,
        executable: resolveBwrapBinary() ?? "bwrap",
        args: bwrapArgs(root, nodeArgs),
        timeoutMs: options.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS,
        reportViaIpc: options.reportViaIpc ?? false,
      });
    }
    return await runNode({
      cwd: root,
      args: nodeArgs,
      timeoutMs: options.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS,
      reportViaIpc: options.reportViaIpc ?? false,
    });
  } finally {
    await rm(created, { recursive: true, force: true });
  }
}

function runNode(input: {
  cwd: string;
  args: readonly string[];
  timeoutMs: number;
  executable?: string;
  reportViaIpc?: boolean;
}): Promise<SandboxResult> {
  return new Promise((resolve) => {
    const child = spawn(input.executable ?? process.execPath, [...input.args], {
      cwd: input.cwd,
      env: sandboxEnv(),
      // The IPC channel is a fourth stdio slot: the report travels there instead
      // of stdout, which delivered code can print to.
      stdio: input.reportViaIpc === true
        ? ["ignore", "pipe", "pipe", "ipc"]
        : ["ignore", "pipe", "pipe"],
      // Its own group, so the timeout can kill it AND anything it somehow
      // started, and nothing is left behind.
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const messages: unknown[] = [];

    child.on("message", (message: unknown) => {
      messages.push(message);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child, "SIGKILL");
    }, input.timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < OUTPUT_LIMIT) stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < OUTPUT_LIMIT) stderr += chunk.toString();
    });

    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ...(messages.length === 0 ? {} : { report: messages.at(-1) }),
        messages,
        code,
        signal,
        stdout: stdout.slice(0, OUTPUT_LIMIT),
        stderr: stderr.slice(0, OUTPUT_LIMIT),
        timedOut,
      });
    };
    child.once("error", (error) => {
      stderr += error.message;
      finish(null, null);
    });
    child.once("close", finish);
  });
}

function killGroup(child: { pid?: number; kill: (signal: NodeJS.Signals) => boolean }, signal: NodeJS.Signals): void {
  if (child.pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The group may already be gone.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited.
  }
}

/** One machine-readable result line a sandboxed driver prints. */
export interface VerificationReport {
  ok: boolean;
  detail: string;
  /** Executed test cases, when the driver ran a delivered test file. */
  passed?: number;
  failed?: number;
}

export const REPORT_PREFIX = "KURO_VERIFY:";

/** The IPC message a test event uses. */
export const TEST_EVENT_MESSAGE = "kuro-test-event";

/**
 * The `node --test` reporter that forwards EVERY individual test event over the
 * IPC channel. The report therefore never travels through stdout, which
 * delivered code can print to.
 */
export const TEST_REPORTER_SOURCE = `import path from "node:path";
export default async function* reporter(source) {
  const root = process.cwd();
  const stack = [];
  for await (const event of source) {
    if (event.type === "test:start") {
      const nesting = typeof event.data?.nesting === "number" ? event.data.nesting : 0;
      if (nesting > 0 && stack[nesting - 1]) {
        stack[nesting - 1].hasChildren = true;
      }
      stack[nesting] = {
        name: String(event.data?.name ?? "unknown"),
        hasChildren: false,
      };
      stack.length = nesting + 1;
      continue;
    }
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const nesting = typeof event.data?.nesting === "number" ? event.data.nesting : 0;
    const name = String(event.data?.name ?? "unknown");
    const rawFile = typeof event.data?.file === "string" ? event.data.file : null;
    const file = rawFile === null ? null : path.relative(root, rawFile).split(path.sep).join("/");
    const line = typeof event.data?.line === "number" ? event.data.line : null;
    const column = typeof event.data?.column === "number" ? event.data.column : null;
    const isFileRoot =
      nesting === 0 &&
      line === 1 &&
      column === 1 &&
      rawFile !== null &&
      (name === rawFile || rawFile.endsWith("/" + name) || rawFile.endsWith("\\\\" + name));
    const current = stack[nesting];
    const hasChildren = current?.name === name ? Boolean(current.hasChildren) : false;
    const isSuite = event.data?.details?.type === "suite";
    const isLeaf = !isFileRoot && !isSuite && !hasChildren;
    const pathSegments = [...stack.slice(0, nesting).map((entry) => entry.name), name];
    const error = event.data?.details?.error ?? null;
    process.send?.({
      type: ${JSON.stringify(TEST_EVENT_MESSAGE)},
      name,
      path: pathSegments,
      nesting,
      file,
      line,
      column,
      isFileRoot,
      isLeaf,
      skipped: Boolean(event.data?.skip),
      todo: Boolean(event.data?.todo),
      ok: event.type === "test:pass",
      failureType: typeof error?.failureType === "string" ? error.failureType : null,
      errorName: typeof error?.name === "string" ? error.name : null,
      causeName: typeof error?.cause?.name === "string" ? error.cause.name : null,
      errorCode:
        typeof error?.code === "string"
          ? error.code
          : typeof error?.cause?.code === "string"
            ? error.cause.code
            : null,
      errorSummary: error === null ? null : String(error?.stack ?? error).split("\\n")[0] ?? null,
      message: error?.message ?? error?.cause?.message ?? null,
    });
  }
}
`;

/** Renders the driver's final line (as a statement the driver can print). */
export function formatReport(report: VerificationReport): string {
  return `console.log(${JSON.stringify(`${REPORT_PREFIX}${JSON.stringify(report)}`)});`;
}

/** Reads the LAST report line a driver printed, or `null`. */
export function parseReport(stdout: string): VerificationReport | null {
  const lines = stdout.split("\n").filter((line) => line.startsWith(REPORT_PREFIX));
  const last = lines.at(-1);
  if (last === undefined) return null;
  try {
    const parsed = JSON.parse(last.slice(REPORT_PREFIX.length)) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as { ok?: unknown }).ok === "boolean" &&
      typeof (parsed as { detail?: unknown }).detail === "string"
    ) {
      return parsed as VerificationReport;
    }
    return null;
  } catch {
    return null;
  }
}
