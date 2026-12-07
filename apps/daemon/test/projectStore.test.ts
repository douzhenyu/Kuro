import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  ProjectNotFoundError,
  ProjectPathConflictError,
  ProjectPathNotRepositoryError,
  ProjectStore,
} from "../src/workspace/projectStore.ts";
import { canonicalPath } from "../src/kernel/paths.ts";
import { makeGitRepository, makeTempDir, removeDir } from "./helpers.ts";

function newStore(
  options: { stateDbPath?: string; now?: () => string; idFactory?: () => string } = {},
): ProjectStore {
  return new ProjectStore(new DatabaseSync(":memory:"), options);
}

test("create registers a repository by its canonical top level", async (t) => {
  const root = await makeTempDir("project-store");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root);
  const store = newStore({ now: () => "2024-05-01T00:00:00.000Z" });

  const project = await store.create({
    name: "Business Repo",
    path: path.join(repo, "src-nested-does-not-exist"),
    sharedDirectories: ["node_modules"],
    setupHook: "pnpm install",
  });

  assert.equal(
    project.path,
    canonicalPath(repo),
    "a subdirectory registers as the canonical repository top level",
  );
  assert.equal(project.name, "Business Repo");
  assert.equal(project.defaultHarness, "claude");
  assert.equal(project.setupHook, "pnpm install");
  assert.deepEqual(project.sharedDirectories, ["node_modules"]);
  assert.equal(project.createdAt, "2024-05-01T00:00:00.000Z");
  assert.equal(project.updatedAt, project.createdAt);
  assert.equal(project.id, "business-repo");

  assert.deepEqual(store.get(project.id), project);
  assert.deepEqual(store.require(project.id), project);
  assert.deepEqual(store.getByPath(repo), project);
  assert.equal(store.getByPath(path.join(root, "elsewhere")), null);
});

test("a directory outside a Git work tree is refused with a 400", async (t) => {
  const root = await makeTempDir("project-store-not-git");
  t.after(() => removeDir(root));
  const plain = path.join(root, "plain");
  await mkdir(plain);
  const store = newStore();

  await assert.rejects(
    () => store.create({ name: "Plain", path: plain }),
    (error: unknown) => {
      assert.ok(error instanceof ProjectPathNotRepositoryError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "project_not_repository");
      assert.equal(error.projectPath, plain);
      return true;
    },
  );
  assert.equal(store.list().length, 0);
});

test("the same canonical path can never be registered twice", async (t) => {
  const root = await makeTempDir("project-store-duplicate");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root);
  const store = newStore();

  await store.create({ name: "First", path: repo });
  for (const duplicate of [repo, `${repo}${path.sep}.`, path.join(repo, "..", path.basename(repo))]) {
    await assert.rejects(
      () => store.create({ name: "Second", path: duplicate }),
      (error: unknown) => {
        assert.ok(error instanceof ProjectPathConflictError);
        assert.equal(error.status, 409);
        assert.equal(error.code, "project_path_conflict");
        return true;
      },
    );
  }
  assert.equal(store.list().length, 1);
});

test("update rewrites only the given fields and delete forgets the Project", async (t) => {
  const root = await makeTempDir("project-store-update");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root);
  let tick = 0;
  const store = newStore({
    now: () => `2024-06-0${++tick}T00:00:00.000Z`,
  });

  const created = await store.create({ name: "Repo", path: repo });
  const updated = store.update(created.id, {
    name: "Renamed",
    defaultHarness: "codex",
    setupHook: null,
    sharedDirectories: ["node_modules", ".cache"],
  });
  assert.equal(updated.name, "Renamed");
  assert.equal(updated.defaultHarness, "codex");
  assert.equal(updated.setupHook, null);
  assert.deepEqual(updated.sharedDirectories, ["node_modules", ".cache"]);
  assert.equal(updated.path, created.path, "the path is immutable");
  assert.notEqual(updated.updatedAt, created.updatedAt);

  // An empty patch leaves everything but the clock alone.
  const untouched = store.update(created.id, {});
  assert.equal(untouched.name, "Renamed");
  assert.deepEqual(untouched.sharedDirectories, ["node_modules", ".cache"]);

  store.delete(created.id);
  assert.equal(store.get(created.id), null);
  assert.deepEqual(store.list(), []);
  assert.throws(() => store.delete(created.id), ProjectNotFoundError);
  assert.throws(() => store.require(created.id), ProjectNotFoundError);
});

test("list is ordered by creation time", async (t) => {
  const root = await makeTempDir("project-store-list");
  t.after(() => removeDir(root));
  const first = await makeGitRepository(root, "first-repo");
  const second = await makeGitRepository(root, "second-repo");
  let tick = 0;
  const store = newStore({ now: () => `2024-07-0${++tick}T00:00:00.000Z` });

  await store.create({ name: "First", path: first });
  await store.create({ name: "Second", path: second });
  assert.deepEqual(
    store.list().map((project) => project.name),
    ["First", "Second"],
  );
});

test("a store nested inside a Project (or a Project inside the store) is refused", async (t) => {
  const root = await makeTempDir("project-store-isolation");
  t.after(() => removeDir(root));
  const repo = await makeGitRepository(root);

  const insideProject = newStore({
    stateDbPath: path.join(repo, ".kuro", "state.db"),
  });
  await assert.rejects(
    () => insideProject.create({ name: "Repo", path: repo }),
    /runtime_store_isolation|must not live inside/,
  );

  const stateDirectory = path.join(root, "state");
  await mkdir(path.join(stateDirectory, "checkout"), { recursive: true });
  const projectInsideStore = await makeGitRepository(
    path.join(stateDirectory, "checkout"),
    "repo",
  );
  const storeFirst = newStore({ stateDbPath: path.join(stateDirectory, "state.db") });
  await assert.rejects(
    () => storeFirst.create({ name: "Repo", path: projectInsideStore }),
    /runtime_store_isolation|must not live inside/,
  );
  await rm(stateDirectory, { recursive: true, force: true });
});
