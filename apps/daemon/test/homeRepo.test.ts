import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import test from "node:test";
import { createDaemon, RuntimeStoreIsolationError } from "../src/daemon.ts";
import { gitEnvironment } from "../src/git.ts";
import { FakeHarnessAdapter } from "../src/harness/fakeAdapter.ts";
import {
  HomeRepo,
  HomeRepoForeignRepositoryError,
  HomeRepoNestedInRepositoryError,
  HomeRepoSymlinkEscapeError,
  ProjectPathConflictError,
} from "../src/homeRepo.ts";
import { KURO_HOME_MARKER_PATH, starterFiles } from "../src/starter.ts";
import { canonicalPath } from "../src/paths.ts";
import {
  gitCommit,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  repositoryFingerprint,
  runGit,
} from "./helpers.ts";

const fakeAdapters = (): FakeHarnessAdapter[] => [new FakeHarnessAdapter()];

/** Suffix `writeHomeRepoFile()` gives the temp file an atomic write renames. */
const TEMP_SUFFIX = ".kuro-tmp";

/**
 * Leaves a registered Project's documents on disk but outside Git, exactly as a
 * crash between the binding writes and their commit would.
 */
async function simulateCrashedRegistration(
  homeRepoPath: string,
  projectRelativePath: string,
  squadRelativePath: string,
  options: { keepSquad: boolean },
): Promise<void> {
  await runGit(homeRepoPath, [
    "rm",
    "--cached",
    "--",
    projectRelativePath,
    squadRelativePath,
  ]);
  await gitCommit(
    homeRepoPath,
    "test: simulate a crash before the registration commit",
  );
  if (!options.keepSquad) {
    await rm(path.join(homeRepoPath, squadRelativePath));
  }
}

test("gitEnvironment isolates config overrides, user/system config, hooks, and locale", () => {
  const env = gitEnvironment({
    PATH: "/usr/local/bin:/usr/bin",
    LC_ALL: "de_DE.UTF-8",
    LANG: "de_DE.UTF-8",
    GIT_CONFIG_PARAMETERS: "'core.hooksPath=/tmp/evil-hooks'",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/tmp/evil-hooks",
    GIT_CONFIG_GLOBAL: "/tmp/evil-global-config",
    GIT_CONFIG_SYSTEM: "/tmp/evil-system-config",
    GIT_CONFIG_NOSYSTEM: "0",
    XDG_CONFIG_HOME: "/tmp/evil-xdg",
  });

  for (const name of ["GIT_CONFIG_PARAMETERS", "GIT_CONFIG_SYSTEM"]) {
    assert.equal(env[name], undefined, `${name} must not reach a Kuro Git call`);
  }
  // The host global ignore file is the ONE config entry Kuro injects: without it a
  // host `$XDG_CONFIG_HOME/git/ignore` could break the Home Repo commit or empty
  // every ChangeSet. Repository-local `.gitignore` files keep working.
  assert.equal(env.GIT_CONFIG_COUNT, "1");
  assert.equal(env.GIT_CONFIG_KEY_0, "core.excludesFile");
  assert.equal(env.GIT_CONFIG_VALUE_0, devNull);
  assert.equal(
    env.XDG_CONFIG_HOME,
    undefined,
    "the host XDG config root must not reach a Kuro Git call",
  );
  assert.equal(
    env.GIT_CONFIG_GLOBAL,
    devNull,
    "user-level Git config must be replaced by an empty file",
  );
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GIT_OPTIONAL_LOCKS, "0");
  assert.equal(env.PATH, "/usr/local/bin:/usr/bin");
  // Git diagnostics are parsed to tell "not a repository" apart from a real
  // failure, so their locale must never vary with the user's environment.
  assert.equal(env.LC_ALL, "C");
  assert.equal(env.LANG, "C");
});

test("HomeRepo.init succeeds even when host $XDG_CONFIG_HOME/git/ignore ignores *.md and *.ts", async (t) => {
  const root = await makeTempDir("home-xdg-ignore");
  t.after(() => removeDir(root));
  const xdgConfigHome = path.join(root, "xdg-config");
  await mkdir(path.join(xdgConfigHome, "git"), { recursive: true });
  await writeFile(path.join(xdgConfigHome, "git", "ignore"), "*.md\n*.ts\n", "utf8");
  const previousXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdgConfigHome;
  t.after(() => {
    if (previousXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = previousXdg;
    }
  });

  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: fakeAdapters(),
  });
  t.after(() => daemon.stop());
  const head = await daemon.homeRepo.headCommit();
  assert.ok(head !== null, "HomeRepo initial commit must exist");
  assert.match(
    head,
    /^[0-9a-f]{40}$/,
    "HomeRepo initial commit must succeed despite host global *.md ignore",
  );
  const agents = await daemon.homeRepo.listAgents();
  assert.ok(agents.length >= 1, "starter Markdown Agent files must be committed into the Home Repo");
  const committedTree = (
    await runGit(homeRepoPath, ["ls-tree", "-r", "--name-only", "HEAD"])
  )
    .split("\n")
    .filter(Boolean);
  assert.ok(
    committedTree.some((entry) => entry.startsWith("agents/") && entry.endsWith(".md")),
    `HEAD must contain committed Markdown Agent files despite host global *.md ignore: ${committedTree.join(", ")}`,
  );
});

test("registering a Project never runs a repository post-commit hook", async (t) => {
  const root = await makeTempDir("home-hooks");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const businessRepo = await makeGitRepository(root);

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: fakeAdapters(),
  });
  t.after(() => daemon.stop());
  const headBefore = await daemon.homeRepo.headCommit();

  const markerPath = path.join(root, "post-commit-marker");
  const hookPath = path.join(homeRepoPath, ".git", "hooks", "post-commit");
  await writeFile(
    hookPath,
    ["#!/bin/sh", `echo ran > ${JSON.stringify(markerPath)}`, ""].join("\n"),
    "utf8",
  );
  await chmod(hookPath, 0o755);

  await daemon.homeRepo.registerProject({
    name: "Hook Project",
    path: businessRepo,
  });

  assert.notEqual(
    await daemon.homeRepo.headCommit(),
    headBefore,
    "the registration must still commit inside the Home Repo",
  );
  await assert.rejects(
    access(markerPath),
    /ENOENT/,
    "a repository post-commit hook must never execute during a Kuro commit",
  );
});

test("starting the Daemon initializes a clean Home Repo with starter Global Habits, Agents, and a Squad", async (t) => {
  const root = await makeTempDir("home-bootstrap");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const businessRepo = await makeGitRepository(root);
  const businessBefore = await repositoryFingerprint(businessRepo);

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: fakeAdapters(),
  });
  t.after(() => daemon.stop());

  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "Home Repo must be clean after initialization",
  );
  assert.match(
    (await daemon.homeRepo.headCommit()) ?? "",
    /^[0-9a-f]{40}$/,
    "Home Repo must be a real Git repository with a commit",
  );

  const snapshot = await daemon.homeRepo.snapshot();
  assert.equal(snapshot.habits.length, 3);
  assert.ok(snapshot.habits.every((habit) => habit.scope === "global"));
  assert.ok(snapshot.habits.some((habit) => habit.locked));

  assert.equal(snapshot.agents.length, 4);
  const soloEngineer = snapshot.agents.find(
    (agent) => agent.id === "solo-engineer",
  );
  assert.ok(soloEngineer, "reusable default Agent definitions must be seeded");
  assert.equal(soloEngineer.harness, "claude");
  assert.equal(soloEngineer.permissionMode, "read-only");
  assert.ok(soloEngineer.instructions.length > 0);

  // The only writable starter Agent: a Leader may plan and delegate, but never
  // write the business repository itself.
  const coder = snapshot.agents.find((agent) => agent.id === "coder");
  assert.ok(coder, "a writable coder Agent must be seeded");
  assert.equal(coder.permissionMode, "workspace-write");
  for (const readOnly of snapshot.agents.filter(
    (agent) => agent.id !== "coder",
  )) {
    assert.equal(
      readOnly.permissionMode,
      "read-only",
      `${readOnly.id} must be read-only by default`,
    );
  }

  const starterSquad = snapshot.squads.find(
    (squad) => squad.id === "starter-squad",
  );
  assert.ok(starterSquad, "a starter Squad must be seeded");
  assert.equal(starterSquad.leader, "solo-engineer");
  assert.ok(starterSquad.members.includes("coder"));
  assert.ok(starterSquad.members.includes("code-reviewer"));

  // Runtime state is isolated in SQLite, never inside the Home Repo.
  await access(stateDbPath);
  const homeFiles = await runGit(homeRepoPath, [
    "ls-files",
    "--others",
    "--cached",
  ]);
  assert.doesNotMatch(homeFiles, /state\.db/);

  // Boot and git inspection must never write to the target business repo.
  assert.deepEqual(
    await repositoryFingerprint(businessRepo),
    businessBefore,
    "Daemon startup must not write to the business repository",
  );
});

