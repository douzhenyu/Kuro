import assert from "node:assert/strict";
import { access, readFile, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createDaemon, RuntimeStoreIsolationError } from "../src/daemon.ts";
import {
  makeGitRepository,
  makeTempDir,
  removeDir,
  repositoryFingerprint,
  runGit,
} from "./helpers.ts";

test("starting the Daemon initializes a clean Home Repo with starter Global Habits, Agents, and a Squad", async (t) => {
  const root = await makeTempDir("home-bootstrap");
  t.after(() => removeDir(root));
  const homeRepoPath = path.join(root, "kuro-home");
  const stateDbPath = path.join(root, ".kuro", "state.db");
  const businessRepo = await makeGitRepository(root);
  const businessBefore = await repositoryFingerprint(businessRepo);

  const daemon = await createDaemon({ homeRepoPath, stateDbPath });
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

  assert.equal(snapshot.agents.length, 3);
  const soloEngineer = snapshot.agents.find(
    (agent) => agent.id === "solo-engineer",
  );
  assert.ok(soloEngineer, "reusable default Agent definitions must be seeded");
  assert.equal(soloEngineer.harness, "claude");
  assert.ok(soloEngineer.instructions.length > 0);

  const starterSquad = snapshot.squads.find(
    (squad) => squad.id === "starter-squad",
  );
  assert.ok(starterSquad, "a starter Squad must be seeded");
  assert.equal(starterSquad.leader, "solo-engineer");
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

  const daemon = await createDaemon({ homeRepoPath, stateDbPath });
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

  const daemon = await createDaemon({ homeRepoPath, stateDbPath });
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

  const first = await createDaemon({ homeRepoPath, stateDbPath });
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
  const second = await createDaemon({ homeRepoPath, stateDbPath });
  t.after(() => second.stop());

  assert.equal(await second.homeRepo.headCommit(), head);
  assert.equal((await second.homeRepo.snapshot()).habits.length, files.habits.length);
  assert.match(await readFile(deletedHabit, "utf8"), /verify-before-done/);
  assert.equal(await runGit(homeRepoPath, ["status", "--porcelain"]), "");
});
