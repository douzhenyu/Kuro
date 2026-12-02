#!/usr/bin/env node
/**
 * Stages a self-contained Daemon bundle for the packaged desktop app (ADR-0014).
 *
 * A built `.app` has no `apps/daemon` source tree, no workspace `node_modules`,
 * and no `@kuro/core` symlink. The shell therefore ships ONE dependency-free ES
 * module under `src-tauri/resources/daemon/main.mjs`, bundled with esbuild:
 * `node <resource>/daemon/main.mjs` boots the real Daemon with zero imports from
 * the workspace.
 *
 * Wired into `tauri.conf.json`'s `beforeBuildCommand` (`pnpm build:tauri`) and
 * mapped into the app bundle by `bundle.resources`.
 *
 *   node scripts/stage-daemon.mjs [--out <dir>]
 */
import { lstat, readFile, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";

const DESKTOP_DIR = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_DIR, "..", "..");
const ENTRY = path.join(REPO_ROOT, "apps", "daemon", "src", "main.ts");

const outIndex = process.argv.indexOf("--out");
const defaultOutDir = path.join(DESKTOP_DIR, "src-tauri", "resources", "daemon");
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
// additionally refuse the obviously wrong destinations up front.
const UNSAFE_SYSTEM_DIRS = new Set([
  "/tmp",
  "/var",
  "/etc",
  "/private/tmp",
  "/private/var",
  "/private/etc",
]);

const unsafeOutDir = (candidate) => {
  const resolved = path.resolve(candidate);
  if (resolved === path.parse(resolved).root) return "a filesystem root";
  if (UNSAFE_SYSTEM_DIRS.has(resolved)) return "a shared system directory";
  if (resolved === REPO_ROOT || resolved === DESKTOP_DIR) return "a source directory";
  if (path.resolve(REPO_ROOT) === resolved) return "a source directory";
  if (REPO_ROOT.startsWith(`${resolved}${path.sep}`)) {
    return "an ancestor of the repository";
  }
  if (resolved.split(path.sep).filter(Boolean).length < 2) {
    return "a top-level directory";
  }
  // System directories are never a build-output location. Checked on BOTH the
  // canonical and the raw path so `/tmp` and `/private/tmp` are refused on Linux
  // as well as macOS (where one is a symlink to the other).
  const systemRoots = [
    "/tmp",
    "/private/tmp",
    "/var/folders",
    "/private/var/folders",
    "/var",
    "/private/var",
    "/usr",
    "/etc",
    "/private/etc",
    "/bin",
    "/sbin",
    "/opt",
    "/System",
    "/Library",
    "/Applications",
  ];
  // The OS temp root (`/var/folders/...` on macOS, `/tmp` elsewhere) is a normal
  // place for a test or a build to stage into, so it is exempt; the bare roots
  // and everything else under the system dirs are not.
  const isTempArea =
    resolved.startsWith("/private/var/folders/") ||
    resolved.startsWith("/var/folders/");
  for (const systemRoot of isTempArea ? [] : systemRoots) {
    if (
      resolved === systemRoot ||
      resolved.startsWith(`${systemRoot}${path.sep}`) ||
      path.resolve(candidate) === systemRoot ||
      path.resolve(candidate).startsWith(`${systemRoot}${path.sep}`)
    ) {
      return "a system directory";
    }
  }
  if (process.env.HOME !== undefined) {
    const home = path.resolve(process.env.HOME);
    if (resolved === home) return "the home directory";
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

const canonicalOutDir = await resolveOutDir(outDir);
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
const STAGED_FILES = ["main.mjs", "package.json", ".gitkeep"];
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

// The resource directory must exist for `tauri-build` even when only the
// committed placeholder is present, so keep the marker file in sync.
await writeFile(
  path.join(canonicalOutDir, ".gitkeep"),
  [
    "# Generated by `pnpm stage:daemon`.",
    "",
    "The bundled Daemon (`main.mjs` + `package.json`) is a build artifact and is not",
    "committed; this directory exists so the Tauri resource mapping is always valid.",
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