test("registering a Project persists a Solo binding in the Home Repo and leaves the business repo untouched", async (t) => {
  const root = await makeTempDir("home-register");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const businessRepo = await makeGitRepository(root);
  const expectedTarget = await runGit(businessRepo, [
    "rev-parse",
    "--show-toplevel",
  ]);
  const businessBefore = await repositoryFingerprint(businessRepo);

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: fakeAdapters(),
  });
  t.after(() => daemon.stop());
  const headBefore = await daemon.homeRepo.headCommit();

  const { project, created } = await daemon.homeRepo.registerProject({
    name: "Demo Project",
    path: businessRepo,
  });

  assert.equal(created, true);
  assert.equal(project.name, "Demo Project");
  assert.equal(project.path, expectedTarget);
  assert.equal(project.mode, "solo");
  assert.equal(project.leader, "solo-engineer");
  assert.match(project.squad, /^squad-/);
  assert.match(project.registeredAt, /^\d{4}-\d{2}-\d{2}T/);

  const squad = await daemon.homeRepo.findSquad(project.squad);
  assert.ok(squad, "Solo is a zero-member Squad persisted in the Home Repo");
  assert.deepEqual(squad.members, []);
  assert.equal(squad.leader, "solo-engineer");

  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "Home Repo must be committed cleanly after Project registration",
  );
  assert.notEqual(
    await daemon.homeRepo.headCommit(),
    headBefore,
    "Project registration must be committed to Home Repo Git",
  );

  const persisted = await daemon.homeRepo.listProjects();
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]?.id, project.id);

  // Re-registering the same repository is idempotent and commits nothing new.
  const headAfterRegistration = await daemon.homeRepo.headCommit();
  const again = await daemon.homeRepo.registerProject({
    name: "Demo Project",
    path: businessRepo,
  });
  assert.equal(again.created, false);
  assert.equal(again.project.id, project.id);
  assert.equal(await daemon.homeRepo.headCommit(), headAfterRegistration);

  assert.deepEqual(
    await repositoryFingerprint(businessRepo),
    businessBefore,
    "Kuro must write nothing into the target business repository",
  );
});

test("registering a path outside Git is rejected without polluting the Home Repo", async (t) => {
  const root = await makeTempDir("home-nongit");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const notARepo = path.join(root, "plain-folder");
  await access(root);

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: fakeAdapters(),
  });
  t.after(() => daemon.stop());
  const headBefore = await daemon.homeRepo.headCommit();

  await assert.rejects(
    daemon.homeRepo.registerProject({ name: "Nope", path: notARepo }),
    /not inside a Git repository/,
  );
  assert.equal(await daemon.homeRepo.headCommit(), headBefore);
  assert.equal(await runGit(homeRepoPath, ["status", "--porcelain"]), "");
});

test("the runtime store may not live inside the Home Repo", async (t) => {
  const root = await makeTempDir("home-isolation");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");

  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath: path.join(homeRepoPath, ".kuro", "state.db"),
    }),
    RuntimeStoreIsolationError,
  );
});

test("reopening an initialized Home Repo is idempotent and preserves its commit", async (t) => {
  const root = await makeTempDir("home-idempotent");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");

  const first = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: fakeAdapters(),
  });
  const head = await first.homeRepo.headCommit();
  const files = await first.homeRepo.snapshot();
  await first.stop();

  // A user-deleted starter asset is restored without rewriting history.
  const deletedHabit = path.join(
    homeRepoPath,
    "habits",
    "global",
    "verify-before-done.md",
  );
  await rm(deletedHabit);
  const second = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: fakeAdapters(),
  });
  t.after(() => second.stop());

  assert.equal(await second.homeRepo.headCommit(), head);
  assert.equal((await second.homeRepo.snapshot()).habits.length, files.habits.length);
  assert.match(await readFile(deletedHabit, "utf8"), /verify-before-done/);
  assert.equal(await runGit(homeRepoPath, ["status", "--porcelain"]), "");
});

test("a repository whose directory name ends in a space keeps that path verbatim", async (t) => {
  const root = await makeTempDir("home-trailing-space");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const nameWithTrailingSpace = "repo-with-space ";
  const businessRepo = await makeGitRepository(root, nameWithTrailingSpace);
  await mkdir(path.join(businessRepo, "src"), { recursive: true });

  const homeRepo = new HomeRepo({ path: homeRepoPath });
  await homeRepo.init();
  const { project } = await homeRepo.registerProject({
    name: "Spaced Repository",
    // Registered from a subdirectory: `rev-parse --show-toplevel` is what names
    // the repository, and it must not be trimmed of meaningful spaces.
    path: path.join(businessRepo, "src"),
  });

  assert.equal(project.path.endsWith(nameWithTrailingSpace), true);
  assert.equal(
    path.basename(project.path),
    nameWithTrailingSpace,
    "the trailing space of the repository name must survive registration",
  );
  assert.equal(
    canonicalPath(project.path),
    canonicalPath(businessRepo),
    "registration must name the same repository Git reported",
  );
  assert.equal(
    path.basename((await homeRepo.requireProject(project.id)).path),
    nameWithTrailingSpace,
    "the committed binding must preserve the path byte-for-byte",
  );
});

