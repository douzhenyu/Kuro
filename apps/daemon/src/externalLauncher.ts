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
  },
) => {
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "spawn", listener: () => void): unknown;
  unref(): void;
};

export class ExternalLaunchError extends Error {
  readonly command: string;

  constructor(command: string, message: string) {
    super(`Could not open the worktree with ${command}: ${message}`);
    this.name = "ExternalLaunchError";
    this.command = command;
  }
}

/**
 * The command each platform uses to present a directory in an editor or a
 * terminal. Never a shell string: the directory is an argument, so a path with
 * spaces or shell metacharacters cannot become part of a command line.
 */
export function externalCommand(
  target: ExternalTarget,
  directory: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === "darwin") {
    return target === "editor"
      ? { command: "open", args: [directory] }
      : { command: "open", args: ["-a", "Terminal", directory] };
  }
  if (platform === "win32") {
    return target === "editor"
      ? { command: "cmd", args: ["/c", "start", "", directory] }
      : {
          command: "cmd",
          args: ["/c", "start", "", "cmd", "/k", "cd", "/d", directory],
        };
  }
  return target === "editor"
    ? { command: "xdg-open", args: [directory] }
    : { command: "x-terminal-emulator", args: [`--working-directory=${directory}`] };
}

/**
 * A detached, stdio-less launch: the Daemon never waits for the GUI application
 * and never reads its output, so a closing editor cannot hold a Mission open.
 */
export function createExternalLauncher(
  options: {
    spawn?: SpawnFunction;
    platform?: NodeJS.Platform;
  } = {},
): ExternalLauncher {
  const spawn = options.spawn ?? (nodeSpawn as unknown as SpawnFunction);
  const platform = options.platform ?? process.platform;
  return {
    async open(target, directory) {
      const { command, args } = externalCommand(target, directory, platform);
      await new Promise<void>((resolve, reject) => {
        const child = spawn(command, args, {
          detached: true,
          stdio: "ignore",
          cwd: directory,
        });
        child.once("error", (error) => {
          reject(new ExternalLaunchError(command, error.message));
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
