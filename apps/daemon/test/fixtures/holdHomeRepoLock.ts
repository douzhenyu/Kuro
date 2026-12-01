import { writeFileSync } from "node:fs";
import { HomeRepoProcessLock } from "../../src/homeRepo.ts";

/**
 * Child-process fixture: takes the kernel-enforced Home Repo lock and holds it
 * until it is killed. `ready` is written only after acquisition, so the parent
 * never races "spawned" against "holding".
 */
const [gitDirectory, readyFile] = process.argv.slice(2);
if (!gitDirectory || !readyFile) {
  throw new Error("holdHomeRepoLock requires <gitDirectory> <readyFile>");
}
const release = await new HomeRepoProcessLock(gitDirectory, 30_000).acquire();
writeFileSync(readyFile, String(process.pid), "utf8");
process.on("SIGTERM", () => {
  void release().finally(() => process.exit(0));
});
setInterval(() => {}, 1000);
