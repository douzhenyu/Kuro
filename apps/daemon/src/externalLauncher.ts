import {
  accessSync,
  constants as fsConstants,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { spawn as nodeSpawn } from "node:child_process";

/**
 * The one seam through which the Daemon may hand a Mission's Integration
 * worktree to an external application (ADR-0012). It is deliberately tiny and
 * injectable: tests substitute a launcher that records calls, so a test run can
 * never open a real GUI application on the developer's machine.
 */
export type ExternalTarget = "editor" | "terminal";

export interface ExternalLauncher {
  open(target: ExternalTarget, directory: string): Promise<void>;
}

/** The subset of `child_process.spawn` the launcher needs, for test injection. */
export type SpawnFunction = (
  command: string,
  args: readonly string[],
  options: {
    detached: boolean;
    stdio: "ignore";
    cwd: string;
    /** Always false: a directory is an argv element, never shell text. */
    shell: false;
  },
) => {
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "spawn", listener: () => void): unknown;
  unref(): void;
};

export class ExternalLaunchError extends Error {
  readonly command: string;

  constructor(command: string, message: string) {
    super(message);
    this.name = "ExternalLaunchError";
    this.command = command;
  }
}

export interface ExternalCommandContext {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  /**
   * The Daemon's own working directory. An explicitly configured RELATIVE
   * command path is resolved against this — never against the untrusted
   * worktree the command will be launched from.
   */
  cwd: string;
  /**
   * Resolves an executable on PATH. It MUST return an absolute canonical path
   * (or null); a still-relative result is refused rather than spawned.
   */
  findExecutable(name: string): string | null;
}

export interface ExternalCommand {
  command: string;
  args: string[];
}

const EDITOR_CANDIDATES = ["code", "cursor", "zed", "subl", "codium"] as const;

interface LinuxTerminal {
  binary: string;
  args: (directory: string) => string[];
}

/** Known Linux terminals and their working-directory flag, tried in order. */
const LINUX_TERMINALS: readonly LinuxTerminal[] = [
  { binary: "x-terminal-emulator", args: (dir) => [`--working-directory=${dir}`] },
  { binary: "gnome-terminal", args: (dir) => [`--working-directory=${dir}`] },
  { binary: "konsole", args: (dir) => ["--workdir", dir] },
  { binary: "xfce4-terminal", args: (dir) => [`--working-directory=${dir}`] },
  { binary: "kitty", args: (dir) => ["--directory", dir] },
  { binary: "alacritty", args: (dir) => ["--working-directory", dir] },
];

/**
 * Splits a user-configured command into an executable plus static argv entries.
 * Quotes group a path with spaces, but NOTHING is expanded or executed by a
 * shell: `$(...)`, backticks, globs, and pipes stay literal characters.
 */
export function splitCommandLine(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const windows = platform === "win32";
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote !== null) {
      if (character === quote) {
        quote = null;
        continue;
      }
      // Windows paths keep their backslashes literally: only `"` groups.
      if (!windows && quote === '"' && character === "\\" && index + 1 < value.length) {
        index += 1;
        current += value[index]!;
        continue;
      }
      current += character;
      continue;
    }
    // Windows command lines only use `"` for grouping; `'` is a literal char.
    if (character === '"' || (!windows && character === "'")) {
      quote = character;
      started = true;
      continue;
    }
    if (!windows && character === "\\" && index + 1 < value.length) {
      index += 1;
      current += value[index]!;
      started = true;
      continue;
    }
    if (/\s/.test(character)) {
      if (started || current.length > 0) tokens.push(current);
      current = "";
      started = false;
      continue;
    }
    current += character;
    started = true;
  }
  if (quote !== null) {
    throw new ExternalLaunchError(
      value,
      `Command line has an unterminated ${quote} quote: ${value}`,
    );
  }
  if (started || current.length > 0) tokens.push(current);
  return tokens;
}

/** The direct executable + argv for one target on one platform. */
export function externalCommand(
  target: ExternalTarget,
  directory: string,
  context: ExternalCommandContext,
): ExternalCommand {
  return target === "editor"
    ? editorCommand(directory, context)
    : terminalCommand(directory, context);
}

function isExplicitPath(name: string, platform: NodeJS.Platform): boolean {
  return platform === "win32"
    ? /^[a-zA-Z]:[\\/]|^\\\\|^[\\/]/.test(name) || /[\\/]/.test(name)
    : name.includes("/");
}

function isWindowsExecutableName(candidate: string): boolean {
  const extension = path.extname(candidate).toLowerCase();
  return extension === ".exe" || extension === ".com";
}

