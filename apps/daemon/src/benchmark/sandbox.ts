import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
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
 * layers, each of which independently denies the same class of access:
 *
 * 1. **A minimal environment** — no `KURO_*`, no provider API keys, no tokens.
 * 2. **`--permission`** — read access to the throwaway verification directory and
 *    nothing else. No write, child-process, or worker permission is granted, and
 *    Node's network permission is not granted either (a `net.connect` or `fetch`
 *    is refused with `ERR_ACCESS_DENIED`).
 * 3. **A preloaded runtime guard** — `fetch`, `WebSocket`, and `EventSource` are
 *    replaced with throwing stubs, so even a future Node that relaxes the
 *    permission model still cannot reach the network by the common APIs.
 * 4. **macOS Seatbelt** (when `/usr/bin/sandbox-exec` exists) — a profile that
 *    denies `network*` and `file-write*` at the OS level, so a native addon or an
 *    API the runtime guard misses is still confined. Host READS are intentionally
 *    NOT denied here: Node may itself live under `$HOME` (nvm/volta), so denying
 *    every read below `$HOME` would break Node's own startup. Reads are the
 *    Node `--permission` layer's job, and that layer is platform-independent.
 *
 * Only layer 2 is available on every platform; layers 3 and 4 are defense in
 * depth, and `sandboxIsolationReport()` records which ones were active for a run.
 * None of these is a general-purpose hostile-code sandbox against the same OS
 * user (that is out of scope, as in ADR-0012), but a delivered benchmark module
 * can neither read host files, nor write, nor spawn a process, nor open a socket.
 *
 * A hard wall-clock timeout escalates to a process-group SIGKILL.
 *
 * Note on `--allow-fs-read`: Node canonicalizes the entry path's ancestors, so the
 * allowed path must be the REAL path of the verification directory. Passing the
 * uncanonicalized `mkdtemp` path makes Node demand read access to `/var`.
 */

/** The OS-level confinement layer available on this host, if any. */
export type OsSandboxKind = "seatbelt" | "unshare" | null;

/** True when macOS Seatbelt is available on this machine. */
export function seatbeltAvailable(): boolean {
    return process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
}

let unshareProbe: boolean | undefined;

/**
 * True when `unshare -r -n` can create a user + network namespace.
 *
 * `-r` maps the caller to root inside a new user namespace (no root required on
 * hosts that allow unprivileged user namespaces, which is the Ubuntu CI default),
 * and `-n` gives the child an EMPTY network namespace: no interfaces at all, not
 * even loopback. That is kernel-enforced network isolation on Linux.
 */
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
        : unshareAvailable()
          ? "unshare"
          : null;
    return detectedOsSandbox;
}

/** Raised when untrusted (real-LLM) verification has no OS-level sandbox. */
export class SandboxUnavailableError extends Error {
    constructor() {
        super(
            "Refusing to execute model-written benchmark code without OS-level isolation: " +
                "this host has neither macOS `sandbox-exec` nor a working Linux " +
                "`unshare -r -n`. Install/enable one (on Linux, allow unprivileged user " +
                "namespaces), or run the deterministic `fake` mode instead.",
        );
        this.name = "SandboxUnavailableError";
    }
}

/**
 * The Seatbelt profile used on macOS: allow everything (Node must load its
 * libraries) except network access and filesystem writes.
 */
export function seatbeltProfile(): string {
    return [
        "(version 1)",
        "(allow default)",
        "(deny network*)",
        "(deny file-write*)",
        // `/dev/null` is opened for writing by ordinary library code.
        '(allow file-write* (literal "/dev/null"))',
        "",
    ].join("\n");
}

/**
 * The runtime guard preloaded into every verification child (ALL platforms).
 *
 * Node's `--permission` model denies network on Node 24+, but that alone is not a
 * documented hostile-code boundary and it is not the only way to reach a socket.
 * This guard patches the SHARED CommonJS exports of the network modules — which
 * ESM `import` sees, because a Node builtin's ESM namespace forwards to the same
 * exports object — so `net.connect`, `tls.connect`, `http/https.request`,
 * `dgram` sockets, and `dns` lookups all throw BEFORE opening a socket, on macOS
 * and on Linux CI alike.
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
  content: string;
}

export interface SandboxRunOptions {
  /**
   * True for UNTRUSTED (real-LLM) verification: refuse to run when no OS-level
   * sandbox is available instead of falling back to the JS guard alone.
   */
  requireOsSandbox?: boolean;
  /** Test seam: overrides the detected OS sandbox (never used in production). */
  osSandbox?: OsSandboxKind;
  /** Files to materialize inside the isolated verification directory. */
  files: readonly SandboxFile[];
  /** ESM source the child runs with `node -e` (may use top-level `await`). */
  script: string;
  timeoutMs?: number;
}

export interface SandboxResult {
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
      await writeFile(absolute, file.content, "utf8");
    }
    // Layer 3: the network guard is part of the verification directory.
    const guardFile = path.join(root, ".kuro-network-guard.mjs");
    await writeFile(guardFile, NETWORK_GUARD_SOURCE, "utf8");

    const nodeArgs = [
      // Layer 2: no write/child/worker/network permission is granted; the
      // delivered code may read only the verification directory.
      "--permission",
      `--allow-fs-read=${root}`,
      "--no-warnings",
      // Layer 3: preloaded throw-on-use network stubs.
      "--import",
      guardFile,
      "--input-type=module",
      "-e",
      options.script,
    ];

    const osSandbox =
      options.osSandbox !== undefined ? options.osSandbox : detectOsSandbox();
    // Untrusted (real-LLM) verification fails CLOSED: the JS guard and
    // `--permission` are defense in depth, not a hostile-code boundary.
    if (options.requireOsSandbox === true && osSandbox === null) {
      throw new SandboxUnavailableError();
    }
    if (osSandbox === "seatbelt") {
      // Layer 4a (macOS): OS-level denial of network and filesystem writes.
      const profileFile = path.join(root, ".kuro-seatbelt.sb");
      await writeFile(profileFile, seatbeltProfile(), "utf8");
      // The wrapped run is the run: if Seatbelt itself refuses, the evidence
      // says so instead of silently falling back to the weaker layers.
      return await runNode({
        cwd: root,
        executable: "/usr/bin/sandbox-exec",
        args: ["-f", profileFile, process.execPath, ...nodeArgs],
        timeoutMs: options.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS,
      });
    }
    if (osSandbox === "unshare") {
      // Layer 4b (Linux): a user + network namespace with zero interfaces.
      return await runNode({
        cwd: root,
        executable: "unshare",
        args: ["-r", "-n", process.execPath, ...nodeArgs],
        timeoutMs: options.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS,
      });
    }
    return await runNode({
      cwd: root,
      args: nodeArgs,
      timeoutMs: options.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS,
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
}): Promise<SandboxResult> {
  return new Promise((resolve) => {
    const child = spawn(input.executable ?? process.execPath, [...input.args], {
      cwd: input.cwd,
      env: sandboxEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      // Its own group, so the timeout can kill it AND anything it somehow
      // started, and nothing is left behind.
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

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
