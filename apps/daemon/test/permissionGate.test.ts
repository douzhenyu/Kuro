import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { EventLog } from "../src/kernel/eventLog.ts";
import { RuntimeStore } from "../src/kernel/db.ts";
import { PermissionGateService } from "../src/runtime/permissionGate.ts";
import { makeTempDir, removeDir } from "./helpers.ts";

/**
 * `permission_requests` survives the ADR-0016 rename from `mission_id` to
 * `thread_id`. An upgraded `~/.kuro/state.db` must never crash on the new index
 * nor silently drop the historical rows.
 */

test("an old mission_id permission_requests table is migrated and its rows survive", async (t) => {
  const root = await makeTempDir("kuro-permission-migration");
  const store = new RuntimeStore({ path: path.join(root, "state.db") });
  t.after(async () => {
    store.close();
    await removeDir(root);
  });

  const db = store.rawDb();
  // The pre-ADR-0016 shape: keyed by `mission_id`, with no `thread_id` at all.
  db.exec(`
    CREATE TABLE permission_requests (
      id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      action TEXT NOT NULL,
      reason TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  db.prepare(
    "INSERT INTO permission_requests (id, mission_id, kind, action, reason, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "req_legacy",
    "mis_legacy",
    "command",
    "rm -rf build",
    "clean the build directory",
    "allowed",
    "2025-01-01T00:00:00.000Z",
  );

  const eventLog = new EventLog(db);
  new PermissionGateService({ db, eventLog });

  const legacyRows = db
    .prepare(
      "SELECT id, mission_id, action, state FROM permission_requests_legacy",
    )
    .all() as { id: string; mission_id: string; action: string; state: string }[];
  assert.equal(legacyRows.length, 1);
  assert.deepEqual({ ...legacyRows[0] }, {
    id: "req_legacy",
    mission_id: "mis_legacy",
    action: "rm -rf build",
    state: "allowed",
  });

  // The current table exists with the new shape and no carried-over rows.
  const columns = (
    db.prepare("PRAGMA table_info(permission_requests)").all() as {
      name: string;
    }[]
  ).map((column) => column.name);
  assert.ok(columns.includes("thread_id"));
  assert.equal(columns.includes("mission_id"), false);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM permission_requests").get()?.n,
    0,
  );

  // Re-instantiating the service (a restart) is a no-op, not a second rename.
  new PermissionGateService({ db, eventLog });
  assert.equal(
    db
      .prepare("SELECT COUNT(*) AS n FROM permission_requests_legacy")
      .get()?.n,
    1,
  );
});