/**
 * Verifies one concrete file and returns its canonical absolute path. A relative
 * result is never acceptable: the launcher must spawn a path whose identity was
 * checked under the Daemon's trusted cwd, not inside the worktree it opens.
 */
function canonicalExecutable(
  candidate: string,
  platform: NodeJS.Platform,
): string | null {
  try {
    if (!statSync(candidate).isFile()) return null;
    if (platform === "win32") {
      // Node's spawn with `shell: false` refuses .cmd/.bat shims (EINVAL).
      if (!isWindowsExecutableName(candidate)) return null;
    } else {
      accessSync(candidate, fsConstants.X_OK);
    }
    const real = realpathSync(candidate);
    return path.isAbsolute(real) ? real : null;
  } catch {
    return null;
  }
}

/**
 * Resolves an executable name to a verified canonical ABSOLUTE path. A plain
 * name goes through PATH; an explicit relative path is resolved against the
 * Daemon's cwd (never the worktree), and `.cmd`/`.bat` shims are refused on
 * Windows because they require a shell.
 */
function resolveConfigured(
  name: string,
  context: ExternalCommandContext,
): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new ExternalLaunchError(name, "An empty executable name cannot be launched.");
  }
  if (!isExplicitPath(trimmed, context.platform)) {
    const found = context.findExecutable(trimmed);
    if (found !== null) return verifyResolved(trimmed, found, context);
  }

  const absolute = path.resolve(context.cwd, trimmed);
  const canonical = canonicalExecutable(absolute, context.platform);
  if (canonical === null) {
    throw new ExternalLaunchError(trimmed, explainNotLaunchable(absolute, context.platform));
  }
  return canonical;
}

/** Verifies a path-lookup result is a canonical absolute executable. */
function verifyResolved(
  requested: string,
  found: string,
  context: ExternalCommandContext,
): string {
  if (!path.isAbsolute(found)) {
    throw new ExternalLaunchError(
      requested,
      `The executable lookup for "${requested}" returned the relative path "${found}". A launchable command must be an absolute path.`,
    );
  }
  const canonical = canonicalExecutable(found, context.platform);
  if (canonical === null) {
    throw new ExternalLaunchError(
      requested,
      explainNotLaunchable(found, context.platform),
    );
  }
  return canonical;
}

function explainNotLaunchable(
  candidate: string,
  platform: NodeJS.Platform,
): string {
  const extension = path.extname(candidate).toLowerCase();
  if (platform === "win32" && (extension === ".cmd" || extension === ".bat")) {
    return `${candidate} is a .cmd/.bat shim and cannot be spawned without a shell. Configure a directly executable .exe (for example the application's Code.exe) or KURO_EDITOR_APP.`;
  }
  if (platform === "win32") {
    return `${candidate} is not a directly executable Windows binary (.exe/.com).`;
  }
  return `${candidate} is not an executable file.`;
}

function editorCommand(
  directory: string,
  context: ExternalCommandContext,
): ExternalCommand {
  // An explicitly configured editor wins, and its flags are passed literally.
  for (const variable of ["KURO_EDITOR", "VISUAL", "EDITOR"]) {
    const configured = context.env[variable]?.trim();
    if (!configured) continue;
    const argv = splitCommandLine(configured, context.platform);
    const executable = resolveConfigured(argv[0] ?? "", context);
    return { command: executable, args: [...argv.slice(1), directory] };
  }

  // A configured macOS app bundle opens as a direct `open -a` invocation.
  if (context.platform === "darwin") {
    const app = context.env.KURO_EDITOR_APP?.trim();
    if (app) {
      const found = context.findExecutable("open");
      if (found === null) {
        throw new ExternalLaunchError(
          "open",
          "Cannot open the Integration worktree: the macOS `open` command was not found.",
        );
      }
      return {
        command: verifyResolved("open", found, context),
        args: ["-a", app, directory],
      };
    }
  }

  for (const candidate of EDITOR_CANDIDATES) {
    const found = context.findExecutable(candidate);
    if (found !== null) {
      return {
        command: verifyResolved(candidate, found, context),
        args: [directory],
      };
    }
  }

  throw new ExternalLaunchError(
    "editor",
    "No external editor was found. Set KURO_EDITOR (for example `code`) or install Code, Cursor, Zed, or Sublime Text; the Integration worktree path is shown beside the button so you can open it manually.",
  );
}

