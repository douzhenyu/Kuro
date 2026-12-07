import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { waitFor } from "./helpers.ts";
import { DaemonAlreadyRunningError, RuntimeStore } from "../src/kernel/db.ts";

function withTempDir(fn: (root: string) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), "kuro-store-"));
  return Promise.resolve(fn(root)).finally(() => rmSync(root, { recursive: true, force: true }));
}

test("withTransaction commits every statement together", () => {
  const store = new RuntimeStore({ path: ":memory:" });
  try {
    store.rawDb().exec("CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT NOT NULL)");
    store.withTransaction(() => {
      store.rawDb().prepare("INSERT INTO t (note) VALUES (?)").run("one");
      store.rawDb().prepare("INSERT INTO t (note) VALUES (?)").run("two");
    });
    assert.equal(store.rawDb().prepare("SELECT COUNT(*) AS n FROM t").get()?.n, 2);
  } finally {
    store.close();
  }
});

test("withTransaction rolls back when the work throws", () => {
  const store = new RuntimeStore({ path: ":memory:" });
  try {
    store.rawDb().exec("CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT NOT NULL)");
    assert.throws(() => store.withTransaction(() => {
      store.rawDb().prepare("INSERT INTO t (note) VALUES (?)").run("lost");
      throw new Error("boom");
    }), /boom/);
    assert.equal(store.rawDb().prepare("SELECT COUNT(*) AS n FROM t").get()?.n, 0);
  } finally {
    store.close();
  }
});

test("a second store on the same path is refused while the first is open", async () => {
  await withTempDir((root) => {
    const dbPath = path.join(root, "state.db");
    const first = new RuntimeStore({ path: dbPath });
    try {
      assert.throws(() => new RuntimeStore({ path: dbPath }), DaemonAlreadyRunningError);
    } finally {
      first.close();
    }
    // Closing releases the kernel lock, so a restart succeeds.
    const second = new RuntimeStore({ path: dbPath });
    second.close();
  });
});

test("SIGKILL releases the ownership lock so a new Daemon can boot", async () => {
  await withTempDir(async (root) => {
    const dbPath = path.join(root, "state.db");
    const marker = path.join(root, "ready.json");
    const child = spawn(process.execPath, [path.join(import.meta.dirname, "fixtures", "holdRuntimeStore.ts"), dbPath, marker], {
      stdio: "ignore",
    });
    try {
      await waitFor(async () => (await import("node:fs/promises").then((fs) => fs.readFile(marker, "utf8").catch(() => null))), {
        label: "the child store to take ownership",
      });
      assert.throws(() => new RuntimeStore({ path: dbPath }), DaemonAlreadyRunningError);
      child.kill("SIGKILL");
      await once(child, "exit");
      const restarted = new RuntimeStore({ path: dbPath });
      restarted.close();
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });
});
