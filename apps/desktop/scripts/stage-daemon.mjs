#!/usr/bin/env node
/**
 * Stages a self-contained Daemon bundle for the packaged desktop app (ADR-0014).
 *
 * A packaged Electron app has no `apps/daemon` source tree, no workspace
 * `node_modules`, and no `@kuro/core` symlink. The shell therefore ships ONE
 * dependency-free ES module at `dist-electron/daemon/main.mjs`, bundled with
 * esbuild: the Electron Main process launches it with
 * `ELECTRON_RUN_AS_NODE=1`, so the app needs no separately installed Node.
 *
 * Wired into `pnpm build` (`pnpm stage:daemon`) and resolved by
 * `electron/supervisor.ts` at `path.join(__dirname, "daemon", "main.mjs")`.
 *
 *   node scripts/stage-daemon.mjs [--out <dir>]
 */
import {
  chmod,
  lstat,
  readFile,
  realpath,
  rm,
  writeFile,
  mkdir,
} from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const DESKTOP_DIR = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_DIR, "..", "..");
const ENTRY = path.join(REPO_ROOT, "apps", "daemon", "src", "main.ts");
const CONTROL_ENTRY = path.join(
  REPO_ROOT,
  "apps",
  "daemon",
  "src",
  "transport",
  "bin",
  "kuro-ctl.ts",
);

const outIndex = process.argv.indexOf("--out");
const defaultOutDir = path.join(DESKTOP_DIR, "dist-electron", "daemon");
const outDir =
  outIndex === -1
    ? defaultOutDir
    : path.resolve(process.argv[outIndex + 1] ?? "");

if (outIndex !== -1 && !process.argv[outIndex + 1]) {
  console.error("stage-daemon: --out requires a directory");
  process.exit(2);
}

// The destination is only ever WRITTEN TO (see below): it is never recursively
// deleted, so a mistyped `--out` cannot destroy unrelated files. These guards
// additionally refuse destinations that are never build output.
//
// Only EXACT system directories are refused. Their subdirectories are normal
// build locations — most importantly `os.tmpdir()`, which is `/tmp` on Linux CI
// (so `/tmp/kuro-daemon-bundle-*` must be allowed) and `/var/folders/...` on
// macOS.
const UNSAFE_SYSTEM_DIRS = new Set([
  "/tmp",
  "/var",
  "/etc",
  "/private/tmp",
  "/private/var",
  "/private/etc",
  "/usr",
  "/usr/local",
  "/opt",
  "/opt/homebrew",
  "/bin",
  "/sbin",
  "/System",
  "/Library",
  "/Applications",
  "/Users",
  "/home",
]);

const canonicalHomeDir = (() => {
  const home = process.env.HOME;
  if (!home || home.trim().length === 0) return null;
  try {
    return realpathSync(path.resolve(home));
  } catch {
    return path.resolve(home);
  }
})();

const unsafeOutDir = (candidate) => {
  const resolved = path.resolve(candidate);
  if (resolved === path.parse(resolved).root) return "a filesystem root";
  if (UNSAFE_SYSTEM_DIRS.has(resolved)) return "a shared system directory";
  if (canonicalHomeDir !== null && resolved === canonicalHomeDir) {
    return "the home directory";
  }
  if (resolved === REPO_ROOT || resolved === DESKTOP_DIR) return "a source directory";
  if (REPO_ROOT.startsWith(`${resolved}${path.sep}`)) {
    return "an ancestor of the repository";
  }
  return null;
};
// `--out` itself and every non-system existing ancestor must be a real
// directory, not a symlink: a symlinked destination or ancestor would let a
// write escape it or disguise the destination from the source-directory guard.
const OS_ROOT_SYMLINKS = new Set(["/tmp", "/var", "/etc"]);

async function resolveOutDir(candidate) {
  let resolved = path.resolve(candidate);
  // Check every existing component from root downward so a symlinked user
  // ancestor (e.g. `<tmp>/link/sub`) is rejected before any write.
  const parsed = path.parse(resolved);
  const parts = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let walk = parsed.root;
  for (const part of parts) {
    walk = path.join(walk, part);
    try {
      const stats = await lstat(walk);
      const isAllowedOsAncestor = walk !== resolved && OS_ROOT_SYMLINKS.has(walk);
      if (stats.isSymbolicLink() && !isAllowedOsAncestor) {
        const label = walk === resolved ? "into" : "through";
        throw new Error(
          `stage-daemon: refusing to stage ${label} symlink ${walk}. ` +
            `Point --out at a real directory.`,
        );
      }
    } catch (error) {
      if (error && error.code === "ENOENT") break;
      throw error;
    }
  }
  const missing = [];
  let current = resolved;
  for (;;) {
    try {
      const stats = await lstat(current);
      const isAllowedOsAncestor = current !== resolved && OS_ROOT_SYMLINKS.has(current);
      if (stats.isSymbolicLink() && !isAllowedOsAncestor) {
        const label = current === resolved ? "into" : "through";
        throw new Error(
          `stage-daemon: refusing to stage ${label} symlink ${current}. ` +
            `Point --out at a real directory.`,
        );
      }
      const real = await realpath(current);
      resolved = missing.length === 0 ? real : path.join(real, ...missing.reverse());
      break;
    } catch (error) {
      if (error && error.code === "ENOENT") {
        const parent = path.dirname(current);
        if (parent === current) break;
        missing.push(path.basename(current));
        current = parent;
        continue;
      }
      throw error;
    }
  }
  return resolved;
}