test("a Home Repo nested inside an enclosing business repository is rejected before any write", async (t) => {
  const root = await makeTempDir("home-nested");
  t.after(() => removeDir(root));
  const businessRepo = await makeGitRepository(root);
  const businessBefore = await repositoryFingerprint(businessRepo);
  const nestedHome = path.join(businessRepo, "nested-kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");

  await assert.rejects(
    createDaemon({
      homeRepoPath: nestedHome,
      stateDbPath,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    (error: unknown) =>
      error instanceof HomeRepoNestedInRepositoryError &&
      error.homeRepoPath === nestedHome &&
      canonicalPath(error.enclosingRepositoryPath) ===
        canonicalPath(businessRepo),
  );

  assert.deepEqual(
    await repositoryFingerprint(businessRepo),
    businessBefore,
    "the enclosing business repository must be untouched",
  );
  await assert.rejects(access(nestedHome), "no nested Home Repo directory may be created");

  // A failed boot must release runtime ownership so the next boot is not
  // blocked as "already running".
  const recovered = await createDaemon({
    homeRepoPath: path.join(root, "valid-kuro-home"),
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  await recovered.stop();
});

test("pointing the Home Repo at an existing business repository root is rejected before any write", async (t) => {
  const root = await makeTempDir("home-foreign-root");
  t.after(() => removeDir(root));
  const businessRepo = await makeGitRepository(root);
  const businessBefore = await repositoryFingerprint(businessRepo);
  const stateDbPath = path.join(root, ".kuro", "state.db");

  await assert.rejects(
    createDaemon({
      homeRepoPath: businessRepo,
      stateDbPath,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    (error: unknown) =>
      error instanceof HomeRepoForeignRepositoryError &&
      canonicalPath(error.homeRepoPath) === canonicalPath(businessRepo),
  );

  assert.deepEqual(
    await repositoryFingerprint(businessRepo),
    businessBefore,
    "an existing business repository must stay byte-for-byte untouched",
  );
});

test("a committed business repository that happens to contain an agents/ directory is refused before any write", async (t) => {
  const root = await makeTempDir("home-foreign-agents-directory");
  t.after(() => removeDir(root));
  const businessRepo = await makeGitRepository(root);
  await mkdir(path.join(businessRepo, "agents"), { recursive: true });
  await writeFile(
    path.join(businessRepo, "agents", "team.md"),
    "# Business agent roster\n",
    "utf8",
  );
  await runGit(businessRepo, ["add", "--all"]);
  await gitCommit(businessRepo, "feat: add the business agent roster");
  const businessBefore = await repositoryFingerprint(businessRepo);

  // A top-level `agents/` directory is not evidence of a Home Repo: only the
  // explicit `kuro-home.yaml` marker is.
  await assert.rejects(
    new HomeRepo({ path: businessRepo }).init(),
    (error: unknown) =>
      error instanceof HomeRepoForeignRepositoryError &&
      canonicalPath(error.homeRepoPath) === canonicalPath(businessRepo),
  );

  assert.equal(
    new HomeRepoForeignRepositoryError(businessRepo) instanceof
      HomeRepoNestedInRepositoryError,
    false,
    "a foreign repository is its own failure, not a kind of nested repository",
  );
  assert.deepEqual(
    await repositoryFingerprint(businessRepo),
    businessBefore,
    "a business repository that merely has an agents/ folder must stay untouched",
  );
});

test("an uncommitted business repository with no HEAD is refused before any write", async (t) => {
  const root = await makeTempDir("home-foreign-uncommitted");
  t.after(() => removeDir(root));
  const businessRepo = path.join(root, "uncommitted-business");
  await mkdir(businessRepo, { recursive: true });
  await runGit(businessRepo, ["init", "--initial-branch=main"]);
  await writeFile(
    path.join(businessRepo, "src.ts"),
    "export const answer = 42;\n",
    "utf8",
  );
  const entriesBefore = (await readdir(businessRepo, { recursive: true })).sort();

  // `git init` without a commit bypasses a HEAD-based check, so the directory
  // itself must be proven safe before a single Kuro file is written.
  await assert.rejects(
    new HomeRepo({ path: businessRepo }).init(),
    (error: unknown) =>
      error instanceof HomeRepoForeignRepositoryError &&
      canonicalPath(error.homeRepoPath) === canonicalPath(businessRepo),
  );

  assert.deepEqual(
    (await readdir(businessRepo, { recursive: true })).sort(),
    entriesBefore,
    "an uncommitted business repository must gain no Kuro file",
  );
  assert.equal(
    await runGit(businessRepo, ["status", "--porcelain"]),
    "?? src.ts",
    "the business file must stay untracked and nothing may be staged",
  );
});

test("a corrupt .git/config is reported instead of being mistaken for a non-repository location", async (t) => {
  const root = await makeTempDir("home-corrupt-git-config");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);
  const entriesBefore = (
    await readdir(businessRepo, { recursive: true })
  ).sort();
  const nestDirectory = path.join(businessRepo, ".kuro");
  const stateDbPath = path.join(nestDirectory, "state.db");

  // A repository Git itself cannot read must fail loudly: treating it as "not a
  // repository" would let SQLite write its store into Git-tracked data.
  await writeFile(
    path.join(businessRepo, ".git", "config"),
    "[broken\n",
    "utf8",
  );

  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    (error: unknown) =>
      error instanceof Error && /bad config/i.test(error.message),
  );

  await assert.rejects(
    access(nestDirectory),
    /ENOENT/,
    "no runtime store directory may be created beside a broken repository",
  );
  assert.deepEqual(
    (await readdir(businessRepo, { recursive: true })).sort(),
    entriesBefore,
    "the broken repository must not gain any Kuro file",
  );
});

test("an invalid Daemon port is rejected before the runtime store is opened", async (t) => {
  const root = await makeTempDir("daemon-invalid-port");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");

  for (const port of [-1, 65536, 1.5]) {
    await assert.rejects(
      createDaemon({
        homeRepoPath,
        stateDbPath,
        port,
        adapters: fakeAdapters(),
      }),
      (error: unknown) => error instanceof Error && /port/i.test(error.message),
      `port ${port} must be rejected`,
    );
  }

  // A rejected port must never acquire SQLite ownership of `state.db`, and must
  // never seed the Home Repo either.
  await assert.rejects(
    access(stateDbPath),
    /ENOENT/,
    "no runtime store file may be created for an invalid port",
  );
  await assert.rejects(
    access(path.dirname(stateDbPath)),
    /ENOENT/,
    "no runtime store directory may be created for an invalid port",
  );
  await assert.rejects(
    access(homeRepoPath),
    /ENOENT/,
    "an invalid port must be rejected before the Home Repo is seeded",
  );
});

test("a runtime store symlinked into the Home Repo is rejected", async (t) => {
  const root = await makeTempDir("home-symlink-isolation");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  await mkdir(path.join(homeRepoPath, ".kuro"), { recursive: true });
  await writeFile(path.join(homeRepoPath, ".kuro", "state.db"), "", "utf8");

  const alias = path.join(root, "state-alias");
  await symlink(path.join(homeRepoPath, ".kuro"), alias, "dir");

  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath: path.join(alias, "state.db"),
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    RuntimeStoreIsolationError,
  );

  // A dangling file symlink whose target would be created inside the Home Repo
  // must be rejected too, not merely one pointing at an existing directory.
  const dangling = path.join(root, "dangling-state-db");
  await symlink(path.join(homeRepoPath, ".kuro", "new-state.db"), dangling, "file");
  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath: dangling,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    RuntimeStoreIsolationError,
  );
});

test("starter Agents bind to the only available Harness and a default Solo Project runs", async (t) => {
  const root = await makeTempDir("home-harness-selection");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const businessRepo = await makeGitRepository(root);
  const piAdapter = new FakeHarnessAdapter({ id: "pi" });

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [piAdapter],
  });
  t.after(() => daemon.stop());

  const snapshot = await daemon.homeRepo.snapshot();
  assert.equal(snapshot.agents.length, 4);
  assert.ok(
    snapshot.agents.every((agent) => agent.harness === "pi"),
    "every starter Agent must bind to the only installed Harness",
  );
  const soloEngineer = snapshot.agents.find(
    (agent) => agent.id === "solo-engineer",
  );
  assert.ok(soloEngineer);

  // Descriptors are derived from the injected adapters: no host CLI binary is
  // ever probed, so an installed `claude` on this machine still reports absent.
  assert.deepEqual(
    daemon.descriptors.map((descriptor) => descriptor.id),
    ["claude", "codex", "opencode", "pi"],
  );
  assert.equal(daemon.descriptors.find((d) => d.id === "claude")?.installed, false);
  assert.equal(daemon.descriptors.find((d) => d.id === "claude")?.version, null);
  assert.equal(daemon.descriptors.find((d) => d.id === "pi")?.installed, true);
  assert.equal(
    daemon.descriptors.find((d) => d.id === "pi")?.version,
    "0.0.0-fake",
  );

  const { project } = await daemon.homeRepo.registerProject({
    name: "Pi Solo Project",
    path: businessRepo,
  });
  const mission = await daemon.runner.start({
    projectId: project.id,
    objective: "Summarize the repository",
  });
  await daemon.runner.settledAll();

  const detail = daemon.store.getMissionDetail(mission.id);
  assert.ok(detail);
  assert.equal(detail.mission.state, "completed");
  assert.equal(detail.workerRuns[0]?.harnessId, "pi");
  assert.equal(detail.workerRuns[0]?.agentId, "solo-engineer");

  assert.equal(piAdapter.requests.length, 1);
  assert.equal(
    piAdapter.requests[0]?.objective,
    "Summarize the repository",
  );
  assert.match(
    piAdapter.requests[0]?.agentInstructions ?? "",
    /pragmatic senior engineer/,
    "the Home Repo Agent instructions must reach the Harness request",
  );
});

test("a pre-existing symlink subdirectory inside the Home Repo cannot redirect writes into a business repository", async (t) => {
  const root = await makeTempDir("home-symlink-write");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const businessRepo = await makeGitRepository(root);
  await mkdir(homeRepoPath, { recursive: true });
  await symlink(businessRepo, path.join(homeRepoPath, "habits"), "dir");
  const businessBefore = await repositoryFingerprint(businessRepo);

  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    (error: unknown) =>
      error instanceof HomeRepoSymlinkEscapeError &&
      error.homeRepoPath === homeRepoPath,
  );

  assert.deepEqual(
    await repositoryFingerprint(businessRepo),
    businessBefore,
    "the business repository must be untouched by the escaped write",
  );

  // A failed boot must release runtime ownership so the next boot is not
  // blocked as "already running".
  const recovered = await createDaemon({
    homeRepoPath: path.join(root, "valid-kuro-home"),
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  await recovered.stop();
});

test("Project registration refuses to follow a symlinked Home Repo subdirectory", async (t) => {
  const root = await makeTempDir("home-register-symlink");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => daemon.stop());

  const businessRepo = await makeGitRepository(root);
  const businessBefore = await repositoryFingerprint(businessRepo);

  // A pre-existing symlinked seed directory must not become a write path.
  await rm(path.join(homeRepoPath, "squads"), { recursive: true, force: true });
  await symlink(businessRepo, path.join(homeRepoPath, "squads"), "dir");

  await assert.rejects(
    daemon.homeRepo.registerProject({ name: "Escape", path: businessRepo }),
    HomeRepoSymlinkEscapeError,
  );

  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
  assert.deepEqual(
    await daemon.homeRepo.listProjects(),
    [],
    "no partial Project binding may be written before the escape is detected",
  );
});

test("the Home Repo itself cannot be registered as a Project", async (t) => {
  const root = await makeTempDir("home-self-project");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => daemon.stop());
  const { url } = await daemon.start();
  const headBefore = await daemon.homeRepo.headCommit();

  await assert.rejects(
    daemon.homeRepo.registerProject({ name: "Self", path: homeRepoPath }),
    ProjectPathConflictError,
  );

  const response = await postJson<{ error: { code: string } }>(
    `${url}/api/projects`,
    { name: "Self", path: homeRepoPath },
  );
  assert.equal(response.status, 400);
  assert.equal(response.body.error.code, "project_path_conflict");

  assert.equal(await daemon.homeRepo.headCommit(), headBefore);
  assert.equal(await runGit(homeRepoPath, ["status", "--porcelain"]), "");
});

test("init() commits starter files left behind by an interrupted first boot", async (t) => {
  const root = await makeTempDir("home-interrupted-init");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  await mkdir(homeRepoPath, { recursive: true });
  await runGit(homeRepoPath, ["init", "--initial-branch=main"]);

  // Simulate a boot interrupted between writing the seeds and committing them.
  const files = starterFiles();
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(homeRepoPath, relativePath);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  await assert.rejects(
    runGit(homeRepoPath, ["rev-parse", "--verify", "HEAD"]),
    "the interrupted boot must leave no HEAD behind",
  );

  const homeRepo = new HomeRepo({ path: homeRepoPath });
  await homeRepo.init();

  assert.match(
    (await homeRepo.headCommit()) ?? "",
    /^[0-9a-f]{40}$/,
    "a boot after an interrupted seed must still produce an initial commit",
  );
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "starter files left uncommitted by the interrupted boot must end committed",
  );
  assert.deepEqual(
    (await runGit(homeRepoPath, ["ls-files"])).split("\n").sort(),
    Object.keys(files).sort(),
    "every starter asset must be tracked by the initial commit",
  );
});

