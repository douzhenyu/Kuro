import { accessSync, constants as fsConstants } from "node:fs";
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
  /** Resolves an executable on PATH (or an absolute path); null when absent. */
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
export function splitCommandLine(value: string): string[] {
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
      if (character === "\\" && quote === '"' && index + 1 < value.length) {
        index += 1;
        current += value[index]!;
        continue;
      }
      current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    if (character === "\\" && index + 1 < value.length) {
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

/** Resolves a configured command name, trying the Windows .exe spelling too. */
function resolveConfigured(
  name: string,
  context: ExternalCommandContext,
): string | null {
  const direct = context.findExecutable(name);
  if (direct !== null) return direct;
  if (context.platform === "win32" && !name.toLowerCase().endsWith(".exe")) {
    return context.findExecutable(`${name}.exe`);
  }
  return null;
}

function editorCommand(
  directory: string,
  context: ExternalCommandContext,
): ExternalCommand {
  // An explicitly configured editor wins, and its flags are passed literally.
  for (const variable of ["KURO_EDITOR", "VISUAL", "EDITOR"]) {
    const configured = context.env[variable]?.trim();
    if (!configured) continue;
    const argv = splitCommandLine(configured);
    const executable = resolveConfigured(argv[0] ?? "", context);
    if (executable === null) {
      throw new ExternalLaunchError(
        argv[0] ?? configured,
        `${variable} names ${argv[0] ?? configured}, which is not executable on PATH. Set ${variable} to an installed editor command.`,
      );
    }
    return { command: executable, args: [...argv.slice(1), directory] };
  }

  // A configured macOS app bundle opens as a direct `open -a` invocation.
  if (context.platform === "darwin") {
    const app = context.env.KURO_EDITOR_APP?.trim();
    if (app) {
      const open = context.findExecutable("open");
      if (open === null) {
        throw new ExternalLaunchError(
          "open",
          "Cannot open the Integration worktree: the macOS `open` command was not found.",
        );
      }
      return { command: open, args: ["-a", app, directory] };
    }
  }

  for (const candidate of EDITOR_CANDIDATES) {
    const executable = context.findExecutable(candidate);
    if (executable !== null) {
      return { command: executable, args: [directory] };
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
    const argv = splitCommandLine(configured);
    const executable = resolveConfigured(argv[0] ?? "", context);
    if (executable === null) {
      throw new ExternalLaunchError(
        argv[0] ?? configured,
        `KURO_TERMINAL names ${argv[0] ?? configured}, which is not executable on PATH.`,
      );
    }
    const basename = path.basename(executable).toLowerCase();
    const args =
      basename === "wt" || basename === "wt.exe"
        ? ["-d", directory]
        : [...argv.slice(1), directory];
    return { command: executable, args };
  }

  if (context.platform === "darwin") {
    const open = context.findExecutable("open");
    if (open === null) {
      throw new ExternalLaunchError(
        "open",
        "Cannot open a terminal: the macOS `open` command was not found.",
      );
    }
    return { command: open, args: ["-a", "Terminal", directory] };
  }

  if (context.platform === "win32") {
    const wt = context.findExecutable("wt.exe") ?? context.findExecutable("wt");
    if (wt === null) {
      throw new ExternalLaunchError(
        "wt.exe",
        "Windows Terminal (wt.exe) was not found. Set KURO_TERMINAL to a terminal command that accepts the directory as its final argument.",
      );
    }
    return { command: wt, args: ["-d", directory] };
  }

  for (const terminal of LINUX_TERMINALS) {
    const executable = context.findExecutable(terminal.binary);
    if (executable !== null) {
      return { command: executable, args: terminal.args(directory) };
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
  const suffixes = isWindows ? [".exe", ".cmd", ".bat", ""] : [""];
  return (name) => {
    if (name.includes("/") || name.includes("\\")) {
      return isExecutable(name) ? name : null;
    }
    for (const directory of directories) {
      for (const suffix of suffixes) {
        const candidate = path.join(directory, `${name}${suffix}`);
        if (isExecutable(candidate)) return candidate;
      }
    }
    return null;
  };
}

function isExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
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
    findExecutable?: (name: string) => string | null;
  } = {},
): ExternalLauncher {
  const spawn = options.spawn ?? (nodeSpawn as unknown as SpawnFunction);
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const findExecutable =
    options.findExecutable ?? pathExecutableFinder(env, platform);
  return {
    async open(target, directory) {
      const { command, args } = externalCommand(target, directory, {
        platform,
        env,
        findExecutable,
      });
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