let canonicalOutDir;
try {
  canonicalOutDir = await resolveOutDir(outDir);
} catch (error) {
  // A refused destination is an operator error, not a crash: report it and exit
  // with the documented usage code instead of a stack trace.
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
const unsafeOutDirValue = unsafeOutDir(canonicalOutDir);
const unsafe = unsafeOutDirValue;
if (unsafe !== null) {
  console.error(
    `stage-daemon: refusing to stage into ${unsafe}: ${outDir}\n` +
      `Pass --out <path> naming a dedicated directory (for example ${defaultOutDir}).`,
  );
  process.exit(2);
}

// Create the directory if needed, but NEVER delete it: an unrelated file that
// already lives there (a developer's notes, another project's output) must
// survive. Only the exact files this script owns are written/replaced below,
// always targeting `canonicalOutDir`.
await mkdir(canonicalOutDir, { recursive: true });

// The staged file set. Anything not listed here is left untouched; each listed
// file is replaced only after this script has PROVEN it owns it, so a mistyped
// `--out` pointing at another project can never overwrite that project's
// `package.json` or `main.mjs`.
const STAGED_FILES = [
  "main.mjs",
  "package.json",
  ".gitkeep",
  path.join("transport", "bin", "kuro-ctl"),
  path.join("transport", "bin", "kuro-ctl.mjs"),
  path.join("transport", "bin", "kuro-ctl.cmd"),
];
const BANNER = "// Generated by apps/desktop/scripts/stage-daemon.mjs";
const STAGED_PACKAGE_NAME = "kuro-daemon-bundle";
/** Marks a `package.json` as written by this script. */
const STAGED_MARKER = "kuroStaged";

/**
 * Throws unless the existing file at `target` is provably ours.
 *
 * Checked BEFORE anything is written, so a refusal leaves the destination
 * byte-for-byte untouched.
 */
async function assertOwnedOrAbsent(target, isOwned) {
  let stats;
  try {
    stats = await lstat(target);
  } catch (error) {
    if (error && error.code === "ENOENT") return;
    throw error;
  }
  // `lstat` (not `stat`): a symlink must be refused, never followed. Otherwise a
  // `--out` directory could redirect a write to a file outside itself.
  if (stats.isSymbolicLink()) {
    throw new Error(
      `stage-daemon: refusing to overwrite symlink ${target}. ` +
        `Remove it, or point --out at a dedicated staging directory.`,
    );
  }
  let existing;
  try {
    existing = await readFile(target, "utf8");
  } catch (error) {
    throw error;
  }
  if (!isOwned(existing)) {
    throw new Error(
      `stage-daemon: refusing to overwrite a foreign ${target}. ` +
        `Remove it, or point --out at a dedicated staging directory.`,
    );
  }
}

const ownsPackageJson = (text) => {
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object") return false;
    if (parsed.name !== STAGED_PACKAGE_NAME) return false;
    if (parsed[STAGED_MARKER] === true) return true;
    // A bundle staged before the marker existed has EXACTLY this shape. Accepting
    // that one legacy document keeps an upgrade from needing a manual delete,
    // while any other key makes it somebody else's file.
    return (
      Object.keys(parsed).sort().join(",") === "name,private,type" &&
      parsed.private === true &&
      parsed.type === "module"
    );
  } catch {
    return false;
  }
};
const ownsBundle = (text) => text.startsWith(BANNER);
/** The `kuro-ctl` bundle keeps its source shebang ABOVE the provenance banner. */
const ownsControlBundle = (text) => {
  const body = text.startsWith("#!")
    ? text.slice(text.indexOf("\n") + 1)
    : text;
  return body.startsWith(BANNER);
};

// Ownership is verified for EVERY file this script is about to write, before the
// first write happens. `.gitkeep` is included: a non-empty marker that is not ours
// means the destination belongs to something else.
await assertOwnedOrAbsent(path.join(canonicalOutDir, "package.json"), ownsPackageJson);
await assertOwnedOrAbsent(path.join(canonicalOutDir, "main.mjs"), ownsBundle);
await assertOwnedOrAbsent(
  path.join(canonicalOutDir, ".gitkeep"),
  (text) =>
    text.trim().length === 0 || text.startsWith("# Generated by `pnpm stage:daemon`"),
);

