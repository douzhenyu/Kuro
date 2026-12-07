/**
 * The one import site for Kuro's hermetic Git plumbing (`control-plane.md` §4).
 * Split by concern — `exec` (environment, invocation), `workspace` (inspection),
 * `indexOps` (index/index-file state), `commit` (commits, reverts, patches) — and
 * re-exported here so callers never reach into a leaf file by accident.
 */
export * from "./exec.ts";
export * from "./workspace.ts";
export * from "./indexOps.ts";
export * from "./commit.ts";
