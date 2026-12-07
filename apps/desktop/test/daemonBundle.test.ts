import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  makeTempDir,
  removeDir,
  waitFor,
} from "../../daemon/test/helpers.ts";

/**
 * The packaged Daemon bundle (ADR-0014).
 *
 * A packaged Electron app has no `apps/daemon` source tree and no workspace
 * `node_modules`, so the shell ships ONE dependency-free ES module at
 * `dist-electron/daemon/main.mjs`, launched with `ELECTRON_RUN_AS_NODE=1`. This
 * test stages that exact bundle with the exact script `pnpm build` runs, boots
 * it with Node, and talks to its real HTTP API — if the bundle is ever missing a
 * dependency, or the shell would have nothing to launch, this fails instead of
 * shipping a broken desktop app.
 */

const DESKTOP_DIR = path.resolve(import.meta.dirname, "..");
const STAGE_SCRIPT = path.join(DESKTOP_DIR, "scripts", "stage-daemon.mjs");

test("the default staging destination is the Electron sidecar directory", () => {
  const source = readFileSync(STAGE_SCRIPT, "utf8");
  assert.match(
    source,
    /const defaultOutDir = path\.join\(DESKTOP_DIR, "dist-electron", "daemon"\);/,
  );
  // Nothing in the staging script may still point at the removed Tauri shell.
  assert.doesNotMatch(source, /src-tauri/);
});

interface StagedBundle {
  directory: string;
  entry: string;
}

/** `env` with every inherited `KURO_*` runtime override removed. */
function withoutKuroEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...env };
  for (const name of Object.keys(sanitized)) {
    if (name.startsWith("KURO_")) delete sanitized[name];
  }
  return sanitized;
}