// The `kuro-ctl` launchers are staged beside the main bundle so a Harness can
// reach the control plane in a packaged app, where no workspace source tree or
// system Node exists. Each is owned by this script and proven before writing.
const controlBinDir = path.join(canonicalOutDir, "transport", "bin");
const POSIX_LAUNCHER = `#!/bin/sh
# Generated by apps/desktop/scripts/stage-daemon.mjs — do not edit.
ELECTRON_RUN_AS_NODE=1 exec "\${KURO_NODE_EXEC:-node}" "$(dirname "$0")/kuro-ctl.mjs" "$@"
`;
const WINDOWS_LAUNCHER = `@echo off
rem Generated by apps/desktop/scripts/stage-daemon.mjs — do not edit.
setlocal
set "ELECTRON_RUN_AS_NODE=1"
if not defined KURO_NODE_EXEC set "KURO_NODE_EXEC=node"
"%KURO_NODE_EXEC%" "%~dp0kuro-ctl.mjs" %*
`;
const ownsLauncher = (text) =>
  text.startsWith("#!/bin/sh") || text.startsWith("@echo off");
await assertOwnedOrAbsent(path.join(controlBinDir, "kuro-ctl"), ownsLauncher);
await assertOwnedOrAbsent(
  path.join(controlBinDir, "kuro-ctl.mjs"),
  ownsControlBundle,
);
await assertOwnedOrAbsent(
  path.join(controlBinDir, "kuro-ctl.cmd"),
  ownsLauncher,
);
await mkdir(controlBinDir, { recursive: true });

await build({
  entryPoints: [ENTRY],
  outfile: path.join(canonicalOutDir, "main.mjs"),
  bundle: true,
  // `platform: "node"` leaves Node builtins (`node:sqlite`, `node:fs`, …)
  // external and inlines every third-party dependency plus `@kuro/core`.
  platform: "node",
  format: "esm",
  target: "node22",
  // The Daemon is a CLI process, not a library: minification only makes a
  // production stack trace harder to read.
  minify: false,
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning",
  banner: {
    js: [
      "// Generated by apps/desktop/scripts/stage-daemon.mjs — do not edit.",
      // A few CommonJS dependencies (`yaml`, `gray-matter`) reach for
      // `require("process")` dynamically. In an ESM bundle there is no ambient
      // `require`, so give esbuild's interop shim a real one bound to this
      // module. Without it the packaged bundle crashes on boot.
      "import { createRequire as __kuroCreateRequire } from 'node:module';",
      "const require = __kuroCreateRequire(import.meta.url);",
    ].join("\n"),
  },
});

await build({
  entryPoints: [CONTROL_ENTRY],
  outfile: path.join(controlBinDir, "kuro-ctl.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  minify: false,
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning",
  banner: {
    js: [
      "// Generated by apps/desktop/scripts/stage-daemon.mjs — do not edit.",
      "import { createRequire as __kuroCreateRequire } from 'node:module';",
      "const require = __kuroCreateRequire(import.meta.url);",
    ].join("\n"),
  },
});

await writeFile(path.join(controlBinDir, "kuro-ctl"), POSIX_LAUNCHER, {
  encoding: "utf8",
  mode: 0o755,
});
await chmod(path.join(controlBinDir, "kuro-ctl"), 0o755);
await writeFile(path.join(controlBinDir, "kuro-ctl.cmd"), WINDOWS_LAUNCHER, "utf8");

// The staging directory must exist even when only the placeholder is present, so
// keep the marker file in sync with what this script owns.
await writeFile(
  path.join(canonicalOutDir, ".gitkeep"),
  [
    "# Generated by `pnpm stage:daemon`.",
    "",
    "The bundled Daemon (`main.mjs` + `package.json`) is a build artifact and is not",
    "committed; this directory exists so the Electron shell always finds its sidecar.",
    "",
  ].join("\n"),
  "utf8",
);

// A `package.json` next to the bundle pins it to ESM regardless of how Node
// resolves the surrounding directory.
await writeFile(
  path.join(canonicalOutDir, "package.json"),
  `${JSON.stringify(
    {
      name: STAGED_PACKAGE_NAME,
      private: true,
      type: "module",
      // Provenance marker: a later staging run refuses to overwrite a
      // `package.json` that this script did not write.
      [STAGED_MARKER]: true,
    },
    null,
    2,
  )}\n`,
  "utf8",
);

// Only the files this script owns are reclaimed when a previous run used an
// older layout (`main.js`); everything else in the directory is preserved, and a
// `main.js` that is not one of our bundles is left alone.
try {
  const previous = await readFile(path.join(canonicalOutDir, "main.js"), "utf8");
  if (previous.startsWith(BANNER)) await rm(path.join(canonicalOutDir, "main.js"));
} catch {
  // No previous bundle in the old layout: nothing to reclaim.
}
for (const name of STAGED_FILES) {
  console.log(`stage-daemon: wrote ${path.join(canonicalOutDir, name)}`);
}