function terminalCommand(
  directory: string,
  context: ExternalCommandContext,
): ExternalCommand {
  const configured = context.env.KURO_TERMINAL?.trim();
  if (configured) {
    const argv = splitCommandLine(configured, context.platform);
    const executable = resolveConfigured(argv[0] ?? "", context);
    const basename = path.basename(executable).toLowerCase();
    const args =
      basename === "wt" || basename === "wt.exe"
        ? ["-d", directory]
        : [...argv.slice(1), directory];
    return { command: executable, args };
  }

  if (context.platform === "darwin") {
    const found = context.findExecutable("open");
    if (found === null) {
      throw new ExternalLaunchError(
        "open",
        "Cannot open a terminal: the macOS `open` command was not found.",
      );
    }
    return {
      command: verifyResolved("open", found, context),
      args: ["-a", "Terminal", directory],
    };
  }

  if (context.platform === "win32") {
    const found =
      context.findExecutable("wt.exe") ?? context.findExecutable("wt");
    if (found === null) {
      throw new ExternalLaunchError(
        "wt.exe",
        "Windows Terminal (wt.exe) was not found. Set KURO_TERMINAL to a terminal command that accepts the directory as its final argument.",
      );
    }
    return {
      command: verifyResolved("wt.exe", found, context),
      args: ["-d", directory],
    };
  }

  for (const terminal of LINUX_TERMINALS) {
    const found = context.findExecutable(terminal.binary);
    if (found !== null) {
      return {
        command: verifyResolved(terminal.binary, found, context),
        args: terminal.args(directory),
      };
    }
  }

  throw new ExternalLaunchError(
    "terminal",
    "No terminal was found. Set KURO_TERMINAL to a terminal command that accepts the directory as its final argument; the Integration worktree path is shown beside the button so you can open it manually.",
  );
}

/** Resolves an executable on PATH, honouring Windows PATHEXT-style suffixes. */
export function pathExecutableFinder(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): (name: string) => string | null {
  const isWindows = platform === "win32";
  const delimiter = isWindows ? ";" : ":";
  const pathValue = env.PATH ?? env.Path ?? "";
  const directories = pathValue.split(delimiter).filter((entry) => entry !== "");
  // .cmd/.bat are only runnable through a shell, which the launcher never uses.
  return (name) => {
    if (name.includes("/") || name.includes("\\")) {
      return canonicalExecutable(name, platform);
    }
    const lower = name.toLowerCase();
    const hasWindowsSuffix =
      lower.endsWith(".exe") || lower.endsWith(".com");
    // Never double-append: `Code.exe` is checked as-is, not as `Code.exe.exe`.
    const suffixes = isWindows
      ? hasWindowsSuffix
        ? [""]
        : [".exe", ".com"]
      : [""];
    for (const directory of directories) {
      for (const suffix of suffixes) {
        const candidate = path.resolve(directory, `${name}${suffix}`);
        const canonical = canonicalExecutable(candidate, platform);
        if (canonical !== null) return canonical;
      }
    }
    return null;
  };
}

/**
 * A detached, stdio-less launch: the Daemon never waits for the GUI application
 * and never reads its output, so a closing editor cannot hold a Mission open.
 * `shell: false` is explicit and the directory is always one argv element.
 */
export function createExternalLauncher(
  options: {
    spawn?: SpawnFunction;
    platform?: NodeJS.Platform;
    env?: Record<string, string | undefined>;
    /** The Daemon's trusted working directory (never the opened worktree). */
    cwd?: string;
    findExecutable?: (name: string) => string | null;
  } = {},
): ExternalLauncher {
  const spawn = options.spawn ?? (nodeSpawn as unknown as SpawnFunction);
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const findExecutable =
    options.findExecutable ?? pathExecutableFinder(env, platform);
  return {
    async open(target, directory) {
      const { command, args } = externalCommand(target, directory, {
        platform,
        env,
        cwd,
        findExecutable,
      });
      if (!path.isAbsolute(command)) {
        throw new ExternalLaunchError(
          command,
          `Refusing to spawn the non-absolute executable path "${command}".`,
        );
      }
      await new Promise<void>((resolve, reject) => {
        const child = spawn(command, args, {
          detached: true,
          stdio: "ignore",
          cwd: directory,
          shell: false,
        });
        child.once("error", (error) => {
          reject(
            new ExternalLaunchError(
              command,
              `Could not open the Integration worktree with ${command}: ${error.message}`,
            ),
          );
        });
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
    },
  };
}

/** The production launcher; tests always inject their own. */
export const defaultExternalLauncher: ExternalLauncher = createExternalLauncher();