test("registerProject() rolls back when the second binding write fails", async (t) => {
  const root = await makeTempDir("home-register-write-failure");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);
  const projectId = "fixed-project-id";
  const homeRepo = new HomeRepo({
    path: homeRepoPath,
    idFactory: () => projectId,
  });
  await homeRepo.init();
  const headBefore = await homeRepo.headCommit();

  // A directory at the Squad document's path makes the second write fail after
  // the Project document was already written, and makes removing that path fail
  // too: the rollback cleanup itself now errors.
  const squadPath = path.join(
    homeRepoPath,
    "squads",
    `squad-${projectId}.md`,
  );
  await mkdir(squadPath, { recursive: true });

  await assert.rejects(
    homeRepo.registerProject({ name: "Orphan", path: businessRepo }),
    (error: unknown) =>
      error instanceof Error &&
      // The failure came from writing/renaming the Squad document, not from the
      // rollback's own `rm` of that path.
      (error as NodeJS.ErrnoException).syscall !== "rm" &&
      error.message.includes(squadPath),
    "the original write error must survive a failing rollback cleanup",
  );

  assert.equal(
    await homeRepo.headCommit(),
    headBefore,
    "a failed registration must not commit a binding",
  );
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "a failed registration must leave no staged or untracked leftovers",
  );
  await assert.rejects(
    access(path.join(homeRepoPath, "projects", projectId)),
    /ENOENT/,
    "the created Project directory must be removed on rollback",
  );
  assert.deepEqual(
    await homeRepo.listProjects(),
    [],
    "no partial Project binding may survive a failed write",
  );
});

test("init() repairs a truncated starter file left by an interrupted first boot", async (t) => {
  const root = await makeTempDir("home-truncated-seed");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  await mkdir(homeRepoPath, { recursive: true });
  await runGit(homeRepoPath, ["init", "--initial-branch=main"]);

  // A boot interrupted mid-write can leave a half-written starter document and
  // no HEAD, so the next boot must not commit that broken document.
  const files = starterFiles();
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(homeRepoPath, relativePath);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  const truncatedRelativePath = path.join("agents", "solo-engineer.md");
  const truncatedPath = path.join(homeRepoPath, truncatedRelativePath);
  await writeFile(truncatedPath, "---\nid: solo-engineer\nname: Sol", "utf8");

  const homeRepo = new HomeRepo({ path: homeRepoPath });
  await homeRepo.init();

  assert.equal(
    await readFile(truncatedPath, "utf8"),
    files[truncatedRelativePath],
    "a truncated starter document must be rewritten, not committed broken",
  );
  const agents = await homeRepo.listAgents();
  assert.ok(
    agents.some((agent) => agent.id === "solo-engineer"),
    "the repaired starter Agent must parse against its schema",
  );
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "the repaired seed must be committed cleanly",
  );
});

test("init() commits an untracked starter file but never a user's edit to a tracked one", async (t) => {
  const root = await makeTempDir("home-untracked-seed");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  await new HomeRepo({ path: homeRepoPath }).init();

  // A previous boot restored a missing starter file and crashed before its
  // commit: the file is on disk while HEAD already exists without it.
  const untrackedRelativePath = "habits/global/verify-before-done.md";
  const untrackedPath = path.join(homeRepoPath, untrackedRelativePath);
  await runGit(homeRepoPath, ["rm", "--cached", "--", untrackedRelativePath]);
  await gitCommit(
    homeRepoPath,
    "test: simulate a starter file left untracked",
  );
  assert.match(
    await readFile(untrackedPath, "utf8"),
    /verify-before-done/,
    "the interrupted boot must have left the starter file on disk",
  );

  // A user's own edit to an already-tracked starter is not a crash leftover.
  const editedRelativePath = "habits/global/reviewable-diffs.md";
  const editedPath = path.join(homeRepoPath, editedRelativePath);
  const userContent = `${await readFile(editedPath, "utf8")}\n- Prefer squashing fixups before merging.\n`;
  await writeFile(editedPath, userContent, "utf8");

  await new HomeRepo({ path: homeRepoPath }).init();

  assert.equal(
    await runGit(homeRepoPath, ["diff", "--cached", "--name-only"]),
    "",
    "nothing may be staged by a boot that only repairs starter assets",
  );
  assert.equal(
    await runGit(homeRepoPath, ["diff", "--name-only"]),
    editedRelativePath,
    "only the user's own edit may remain uncommitted",
  );
  assert.ok(
    (await runGit(homeRepoPath, ["ls-files"])).split("\n").includes(
      untrackedRelativePath,
    ),
    "the starter file left untracked by an interrupted boot must be committed",
  );
  assert.equal(
    await readFile(editedPath, "utf8"),
    userContent,
    "the user's uncommitted edit must survive untouched",
  );
});

test("init() commits a starter file staged before a crash but never a user's edit to a tracked one", async (t) => {
  const root = await makeTempDir("home-staged-seed");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  await new HomeRepo({ path: homeRepoPath }).init();

  // A boot that restored a missing starter file crashed between `git add` and
  // `git commit`: the file is staged (`A `) while HEAD already exists.
  const stagedRelativePath = "habits/global/verify-before-done.md";
  const stagedPath = path.join(homeRepoPath, stagedRelativePath);
  const starterContent = await readFile(stagedPath, "utf8");
  await runGit(homeRepoPath, ["rm", "--", stagedRelativePath]);
  await gitCommit(homeRepoPath, "test: simulate a deleted starter file");
  await writeFile(stagedPath, starterContent, "utf8");
  await runGit(homeRepoPath, ["add", "--", stagedRelativePath]);
  assert.equal(
    (await runGit(homeRepoPath, ["status", "--porcelain"]))
      .split("\n")
      .find((line) => line.endsWith(stagedRelativePath)),
    `A  ${stagedRelativePath}`,
    "the crash leftover must be staged, not untracked",
  );

  // A user's own edit to an already-tracked starter is not a crash leftover.
  const editedRelativePath = "habits/global/reviewable-diffs.md";
  const editedPath = path.join(homeRepoPath, editedRelativePath);
  const userContent = `${await readFile(editedPath, "utf8")}\n- Prefer squashing fixups before merging.\n`;
  await writeFile(editedPath, userContent, "utf8");

  await new HomeRepo({ path: homeRepoPath }).init();

  assert.equal(
    await runGit(homeRepoPath, ["diff", "--cached", "--name-only"]),
    "",
    "nothing may stay staged after a boot that repairs starter assets",
  );
  assert.equal(
    await runGit(homeRepoPath, ["diff", "--name-only"]),
    editedRelativePath,
    "only the user's own edit may remain uncommitted",
  );
  assert.ok(
    (await runGit(homeRepoPath, ["ls-files"])).split("\n").includes(
      stagedRelativePath,
    ),
    "the starter file staged by an interrupted boot must be committed",
  );
  assert.equal(
    await readFile(stagedPath, "utf8"),
    starterContent,
    "the crash leftover must land in Git with its starter content",
  );
  assert.equal(
    await readFile(editedPath, "utf8"),
    userContent,
    "the user's uncommitted edit must survive untouched",
  );
});

test("init() refuses a repository's .git directory and a bare repository root", async (t) => {
  const root = await makeTempDir("home-git-dir-target");
  t.after(() => removeDir(root));
  const businessRepo = await makeGitRepository(root);
  const businessBefore = await repositoryFingerprint(businessRepo);
  const gitDir = path.join(businessRepo, ".git");
  const gitDirEntriesBefore = (await readdir(gitDir)).sort();

  // `.git` is not a work tree, but `--absolute-git-dir` still names it as the
  // repository, so seeding it would write Starter assets into Git's own data.
  await assert.rejects(
    new HomeRepo({ path: gitDir }).init(),
    (error: unknown) =>
      error instanceof HomeRepoNestedInRepositoryError &&
      canonicalPath(error.homeRepoPath) === canonicalPath(gitDir),
  );
  assert.deepEqual(
    (await readdir(gitDir)).sort(),
    gitDirEntriesBefore,
    "no starter asset may be created inside .git",
  );
  assert.deepEqual(
    await repositoryFingerprint(businessRepo),
    businessBefore,
    "the repository whose .git directory was targeted must stay untouched",
  );

  // A bare repository has no work tree either: its root is Git metadata, not a
  // place Kuro may ever write human-readable knowledge.
  const bareRepo = path.join(root, "bare-origin.git");
  await runGit(root, ["init", "--bare", "--initial-branch=main", bareRepo]);
  const bareBefore = (await readdir(bareRepo, { recursive: true })).sort();
  await assert.rejects(
    new HomeRepo({ path: bareRepo }).init(),
    (error: unknown) =>
      error instanceof HomeRepoNestedInRepositoryError &&
      canonicalPath(error.homeRepoPath) === canonicalPath(bareRepo),
  );
  assert.deepEqual(
    (await readdir(bareRepo, { recursive: true })).sort(),
    bareBefore,
    "a bare repository must stay byte-for-byte untouched",
  );
});

