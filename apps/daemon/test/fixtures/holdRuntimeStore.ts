import { writeFileSync } from "node:fs";
import { RuntimeStore } from "../../src/kernel/db.ts";

/**
 * Child-process fixture: owns the runtime store until the parent SIGKILLs it.
 * Proves SQLite's kernel-level ownership lock is released on abrupt exit.
 */
const [stateDbPath, readyMarkerPath] = process.argv.slice(2);
if (!stateDbPath || !readyMarkerPath) {
  throw new Error("holdRuntimeStore requires <stateDbPath> <readyMarkerPath>");
}

const store = new RuntimeStore({ path: stateDbPath });
store.rawDb().exec("CREATE TABLE IF NOT EXISTS fixture (id INTEGER PRIMARY KEY, note TEXT NOT NULL)");
store.rawDb().prepare("INSERT INTO fixture (note) VALUES (?)").run("held by a live Daemon");

writeFileSync(readyMarkerPath, JSON.stringify({ pid: process.pid }), "utf8");

// Hold the process — and a live reference to the store, so its kernel-level
// ownership lock cannot be finalized — open until SIGKILL.
setInterval(() => {
  store.rawDb().prepare("SELECT COUNT(*) AS total FROM fixture").get();
}, 1_000);
