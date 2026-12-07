import {
  appendFileSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { RuntimeStore } from "../../src/kernel/db.ts";

/**
 * Child-process fixture: repeatedly tries to acquire the runtime store, proves
 * it is the only owner for a short window, then releases it so the next
 * contender can take over. Several of these run at once in `store.test.ts`, so
 * any inode split (or unlinked lock file) shows up as two owners observing each
 * other's PID and reporting `overlap`.
 */
const [stateDbPathArg, ownerFileArg, reportFileArg, attemptsArg] =
  process.argv.slice(2);
if (!stateDbPathArg || !ownerFileArg || !reportFileArg) {
  throw new Error(
    "lockHandoff requires <stateDbPath> <ownerFile> <reportFile> [attempts]",
  );
}
const stateDbPath = stateDbPathArg;
const ownerFile = ownerFileArg;
const reportFile = reportFileArg;
const attempts = Number.parseInt(attemptsArg ?? "500", 10);

function readOwner(): string {
  try {
    return readFileSync(ownerFile, "utf8").trim();
  } catch {
    return "";
  }
}

function report(result: string, detail: Record<string, unknown> = {}): void {
  appendFileSync(
    reportFile,
    `${JSON.stringify({ pid: process.pid, result, ...detail })}\n`,
    "utf8",
  );
}

for (let attempt = 0; attempt < attempts; attempt += 1) {
  let store: RuntimeStore | null = null;
  try {
    store = new RuntimeStore({ path: stateDbPath });
  } catch {
    // Another contender owns the store right now; try again shortly.
    await delay(2);
    continue;
  }

  const previous = readOwner();
  if (previous !== "" && previous !== String(process.pid)) {
    report("overlap", { previous });
    store.close();
    process.exit(1);
  }
  writeFileSync(ownerFile, String(process.pid), "utf8");
  await delay(20);
  const observed = readOwner();
  if (observed !== String(process.pid)) {
    store.close();
    report("overlap", { observed });
    process.exit(1);
  }
  // Clear before releasing the lock, so the next owner never sees a stale PID.
  writeFileSync(ownerFile, "", "utf8");
  store.close();
  report("ok", { attempt });
  process.exit(0);
}

report("exhausted");
process.exit(1);