test("re-registering a committed Project never commits the user's manual edits", async (t) => {
  const root = await makeTempDir("home-register-user-edits");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);

  const homeRepo = new HomeRepo({ path: homeRepoPath });
  await homeRepo.init();
  const { project } = await homeRepo.registerProject({
    name: "Edited Project",
    path: businessRepo,
  });
  const projectRelativePath = `projects/${project.id}/project.md`;
  const squadRelativePath = `squads/${project.squad}.md`;
  const headBefore = await homeRepo.headCommit();

  // The user hand-edits both committed binding documents.
  const projectPath = path.join(homeRepoPath, projectRelativePath);
  const squadPath = path.join(homeRepoPath, squadRelativePath);
  const projectEdit = `${await readFile(projectPath, "utf8")}\nUser note about the project.\n`;
  const squadEdit = `${await readFile(squadPath, "utf8")}\nUser note about the squad.\n`;
  await writeFile(projectPath, projectEdit, "utf8");
  await writeFile(squadPath, squadEdit, "utf8");

  const again = await homeRepo.registerProject({
    name: "Edited Project",
    path: businessRepo,
  });

  assert.equal(again.created, false);
  assert.equal(again.project.id, project.id);
  assert.equal(
    await homeRepo.headCommit(),
    headBefore,
    "a re-registration of a committed binding must not commit anything",
  );
  assert.equal(
    await runGit(homeRepoPath, ["diff", "--cached", "--name-only"]),
    "",
    "a re-registration must not stage the user's edits",
  );
  assert.deepEqual(
    (await runGit(homeRepoPath, ["diff", "--name-only"]))
      .split("\n")
      .sort(),
    [projectRelativePath, squadRelativePath].sort(),
    "the user's manual edits must stay uncommitted",
  );
  assert.equal(await readFile(projectPath, "utf8"), projectEdit);
  assert.equal(await readFile(squadPath, "utf8"), squadEdit);
});

test("a re-registration never commits a manual edit to a Project with a non-ASCII id", async (t) => {
  const root = await makeTempDir("home-non-ascii-project");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);

  const homeRepo = new HomeRepo({
    path: homeRepoPath,
    idFactory: () => "项目-中文",
  });
  await homeRepo.init();
  const { project } = await homeRepo.registerProject({
    name: "中文项目",
    path: businessRepo,
  });
  assert.equal(project.id, "项目-中文");

  const projectRelativePath = `projects/${project.id}/project.md`;
  const projectPath = path.join(homeRepoPath, projectRelativePath);
  const headBefore = await homeRepo.headCommit();

  // The user hand-edits the committed binding document.
  const projectEdit = `${await readFile(projectPath, "utf8")}\n用户手写备注。\n`;
  await writeFile(projectPath, projectEdit, "utf8");

  const again = await homeRepo.registerProject({
    name: "中文项目",
    path: businessRepo,
  });

  assert.equal(again.created, false);
  assert.equal(
    await homeRepo.headCommit(),
    headBefore,
    "a re-registration must not commit a manual edit to a non-ASCII binding",
  );
  assert.equal(
    await runGit(homeRepoPath, ["diff", "--cached", "--name-only"]),
    "",
    "a re-registration must not stage the user's edit",
  );
  assert.equal(
    // `runGit` trims stdout, so the porcelain status column arrives without its
    // leading space: the first character is the index status.
    await runGit(homeRepoPath, [
      "-c",
      "core.quotePath=false",
      "status",
      "--porcelain",
    ]),
    `M ${projectRelativePath}`,
    "the manual edit must stay uncommitted so the user can review it",
  );
  assert.equal(await readFile(projectPath, "utf8"), projectEdit);
});

test("a retried registration commits a regenerated tracked Solo Squad cleanly", async (t) => {
  const root = await makeTempDir("home-regenerated-squad");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);

  const homeRepo = new HomeRepo({ path: homeRepoPath });
  await homeRepo.init();
  const { project } = await homeRepo.registerProject({
    name: "Regenerated Squad",
    path: businessRepo,
  });
  const squadRelativePath = `squads/${project.squad}.md`;
  const squadPath = path.join(homeRepoPath, squadRelativePath);

  // The user customizes the Zero-member Squad and commits that edit.
  await writeFile(
    squadPath,
    `${await readFile(squadPath, "utf8")}\nUser customization.\n`,
    "utf8",
  );
  await runGit(homeRepoPath, ["add", "--", squadRelativePath]);
  await gitCommit(homeRepoPath, "chore: customize the Solo Squad");

  // The Squad file then vanishes from the working tree without a committed
  // deletion, exactly as a crash during a rewrite would leave it.
  await rm(squadPath);
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain", "--", squadRelativePath]),
    `D ${squadRelativePath}`,
    "the deleted Squad must start out uncommitted",
  );

  const again = await homeRepo.registerProject({
    name: "Regenerated Squad",
    path: businessRepo,
  });

  assert.equal(again.created, false);
  await access(squadPath);
  assert.match(
    await readFile(squadPath, "utf8"),
    new RegExp(`id: ${project.squad}`),
    "the regenerated Squad must be the repaired Solo Squad",
  );
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "a reparsed Squad that Kuro rewrote must be committed instead of left dirty",
  );
  assert.equal(
    await homeRepo
      .findSquad(project.squad)
      .then((squad) => squad?.members.length),
    0,
    "the committed Squad must stay a Zero-member Solo Squad",
  );
});

test("init() removes atomic-write temp files left behind by a crashed rename", async (t) => {
  const root = await makeTempDir("home-stale-temp-file");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  await new HomeRepo({ path: homeRepoPath }).init();

  const leftoverPath = path.join(
    homeRepoPath,
    "agents",
    `solo-engineer.md.999.${randomUUID()}${TEMP_SUFFIX}`,
  );
  await writeFile(leftoverPath, "# truncated write", "utf8");
  assert.notEqual(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "the leftover temp file must start out untracked",
  );

  await new HomeRepo({ path: homeRepoPath }).init();

  await assert.rejects(
    access(leftoverPath),
    /ENOENT/,
    "a temp file orphaned by a crashed rename must be removed",
  );
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "a recovered Home Repo must be clean",
  );

  // A symlink is never followed: its target outside the Home Repo must survive
  // even though its name looks like a temp file.
  const outsidePath = path.join(root, "outside-content.txt");
  await writeFile(outsidePath, "user content", "utf8");
  const strayLink = path.join(homeRepoPath, "agents", "stray.kuro-tmp");
  await symlink(outsidePath, strayLink, "file");

  await new HomeRepo({ path: homeRepoPath }).init();

  assert.equal(
    await readFile(outsidePath, "utf8"),
    "user content",
    "cleanup must never follow a symlink out of the Home Repo",
  );
  assert.equal(
    (await lstat(strayLink)).isSymbolicLink(),
    true,
    "a symlink that merely looks like a temp file is left for its owner",
  );
});

test("init() only sweeps untracked Kuro temp files and never enters a nested repository", async (t) => {
  const root = await makeTempDir("home-temp-scope");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  await new HomeRepo({ path: homeRepoPath }).init();

  // A file the user named themselves is never Kuro's to delete, even when it
  // ends in the temp suffix.
  const userNamedPath = path.join(homeRepoPath, `notes${TEMP_SUFFIX}`);
  await writeFile(userNamedPath, "user notes", "utf8");

  // A tracked file that merely matches the writer pattern belongs to Git.
  const trackedRelativePath = `agents/foo.123.${randomUUID()}${TEMP_SUFFIX}`;
  const trackedPath = path.join(homeRepoPath, trackedRelativePath);
  await writeFile(trackedPath, "tracked", "utf8");
  await runGit(homeRepoPath, ["add", "--", trackedRelativePath]);
  await gitCommit(homeRepoPath, "test: track a temp-looking file");

  // A nested repository is somebody's Project: its files are never swept.
  const nestedRepo = path.join(homeRepoPath, "projects", "nested-repo");
  await mkdir(nestedRepo, { recursive: true });
  await runGit(nestedRepo, ["init", "--initial-branch=main"]);
  const nestedTempPath = path.join(
    nestedRepo,
    `notes.md.999.${randomUUID()}${TEMP_SUFFIX}`,
  );
  await writeFile(nestedTempPath, "nested", "utf8");

  // A genuine crashed-rename leftover inside the Home Repo is still swept.
  const leftoverPath = path.join(
    homeRepoPath,
    "agents",
    `solo-engineer.md.999.${randomUUID()}${TEMP_SUFFIX}`,
  );
  await writeFile(leftoverPath, "# truncated write", "utf8");

  await new HomeRepo({ path: homeRepoPath }).init();

  assert.equal(
    await readFile(userNamedPath, "utf8"),
    "user notes",
    "a user-named *.kuro-tmp file must never be deleted",
  );
  assert.equal(
    await readFile(trackedPath, "utf8"),
    "tracked",
    "a tracked file must never be deleted, even when its name matches the writer pattern",
  );
  assert.equal(
    await readFile(nestedTempPath, "utf8"),
    "nested",
    "cleanup must never descend into a nested repository",
  );
  await assert.rejects(
    access(leftoverPath),
    /ENOENT/,
    "an untracked writer-shaped temp file must still be swept",
  );
});