async function stageBundle(root: string): Promise<StagedBundle> {
  const directory = path.join(root, "daemon");
  const child = spawn(process.execPath, [STAGE_SCRIPT, "--out", directory], {
    cwd: DESKTOP_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, `staging the Daemon bundle failed: ${stderr}`);
  return { directory, entry: path.join(directory, "main.mjs") };
}

test("the staged Daemon bundle is self-contained and boots a real Daemon", async (t) => {
  const root = await makeTempDir("kuro-daemon-bundle");
  let child: ReturnType<typeof spawn> | null = null;
  t.after(async () => {
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit").catch(() => undefined);
    }
    await removeDir(root);
  });

  const bundle = await stageBundle(root);
  // Staging only ever writes its own files: an unrelated sibling in the
  // destination directory is preserved, and the directory is never deleted.
  const sibling = path.join(bundle.directory, "unrelated.txt");
  const staging = spawn(process.execPath, [STAGE_SCRIPT, "--out", bundle.directory], {
    cwd: DESKTOP_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });
  await writeFile(sibling, "keep me\n", "utf8");
  const [restageCode] = await once(staging, "exit");
  assert.equal(restageCode, 0, "restaging into an existing directory must succeed");
  assert.equal(
    await readFile(sibling, "utf8"),
    "keep me\n",
    "staging must not delete unrelated files in its destination",
  );

  // A destination owned by ANOTHER project is refused outright: neither its
  // `package.json` nor its `main.mjs` may be overwritten.
  const foreign = path.join(root, "foreign-project");
  await mkdir(foreign, { recursive: true });
  const foreignPackage = path.join(foreign, "package.json");
  const foreignBundle = path.join(foreign, "main.mjs");
  await writeFile(
    foreignPackage,
    `${JSON.stringify({ name: "someones-app", private: true }, null, 2)}\n`,
    "utf8",
  );
  await writeFile(foreignBundle, "// -- this is another project's entry --\n", "utf8");

  const refused = spawn(process.execPath, [STAGE_SCRIPT, "--out", foreign], {
    cwd: DESKTOP_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let refusedStderr = "";
  refused.stderr?.on("data", (chunk: Buffer | string) => {
    refusedStderr += chunk.toString();
  });
  const [refusedCode] = await once(refused, "exit");
  assert.notEqual(refusedCode, 0, "a foreign destination must be refused");
  assert.match(refusedStderr, /refusing to overwrite a foreign/);
  assert.match(await readFile(foreignPackage, "utf8"), /someones-app/);
  assert.equal(
    await readFile(foreignBundle, "utf8"),
    "// -- this is another project's entry --\n",
  );

  // A non-empty `.gitkeep` that is not ours is refused too, and stays identical.
  const markerDir = path.join(root, "foreign-marker");
  await mkdir(markerDir, { recursive: true });
  const foreignMarker = path.join(markerDir, ".gitkeep");
  await writeFile(foreignMarker, "another project\n", "utf8");
  const markerRun = spawn(process.execPath, [STAGE_SCRIPT, "--out", markerDir], {
    cwd: DESKTOP_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let markerStderr = "";
  markerRun.stderr?.on("data", (chunk: Buffer | string) => {
    markerStderr += chunk.toString();
  });
  const [markerCode] = await once(markerRun, "exit");
  assert.notEqual(markerCode, 0, "a foreign .gitkeep must be refused");
  assert.match(markerStderr, /refusing to overwrite a foreign/);
  assert.equal(await readFile(foreignMarker, "utf8"), "another project\n");

  // A symlink target is refused (never followed), so staging cannot be tricked
  // into writing outside `--out`.
  const linkDir = path.join(root, "symlinked");
  await mkdir(linkDir, { recursive: true });
  const outside = path.join(root, "outside-main.js");
  await writeFile(outside, "// outside the staging directory\n", "utf8");
  await (await import("node:fs/promises")).symlink(
    outside,
    path.join(linkDir, "main.mjs"),
  );
  const linkRun = spawn(process.execPath, [STAGE_SCRIPT, "--out", linkDir], {
    cwd: DESKTOP_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let linkStderr = "";
  linkRun.stderr?.on("data", (chunk: Buffer | string) => {
    linkStderr += chunk.toString();
  });
  const [linkCode] = await once(linkRun, "exit");
  assert.notEqual(linkCode, 0, "a symlinked target must be refused");
  assert.match(linkStderr, /refusing to overwrite symlink/);
  assert.equal(await readFile(outside, "utf8"), "// outside the staging directory\n");

  // A SYMLINKED `--out` is refused before anything is written through it.
  const realTarget = path.join(root, "real-target");
  const linkOut = path.join(root, "symlinked-out");
  await mkdir(realTarget, { recursive: true });
  await (await import("node:fs/promises")).symlink(realTarget, linkOut);
  const outLinkRun = spawn(process.execPath, [STAGE_SCRIPT, "--out", linkOut], {
    cwd: DESKTOP_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let outLinkStderr = "";
  outLinkRun.stderr?.on("data", (chunk: Buffer | string) => {
    outLinkStderr += chunk.toString();
  });
  const [outLinkCode] = await once(outLinkRun, "exit");
  assert.notEqual(outLinkCode, 0, "a symlinked --out must be refused");
  assert.match(outLinkStderr, /refusing to stage into symlink/);
  assert.deepEqual(await (await import("node:fs/promises")).readdir(realTarget), []);

  // A SYMLINKED ANCESTOR of `--out` is also refused before any write occurs.
  const nestedViaSymlink = path.join(linkOut, "nested-stage");
  await mkdir(path.join(realTarget, "nested-stage"), { recursive: true });
  const ancestorLinkRun = spawn(
    process.execPath,
    [STAGE_SCRIPT, "--out", nestedViaSymlink],
    {
      cwd: DESKTOP_DIR,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let ancestorLinkStderr = "";
  ancestorLinkRun.stderr?.on("data", (chunk: Buffer | string) => {
    ancestorLinkStderr += chunk.toString();
  });
  const [ancestorLinkCode] = await once(ancestorLinkRun, "exit");
  assert.notEqual(ancestorLinkCode, 0, "a symlinked ancestor of --out must be refused");
  assert.match(ancestorLinkStderr, /refusing to stage through symlink/);
  assert.deepEqual(
    await (await import("node:fs/promises")).readdir(path.join(realTarget, "nested-stage")),
    [],
  );

  // Direct `--out /tmp` and its canonical `/private/tmp` must both be refused.
  for (const forbiddenSystemDir of ["/tmp", "/private/tmp"]) {
    const tmpRootRun = spawn(process.execPath, [STAGE_SCRIPT, "--out", forbiddenSystemDir], {
      cwd: DESKTOP_DIR,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let tmpRootStderr = "";
    tmpRootRun.stderr?.on("data", (chunk: Buffer | string) => {
      tmpRootStderr += chunk.toString();
    });
    const [tmpRootCode] = await once(tmpRootRun, "exit");
    assert.notEqual(tmpRootCode, 0, `--out ${forbiddenSystemDir} itself must be refused`);
    assert.match(tmpRootStderr, /refusing to stage/);
  }

  // Self-contained: no import of the workspace packages or source tree survives
  // bundling, so the app needs nothing but the one file.
  const source = await readFile(bundle.entry, "utf8");
  // Only Node builtins may remain as top-level module imports; the workspace
  // packages and the source tree must be inlined, not referenced.
  assert.equal(
    /^import\s[^;]*from\s+["'](?!node:)/m.test(source),
    false,
    "the bundle must not import a workspace or third-party module by name",
  );
  assert.equal(/require\(\s*["'](?:@kuro\/|\.\.\/)/.test(source), false);
  assert.match(source, /createRequire/, "CommonJS interop must be wired in");
  assert.ok(
    (await stat(bundle.entry)).size > 100_000,
    "the bundle must contain the Daemon, not a stub",
  );
  // The wrapper pins the file to ESM regardless of its directory.
  assert.match(
    await readFile(path.join(bundle.directory, "package.json"), "utf8"),
    /"type":\s*"module"/,
  );

  const readyFile = path.join(root, "ready.json");
  child = spawn(
    process.execPath,
    // The exact supervision flags `electron/supervisor.ts` uses; closing the
    // parent pipe is what stops this Daemon.
    [bundle.entry, "--exit-on-stdin-eof", "--ready-file", readyFile],
    {
    // A piped stdin is held open for the run: it is the shell's liveness signal,
    // and closing it is how this test shuts the Daemon down at the end.
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        // Never inherit a host KURO_* runtime override: a live
        // KURO_CONTROL_TOKEN_FILE / KURO_STATE_DB would point this throwaway
        // Daemon at state that is not its own.
        ...withoutKuroEnv(process.env),
        KURO_HOME_REPO: path.join(root, "kuro-home"),
        KURO_STATE_DB: path.join(root, ".kuro", "state.db"),
        KURO_EXTERNAL_SKILLS_DIRS: path.join(root, "external-skills"),
        KURO_PORT: "0",
        // The bundle must boot without probing the host PATH in this test.
        KURO_HARNESS_DISCOVERY: "none",
      },
    },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  const exited = once(child, "exit");

  const handshake = await waitFor(
    async () => {
      try {
        const parsed = JSON.parse(await readFile(readyFile, "utf8")) as {
          version: number;
          url: string;
          pid: number;
        };
        return parsed.version === 1 ? parsed : null;
      } catch {
        return null;
      }
    },
    {
      label: `the staged Daemon bundle to boot (${stderr})`,
      timeoutMs: 30_000,
    },
  );
  assert.match(handshake.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(handshake.pid, child.pid);

  const health = await fetch(`${handshake.url}/health`);
  assert.equal(health.status, 200);
  const body = (await health.json()) as { status: string; stateDbPath: string };
  assert.equal(body.status, "ok");
  assert.equal(body.stateDbPath, path.join(root, ".kuro", "state.db"));

  // Closing the parent pipe is the same signal the Electron shell gives on quit.
  child.stdin?.end();
  const [code] = await exited;
  assert.equal(code, 0, `the bundled Daemon must stop cleanly: ${stderr}`);
  await assert.rejects(stat(readyFile), "the handshake is retracted on shutdown");
  await assert.rejects(
    stat(path.join(root, ".kuro", "control.token")),
    "the control token never outlives the Daemon",
  );
});

test("staging also ships an executable kuro-ctl launcher that runs from a bare PATH", async (t) => {
  const root = await makeTempDir("kuro-ctl-bundle");
  t.after(async () => {
    await removeDir(root);
  });
  const directory = path.join(root, "daemon");
  const staging = spawn(process.execPath, [STAGE_SCRIPT, "--out", directory], {
    cwd: DESKTOP_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  staging.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  const [code] = await once(staging, "exit");
  assert.equal(code, 0, `staging the kuro-ctl sidecar failed: ${stderr}`);

  const binDir = path.join(directory, "transport", "bin");
  const posixLauncher = path.join(binDir, "kuro-ctl");
  const bundle = path.join(binDir, "kuro-ctl.mjs");
  const windowsLauncher = path.join(binDir, "kuro-ctl.cmd");

  assert.equal((await stat(bundle)).isFile(), true);
  assert.equal((await stat(windowsLauncher)).isFile(), true);
  const launcherStats = await stat(posixLauncher);
  assert.equal(launcherStats.isFile(), true);
  // `0o755`: a Harness can execute the launcher without a shell indirection.
  assert.equal(launcherStats.mode & 0o111, 0o111);

  assert.match(await readFile(posixLauncher, "utf8"), /^#!\/bin\/sh/);
  const controlSource = await readFile(bundle, "utf8");
  assert.match(controlSource, /^#!\/usr\/bin\/env node/);
  assert.match(
    controlSource,
    /Generated by apps\/desktop\/scripts\/stage-daemon\.mjs/,
    "the staged control bundle carries its provenance banner",
  );
  assert.equal(
    /^import\s[^;]*from\s+["'](?!node:)/m.test(controlSource),
    false,
    "kuro-ctl must not import a workspace or third-party module by name",
  );
  assert.match(
    await readFile(windowsLauncher, "utf8"),
    /set "ELECTRON_RUN_AS_NODE=1"/,
  );

  if (process.platform === "win32") return;
  // Execute the real launcher with the packaged runtime and a deliberately
  // minimal PATH: no system Node is reachable, so this only works if
  // `KURO_NODE_EXEC` is honored.
  const run = spawn(posixLauncher, ["--help"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      KURO_NODE_EXEC: process.execPath,
      PATH: "/usr/bin:/bin",
    },
  });
  let stdout = "";
  let runStderr = "";
  run.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += chunk.toString();
  });
  run.stderr?.on("data", (chunk: Buffer | string) => {
    runStderr += chunk.toString();
  });
  const [runCode] = await once(run, "exit");
  assert.equal(runCode, 0, `kuro-ctl --help failed: ${runStderr}`);
  assert.match(stdout, /kuro-ctl — Kuro control plane/);
});