test("a retried registration repairs a Project binding whose Solo Squad file never landed", async (t) => {
  const root = await makeTempDir("home-missing-squad");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);

  const homeRepo = new HomeRepo({ path: homeRepoPath });
  await homeRepo.init();
  const { project } = await homeRepo.registerProject({
    name: "Interrupted Project",
    path: businessRepo,
  });

  // Simulate a crash between the two registration writes: `project.md` is
  // committed but its Solo Squad document is gone.
  await runGit(homeRepoPath, ["rm", `squads/${project.squad}.md`]);
  await gitCommit(
    homeRepoPath,
    "test: simulate a crash between registration writes",
  );
  assert.equal(await homeRepo.findSquad(project.squad), null);

  const retried = await homeRepo.registerProject({
    name: "Interrupted Project",
    path: businessRepo,
  });

  assert.equal(retried.created, false);
  const squad = await homeRepo.findSquad(retried.project.squad);
  assert.ok(
    squad,
    "a retried registration must never return an unusable Project binding",
  );
  assert.deepEqual(squad.members, [], "Solo is a zero-member Squad");
  assert.equal(squad.leader, project.leader);
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "the repaired Squad document must be committed cleanly",
  );
  assert.ok(
    (await runGit(homeRepoPath, ["ls-files"])).split("\n").includes(
      `squads/${project.squad}.md`,
    ),
    "the repaired Squad document must be tracked by Git",
  );
});

test("a retried registration commits a Project binding left uncommitted without its Solo Squad", async (t) => {
  const root = await makeTempDir("home-uncommitted-project");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);

  const homeRepo = new HomeRepo({ path: homeRepoPath });
  await homeRepo.init();
  const { project } = await homeRepo.registerProject({
    name: "Interrupted Project",
    path: businessRepo,
  });
  const projectRelativePath = `projects/${project.id}/project.md`;
  const squadRelativePath = `squads/${project.squad}.md`;

  // Simulate a crash right after `project.md` was written: it is on disk but
  // untracked, and the Squad document was never written at all.
  await simulateCrashedRegistration(
    homeRepoPath,
    projectRelativePath,
    squadRelativePath,
    { keepSquad: false },
  );
  const commitsBefore = Number(
    await runGit(homeRepoPath, ["rev-list", "--count", "HEAD"]),
  );

  const retried = await homeRepo.registerProject({
    name: "Interrupted Project",
    path: businessRepo,
  });

  assert.equal(retried.created, false);
  assert.equal(retried.project.id, project.id);
  assert.ok(
    await homeRepo.findSquad(project.squad),
    "the retry must still repair the missing Solo Squad",
  );
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "a retried registration must commit the interrupted writes",
  );
  assert.equal(
    Number(await runGit(homeRepoPath, ["rev-list", "--count", "HEAD"])),
    commitsBefore + 1,
    "the binding and its repaired Squad must land in exactly one commit",
  );
  assert.deepEqual(
    (
      await runGit(homeRepoPath, [
        "show",
        "--name-only",
        "--pretty=format:",
        "HEAD",
      ])
    )
      .split("\n")
      .filter((file) => file !== "")
      .sort(),
    [projectRelativePath, squadRelativePath].sort(),
    "one commit must contain both binding documents",
  );
  const tracked = (await runGit(homeRepoPath, ["ls-files"])).split("\n");
  assert.ok(
    tracked.includes(projectRelativePath),
    "the Project binding left uncommitted by the crash must be tracked",
  );
  assert.ok(
    tracked.includes(squadRelativePath),
    "the repaired Solo Squad document must be tracked",
  );
});

test("a retried registration commits both binding documents left uncommitted by a crash", async (t) => {
  const root = await makeTempDir("home-uncommitted-binding");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);

  const homeRepo = new HomeRepo({ path: homeRepoPath });
  await homeRepo.init();
  const { project } = await homeRepo.registerProject({
    name: "Interrupted Project",
    path: businessRepo,
  });
  const projectRelativePath = `projects/${project.id}/project.md`;
  const squadRelativePath = `squads/${project.squad}.md`;

  // Simulate a crash after both documents were written but before their commit.
  await simulateCrashedRegistration(
    homeRepoPath,
    projectRelativePath,
    squadRelativePath,
    { keepSquad: true },
  );

  const retried = await homeRepo.registerProject({
    name: "Interrupted Project",
    path: businessRepo,
  });

  assert.equal(retried.created, false);
  assert.equal(retried.project.id, project.id);
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "a retried registration must commit both interrupted writes",
  );
  const tracked = (await runGit(homeRepoPath, ["ls-files"])).split("\n");
  assert.ok(tracked.includes(projectRelativePath));
  assert.ok(tracked.includes(squadRelativePath));
  assert.deepEqual(
    (
      await runGit(homeRepoPath, [
        "show",
        "--name-only",
        "--pretty=format:",
        "HEAD",
      ])
    )
      .split("\n")
      .filter((file) => file !== "")
      .sort(),
    [projectRelativePath, squadRelativePath].sort(),
    "both binding documents must land in one repair commit",
  );
});

test("booting with the runtime store inside an unregistered business repository is rejected before any write", async (t) => {
  const root = await makeTempDir("home-unregistered-state-db");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  // A business repository Kuro has never been told about: Project registration
  // would reject it later, but startup must already refuse to write there.
  const businessRepo = await makeGitRepository(root);
  const businessBefore = await repositoryFingerprint(businessRepo);
  const nestDirectory = path.join(businessRepo, ".kuro");
  const stateDbPath = path.join(nestDirectory, "state.db");

  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    (error: unknown) =>
      error instanceof RuntimeStoreIsolationError &&
      error.stateDbPath === stateDbPath,
  );

  await assert.rejects(
    access(nestDirectory),
    /ENOENT/,
    "no runtime store directory may be created inside an unregistered repository",
  );
  assert.deepEqual(
    await repositoryFingerprint(businessRepo),
    businessBefore,
    "an unregistered business repository must stay byte-for-byte untouched",
  );
});

test("the runtime store may not live inside a repository's .git metadata directory", async (t) => {
  const root = await makeTempDir("home-state-db-git-dir");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);
  const gitDir = path.join(businessRepo, ".git");
  const nestDirectory = path.join(gitDir, "kuro");
  const stateDbPath = path.join(nestDirectory, "state.db");
  const businessBefore = await repositoryFingerprint(businessRepo);

  // `.git` is not a work tree, so only `--absolute-git-dir` names it as the
  // repository the store would land inside.
  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    (error: unknown) =>
      error instanceof RuntimeStoreIsolationError &&
      error.stateDbPath === stateDbPath &&
      canonicalPath(error.containerPath) === canonicalPath(gitDir),
  );

  await assert.rejects(
    access(nestDirectory),
    /ENOENT/,
    "no runtime store directory may be created inside .git",
  );
  assert.deepEqual(
    await repositoryFingerprint(businessRepo),
    businessBefore,
    "the repository whose .git directory was targeted must stay untouched",
  );
});

test("the runtime store may not live inside a bare Git repository", async (t) => {
  const root = await makeTempDir("home-state-db-bare");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const bareRepo = path.join(root, "bare-origin.git");
  await runGit(root, ["init", "--bare", "--initial-branch=main", bareRepo]);
  const nestDirectory = path.join(bareRepo, "kuro");
  const stateDbPath = path.join(nestDirectory, "state.db");
  const bareBefore = (await readdir(bareRepo, { recursive: true })).sort();

  // A bare repository has no work tree either, so `--absolute-git-dir` is the
  // only way to learn that the store would be written into Git-tracked data.
  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    (error: unknown) =>
      error instanceof RuntimeStoreIsolationError &&
      error.stateDbPath === stateDbPath &&
      canonicalPath(error.containerPath) === canonicalPath(bareRepo),
  );

  await assert.rejects(
    access(nestDirectory),
    /ENOENT/,
    "no runtime store directory may be created inside a bare repository",
  );
  assert.deepEqual(
    (await readdir(bareRepo, { recursive: true })).sort(),
    bareBefore,
    "a bare repository must stay byte-for-byte untouched",
  );
});

test("registering a Project that contains the runtime store is rejected", async (t) => {
  const root = await makeTempDir("home-project-state-db");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);
  const businessBefore = await repositoryFingerprint(businessRepo);
  const stateDbPath = path.join(businessRepo, ".kuro", "state.db");

  // Registration keeps its own guard: a store path that is only decided later
  // must still never be swallowed by a Project repository.
  const homeRepo = new HomeRepo({ path: homeRepoPath, stateDbPath });
  await homeRepo.init();

  await assert.rejects(
    homeRepo.registerProject({ name: "Holds state", path: businessRepo }),
    RuntimeStoreIsolationError,
  );
  assert.deepEqual(await homeRepo.listProjects(), []);
  assert.deepEqual(await repositoryFingerprint(businessRepo), businessBefore);
});

test("a Daemon whose runtime store lives inside an already registered Project refuses to boot", async (t) => {
  const root = await makeTempDir("home-project-state-db-boot");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const businessRepo = await makeGitRepository(root);

  const first = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  await first.homeRepo.registerProject({ name: "Registered", path: businessRepo });
  await first.stop();

  const businessBefore = await repositoryFingerprint(businessRepo);
  const nestDirectory = path.join(businessRepo, "nested-new-dir");
  const conflictingStateDb = path.join(nestDirectory, "state.db");
  await assert.rejects(
    createDaemon({
      homeRepoPath,
      stateDbPath: conflictingStateDb,
      port: 0,
      adapters: [new FakeHarnessAdapter()],
    }),
    (error: unknown) =>
      error instanceof RuntimeStoreIsolationError &&
      error.stateDbPath === conflictingStateDb,
  );

  // The isolation check must precede any disk write, including the runtime
  // store's own parent directory inside the business repository.
  await assert.rejects(
    access(nestDirectory),
    /ENOENT/,
    "no runtime store directory may be created inside a registered Project",
  );
  assert.deepEqual(
    await repositoryFingerprint(businessRepo),
    businessBefore,
    "the registered business repository must be byte-for-byte untouched",
  );
});

test("Git repository-override environment variables cannot redirect Home Repo writes", async (t) => {
  const root = await makeTempDir("home-git-env");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const businessRepo = await makeGitRepository(root);
  // A second repository that the inherited Git environment points at.
  const decoyRepo = await makeGitRepository(root, "decoy-repo");
  const decoyBefore = await repositoryFingerprint(decoyRepo);

  const savedEnv = {
    GIT_DIR: process.env.GIT_DIR,
    GIT_WORK_TREE: process.env.GIT_WORK_TREE,
    GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
    GIT_OBJECT_DIRECTORY: process.env.GIT_OBJECT_DIRECTORY,
    GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
  };
  t.after(() => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  // A Daemon started from a Git hook (or any shell) may inherit these; they
  // must never move Kuro's Git writes out of the configured Home Repo.
  process.env.GIT_DIR = path.join(decoyRepo, ".git");
  process.env.GIT_WORK_TREE = decoyRepo;
  delete process.env.GIT_INDEX_FILE;
  delete process.env.GIT_OBJECT_DIRECTORY;
  delete process.env.GIT_COMMON_DIR;

  const daemon = await createDaemon({
    homeRepoPath,
    stateDbPath,
    port: 0,
    adapters: [new FakeHarnessAdapter()],
  });
  t.after(() => daemon.stop());

  assert.match(
    (await daemon.homeRepo.headCommit()) ?? "",
    /^[0-9a-f]{40}$/,
    "Home Repo initialization must commit in the configured directory",
  );
  assert.equal(await runGit(homeRepoPath, ["status", "--porcelain"]), "");
  const tracked = (await runGit(homeRepoPath, ["ls-files"])).split("\n");
  assert.ok(
    tracked.some((file) => file.startsWith("habits/global/")),
    "starter Habits must be committed to the configured Home Repo",
  );

  const { project } = await daemon.homeRepo.registerProject({
    name: "Env Project",
    path: businessRepo,
  });
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "Project registration must commit to the configured Home Repo",
  );
  assert.ok(
    (await runGit(homeRepoPath, ["ls-files"])).split("\n").includes(
      `projects/${project.id}/project.md`,
    ),
    "the Project binding must be committed to the configured Home Repo",
  );

  assert.deepEqual(
    await repositoryFingerprint(decoyRepo),
    decoyBefore,
    "the repository named by GIT_DIR/GIT_WORK_TREE must stay untouched",
  );
});

test("an unborn repository holding a nested Git repository is refused before any write", async (t) => {
  const root = await makeTempDir("home-unborn-nested-repo");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const nestedRepo = path.join(homeRepoPath, "agents");
  await mkdir(nestedRepo, { recursive: true });
  await runGit(homeRepoPath, ["init", "--initial-branch=main"]);
  // A checkout at `agents/` is somebody else's repository. The knowledge walker
  // deliberately never enters it, so an ownership check built on that walker
  // would see an "empty" repository and seed Kuro's starter Agents over it.
  await runGit(nestedRepo, ["init", "--initial-branch=main"]);
  await writeFile(
    path.join(nestedRepo, "roster.md"),
    "# Business agent roster\n",
    "utf8",
  );
  const entriesBefore = (
    await readdir(homeRepoPath, { recursive: true })
  ).sort();

  await assert.rejects(
    new HomeRepo({ path: homeRepoPath }).init(),
    (error: unknown) =>
      error instanceof HomeRepoForeignRepositoryError &&
      canonicalPath(error.homeRepoPath) === canonicalPath(homeRepoPath),
  );

  assert.deepEqual(
    (await readdir(homeRepoPath, { recursive: true })).sort(),
    entriesBefore,
    "an unborn repository with a nested checkout must gain no Kuro file",
  );
  await assert.rejects(
    access(path.join(nestedRepo, "solo-engineer.md")),
    /ENOENT/,
    "no starter Agent may be written into the nested repository",
  );
  await assert.rejects(
    access(path.join(homeRepoPath, KURO_HOME_MARKER_PATH)),
    /ENOENT/,
    "no marker may be written into the refused repository",
  );
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "?? agents/",
    "nothing may be staged in the refused repository",
  );
});

test("an unborn repository holding only an interrupted marker temp file is adopted and recovered", async (t) => {
  const root = await makeTempDir("home-unborn-marker-temp");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  await mkdir(homeRepoPath, { recursive: true });
  await runGit(homeRepoPath, ["init", "--initial-branch=main"]);

  // A first boot crashed between writing the marker's temp file and renaming it,
  // so `kuro-home.yaml` itself never landed.
  const markerContent = starterFiles()[KURO_HOME_MARKER_PATH] ?? "";
  const markerTempPath = path.join(
    homeRepoPath,
    `${KURO_HOME_MARKER_PATH}.999.${randomUUID()}${TEMP_SUFFIX}`,
  );
  await writeFile(markerTempPath, markerContent, "utf8");

  const homeRepo = new HomeRepo({ path: homeRepoPath });
  await homeRepo.init();

  assert.match(
    (await homeRepo.headCommit()) ?? "",
    /^[0-9a-f]{40}$/,
    "an interrupted first boot must still produce an initial commit",
  );
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "recovery must end on a clean Home Repo",
  );
  await assert.rejects(
    access(markerTempPath),
    /ENOENT/,
    "the marker temp file must be swept once it has been recovered",
  );
  assert.equal(
    await readFile(path.join(homeRepoPath, KURO_HOME_MARKER_PATH), "utf8"),
    markerContent,
    "the recovered marker must be committed with Kuro's own content",
  );
  assert.ok(
    (await runGit(homeRepoPath, ["ls-files"]))
      .split("\n")
      .includes(KURO_HOME_MARKER_PATH),
    "the recovered marker must be tracked by the initial commit",
  );
});

test("init() never sweeps a temp-looking file that HEAD still tracks", async (t) => {
  const root = await makeTempDir("home-head-tracked-temp");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  await new HomeRepo({ path: homeRepoPath }).init();

  const relativePath = `agents/foo.123.${randomUUID()}${TEMP_SUFFIX}`;
  const target = path.join(homeRepoPath, relativePath);
  await writeFile(target, "tracked before the sweep", "utf8");
  await runGit(homeRepoPath, ["add", "--", relativePath]);
  await gitCommit(homeRepoPath, "test: commit a temp-looking file");

  // The user stages the removal and then recreates the file on disk: the index
  // no longer lists it, while HEAD still does.
  await runGit(homeRepoPath, ["rm", "--", relativePath]);
  await writeFile(target, "recreated after the staged removal", "utf8");

  await new HomeRepo({ path: homeRepoPath }).init();

  assert.equal(
    await readFile(target, "utf8"),
    "recreated after the staged removal",
    "a file HEAD still tracks must never be swept, even when the index does not list it",
  );
  assert.ok(
    (await runGit(homeRepoPath, ["ls-tree", "-r", "--name-only", "HEAD"]))
      .split("\n")
      .includes(relativePath),
    "the protected file must still be recorded in HEAD",
  );
});

test("init() commits a starter file an interrupted boot regenerated without committing", async (t) => {
  const root = await makeTempDir("home-regenerated-start");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const homeRepo = new HomeRepo({ path: homeRepoPath });
  await homeRepo.init();

  const relativePath = "habits/global/verify-before-done.md";
  const target = path.join(homeRepoPath, relativePath);
  const starterContent = starterFiles()[relativePath] ?? "";

  // The user customizes the tracked Habit and commits that edit.
  await writeFile(target, `${starterContent}\nUser customization.\n`, "utf8");
  await runGit(homeRepoPath, ["add", "--", relativePath]);
  await gitCommit(homeRepoPath, "chore: customize a Global Habit");

  // A boot then regenerated the starter and crashed before committing: the
  // working tree holds Kuro's exact content while HEAD still holds the edit.
  await writeFile(target, starterContent, "utf8");

  // A user edit whose content differs from Kuro's is not a crash leftover.
  const userEditedRelativePath = "habits/global/reviewable-diffs.md";
  const userEditedPath = path.join(homeRepoPath, userEditedRelativePath);
  const userContent = `${await readFile(userEditedPath, "utf8")}\n- Prefer squashing fixups before merging.\n`;
  await writeFile(userEditedPath, userContent, "utf8");

  await new HomeRepo({ path: homeRepoPath }).init();

  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain", "--", relativePath]),
    "",
    "the regenerated starter must be committed instead of left dirty",
  );
  assert.equal(
    await runGit(homeRepoPath, ["diff", "--name-only"]),
    userEditedRelativePath,
    "only the user's own edit may remain uncommitted",
  );
  assert.equal(await readFile(target, "utf8"), starterContent);
  assert.equal(await readFile(userEditedPath, "utf8"), userContent);
});

test("a retried registration commits a Solo Squad an interrupted retry regenerated", async (t) => {
  const root = await makeTempDir("home-regenerated-squad-retry");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);

  const homeRepo = new HomeRepo({ path: homeRepoPath });
  await homeRepo.init();
  const { project } = await homeRepo.registerProject({
    name: "Regenerated Solo Squad",
    path: businessRepo,
  });
  const squadRelativePath = `squads/${project.squad}.md`;
  const squadPath = path.join(homeRepoPath, squadRelativePath);
  const canonicalSquadContent = await readFile(squadPath, "utf8");

  // The user customizes the Zero-member Squad and commits that edit.
  await writeFile(
    squadPath,
    `${canonicalSquadContent}\nUser customization.\n`,
    "utf8",
  );
  await runGit(homeRepoPath, ["add", "--", squadRelativePath]);
  await gitCommit(homeRepoPath, "chore: customize the Solo Squad");

  // An earlier retry regenerated the Solo Squad and crashed before committing:
  // the file on disk is exactly Kuro's generated Solo Squad, HEAD is the edit.
  await writeFile(squadPath, canonicalSquadContent, "utf8");

  const retried = await homeRepo.registerProject({
    name: "Regenerated Solo Squad",
    path: businessRepo,
  });

  assert.equal(retried.created, false);
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "the regenerated Solo Squad must be committed instead of left dirty",
  );

  // A later manual edit is the user's own work and must stay uncommitted.
  const laterEdit = `${canonicalSquadContent}\nA later manual edit.\n`;
  await writeFile(squadPath, laterEdit, "utf8");
  const again = await homeRepo.registerProject({
    name: "Regenerated Solo Squad",
    path: businessRepo,
  });

  assert.equal(again.created, false);
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    `M ${squadRelativePath}`,
    "a manual edit must stay uncommitted for the user to review",
  );
  assert.equal(await readFile(squadPath, "utf8"), laterEdit);
});

test("a Home Repo write whose path runs through a nested Git repository is refused", async (t) => {
  const root = await makeTempDir("home-nested-write-path");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);
  const projectId = "squatted-project";
  const homeRepo = new HomeRepo({
    path: homeRepoPath,
    idFactory: () => projectId,
  });
  await homeRepo.init();

  // A nested checkout squats on the exact directory the Project binding would
  // be written into. The write path must be refused, never written through.
  const squattedDirectory = path.join(homeRepoPath, "projects", projectId);
  await mkdir(squattedDirectory, { recursive: true });
  await runGit(squattedDirectory, ["init", "--initial-branch=main"]);
  const entriesBefore = (
    await readdir(squattedDirectory, { recursive: true })
  ).sort();

  await assert.rejects(
    homeRepo.registerProject({ name: "Nested Checkout", path: businessRepo }),
    (error: unknown) =>
      error instanceof HomeRepoNestedInRepositoryError &&
      canonicalPath(error.enclosingRepositoryPath) ===
        canonicalPath(squattedDirectory),
  );

  assert.deepEqual(
    (await readdir(squattedDirectory, { recursive: true })).sort(),
    entriesBefore,
    "the nested repository must gain no Project binding file",
  );
  assert.deepEqual(
    await homeRepo.listProjects(),
    [],
    "no binding may be written through a nested repository",
  );
  assert.equal(await runGit(homeRepoPath, ["status", "--porcelain"]), "?? projects/");
});

test("a repository whose marker carries an unexpected key is refused as foreign", async (t) => {
  const root = await makeTempDir("home-marker-extra-key");
  t.after(() => removeDir(root));
  const businessRepo = await makeGitRepository(root);
  // The marker is an ownership proof, so it is validated strictly: an extra key
  // means this document was not written by Kuro and proves nothing.
  await writeFile(
    path.join(businessRepo, KURO_HOME_MARKER_PATH),
    "schema: kuro-home-repo\nversion: 1\nclaimedBy: someone-else\n",
    "utf8",
  );
  await runGit(businessRepo, ["add", "--all"]);
  await gitCommit(businessRepo, "chore: add a marker-shaped document");
  const businessBefore = await repositoryFingerprint(businessRepo);

  await assert.rejects(
    new HomeRepo({ path: businessRepo }).init(),
    (error: unknown) =>
      error instanceof HomeRepoForeignRepositoryError &&
      canonicalPath(error.homeRepoPath) === canonicalPath(businessRepo),
  );

  assert.deepEqual(
    await repositoryFingerprint(businessRepo),
    businessBefore,
    "a repository with a marker-shaped document must stay untouched",
  );
});

test("a reusable zero-member Squad is referenced, never regenerated, and survives a rolled-back registration", async (t) => {
  const root = await makeTempDir("home-reusable-squad");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);
  const projectId = "reusable-project";

  const homeRepo = new HomeRepo({
    path: homeRepoPath,
    idFactory: () => projectId,
  });
  await homeRepo.init();

  // A user-owned reusable Squad with zero members. Registering a Project that
  // points at it must reference this exact document.
  const reusableRelativePath = "squads/reusable-zero-squad.md";
  const reusableContent = `---\nid: reusable-zero-squad\nname: Reusable Zero\ndescription: A shared zero-member Squad\nleader: solo-engineer\nmembers: []\n---\n\nUser-maintained body.\n`;
  await writeFile(
    path.join(homeRepoPath, reusableRelativePath),
    reusableContent,
    "utf8",
  );
  await runGit(homeRepoPath, ["add", "--", reusableRelativePath]);
  await gitCommit(homeRepoPath, "chore: add a reusable zero-member Squad");

  const registered = await homeRepo.registerProject({
    name: "Reusable Project",
    path: businessRepo,
    squadId: "reusable-zero-squad",
  });
  assert.equal(registered.created, true);
  assert.equal(registered.project.mode, "solo");
  assert.equal(registered.project.squad, "reusable-zero-squad");
  assert.equal(
    await readFile(path.join(homeRepoPath, reusableRelativePath), "utf8"),
    reusableContent,
    "a reusable Squad document must never be overwritten",
  );
  assert.equal(
    await runGit(homeRepoPath, ["status", "--porcelain"]),
    "",
    "registering against a reusable Squad still commits only the binding",
  );

  // A crash between the binding write and its commit leaves the default
  // project.md on disk but outside HEAD; a retry commits it and leaves the
  // reusable Squad untouched.
  const projectRelativePath = `projects/${projectId}/project.md`;
  await runGit(homeRepoPath, ["rm", "--cached", "--", projectRelativePath]);
  await gitCommit(homeRepoPath, "chore: simulate an interrupted registration");
  const retried = await homeRepo.registerProject({
    name: "Reusable Project",
    path: businessRepo,
    squadId: "reusable-zero-squad",
  });
  assert.equal(retried.created, false);
  assert.equal(
    await runGit(homeRepoPath, ["ls-files", "--", projectRelativePath]),
    projectRelativePath,
    "a retry must commit the uncommitted project.md it found",
  );
  assert.equal(await runGit(homeRepoPath, ["status", "--porcelain"]), "");
  assert.equal(
    await readFile(path.join(homeRepoPath, reusableRelativePath), "utf8"),
    reusableContent,
  );
});

test("a failed registration bound to a reusable Squad never deletes that Squad", async (t) => {
  const root = await makeTempDir("home-reusable-rollback");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const businessRepo = await makeGitRepository(root);
  const projectId = "reusable-rollback-project";

  const homeRepo = new HomeRepo({
    path: homeRepoPath,
    idFactory: () => projectId,
  });
  await homeRepo.init();

  const reusableRelativePath = "squads/reusable-zero-squad.md";
  const reusableContent = `---\nid: reusable-zero-squad\nname: Reusable Zero\nleader: solo-engineer\nmembers: []\n---\n\nKeep me.\n`;
  await writeFile(
    path.join(homeRepoPath, reusableRelativePath),
    reusableContent,
    "utf8",
  );
  await runGit(homeRepoPath, ["add", "--", reusableRelativePath]);
  await gitCommit(homeRepoPath, "chore: add a reusable zero-member Squad");

  // A directory squatting on the binding's target path makes the atomic rename
  // fail after the Home Repo has been touched, forcing a rollback.
  await mkdir(path.join(homeRepoPath, "projects", projectId, "project.md"), {
    recursive: true,
  });

  await assert.rejects(
    homeRepo.registerProject({
      name: "Rollback Project",
      path: businessRepo,
      squadId: "reusable-zero-squad",
    }),
  );

  assert.equal(
    await readFile(path.join(homeRepoPath, reusableRelativePath), "utf8"),
    reusableContent,
    "rollback must never delete or rewrite a reusable Squad",
  );
  assert.equal(await runGit(homeRepoPath, ["status", "--porcelain"]), "");
});
