# @kuro/daemon

The local TypeScript control plane (ADR-0002, ADR-0007). It owns Mission state,
Home Repo commits, Harness discovery, and the local HTTP/SSE API.

## Run

```bash
node apps/daemon/src/main.ts
# or, from the repo root:
pnpm dev:daemon
```

Defaults:

| Setting | Default | Env override |
| --- | --- | --- |
| Home Repo | `~/kuro-home` | `KURO_HOME_REPO` |
| Runtime store | `~/.kuro/state.db` | `KURO_STATE_DB` |
| Bind host | `127.0.0.1` | `KURO_HOST` |
| Port | `4317` | `KURO_PORT` (0 = ephemeral) |

The runtime store may not live inside the Home Repo, inside a registered Project
repository, or inside **any** other Git repository Kuro has not been told about
(symlink aliases are canonicalized and rejected too): the Daemon inspects the
nearest existing ancestor of `${KURO_STATE_DB}` with `git rev-parse
--show-toplevel` and refuses to boot with `RuntimeStoreIsolationError` before it
creates a single directory or SQLite file, and Project registration rejects a
repository that would contain `${KURO_STATE_DB}`. A Home Repo path nested inside
another Git repository is rejected before any starter file is written or
committed, and registering the Home Repo itself as a Project fails with
`ProjectPathConflictError` (HTTP 400 `project_path_conflict`). Home Repo writes
are `lstat`-checked segment by segment, so a pre-existing symlinked subdirectory
cannot redirect a seed or Project binding into a business repository
(`HomeRepoSymlinkEscapeError`), and every Home Repo file is written through a
temp file in the same directory plus `rename`, so an interrupted write can never
leave a truncated document behind. Before the first Home Repo commit an existing
seed that no longer parses against its schema is rewritten, and a retried
registration repairs a `project.md` whose Solo Squad document never landed
(rather than returning a binding no Mission can execute). A failed registration
rolls back both files, and cleanup failures never mask the original error. Every
Git child process runs with a sanitized environment: `GIT_DIR`, `GIT_WORK_TREE`,
`GIT_INDEX_FILE`, and the other repository-locating `GIT_*` variables inherited
from a shell or a Git hook are deleted, so staging and committing can only ever
touch the directories Kuro was explicitly given. Commits run with
`core.hooksPath` pointed at the empty device, so no repository hook can execute
inside Kuro — `/dev/null` is a character device and can never become a hooks
directory.

Exactly one Daemon may own a runtime store at a time. Ownership is SQLite-native
(ADR-0009): the store is opened with `PRAGMA locking_mode = EXCLUSIVE` and a
`BEGIN IMMEDIATE` schema transaction, so the OS-kernel inode lock is held before
any row is read or written. A second Daemon — same process, separate process, or
symlink alias — fails fast with `DaemonAlreadyRunningError` before in-flight work
is marked interrupted, and an abruptly killed Daemon releases everything with no
stale lock file, symlink, or reclaim directory of any kind.

Harness discovery runs before Home Repo seeding, so the starter Agents bind to a
locally usable Harness (Solo Engineer prefers `claude`, Code Reviewer prefers
`codex`, Researcher prefers `opencode`, with the first available Harness as the
fallback). Existing Agent documents are never rewritten.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Liveness plus Home Repo commit and runtime store paths |
| GET | `/api/home-repo` | Parsed Habits, Agents, Squads, and Project bindings |
| GET | `/api/harnesses` | Discovered Harnesses with versions and `HarnessCapabilities` |
| GET/POST | `/api/projects` | List or register a local Git repository as a Project |
| GET | `/api/projects/:id` | Read one Project binding |
| GET/POST | `/api/missions` | List or start a single-turn Solo Mission |
| GET | `/api/missions/:id` | Persisted Mission, Tasks, Worker Runs, and events |
| GET | `/api/missions/:id/events` | SSE replay + live structured events |

All request bodies are validated with Zod. `404`/`400` responses use a consistent
`{ error: { code, message, issues? } }` shape.

## Execution boundary

Ticket #2 runs one non-interactive, **read-only** turn per Worker Run. Isolated
worktrees and interactive approval gates arrive in later tickets.

| Harness | Command shape | Read-only boundary |
| --- | --- | --- |
| Claude Code | `-p --verbose --output-format stream-json --permission-mode plan --tools Read,Grep,Glob --safe-mode --disallowedTools mcp__* --settings <disableAllHooks + plansDirectory> --no-session-persistence --disable-slash-commands --setting-sources user --append-system-prompt <instructions> <objective>` | Plan mode plus a read-only tool allowlist (no `Write`, `Edit`, `NotebookEdit`, or `Bash`); `--safe-mode` disables every user/repository customisation (MCP servers, hooks, plugins, skills, custom commands) while keeping auth and built-in tools intact; every `mcp__*` tool is additionally denied with `--disallowedTools`; `plansDirectory` pinned outside any repository; no session writes, no project slash commands/skills. `--strict-mcp-config` is deliberately not passed: it makes Claude exit at startup on machines with an enterprise `managed-mcp.json`, which `--safe-mode` handles cleanly instead |
| Codex | `exec --sandbox read-only --json <prompt with role, instructions, objective>` | Read-only sandbox |
| OpenCode | `run --pure --format json --agent plan <prompt>` | `--pure` disables external/project plugins; plan agent plus `OPENCODE_PERMISSION` denies edit, shell, web, task, and external-directory access |
| Pi | `-p --mode json --no-session --no-mcp --no-extensions --no-skills --tools read,grep,find,ls --append-system-prompt <instructions> <objective>` | Read-only tool allowlist, no session files, no MCP/extensions/skills |

No CLI can load project-local executable plugins, hooks, extensions, skills, or
MCP servers during Ticket #2's read-only Solo run: Claude runs with both
`--safe-mode` and a `mcp__*` deny list (so an enterprise policy that re-enables a
server is still refused), which avoids the startup failure `--strict-mcp-config`
causes on `managed-mcp.json` machines. Plan mode alone is not the boundary: a
user-level Claude `plansDirectory` could redirect plan-file writes into the
target business repository, so `--settings` disables all hooks and pins the plans
directory under the OS temp directory (`kuro-claude-plans`) while `--tools`
removes every tool that can write. A terminal `completed`/`failed` event is
yielded only after the child process has actually exited: the adapter tracks
`exit` separately from `close`, so a descendant process that inherits stderr can
neither mask a voluntary non-zero exit nor hang the Worker Run. Aborting or
breaking out of `run()` sends `SIGTERM` (escalating to `SIGKILL`) and awaits the
exit, so no orphan CLI process outlives a Mission.

Each CLI's line-delimited JSON is parsed into structured `HarnessStreamEvent`
items (`output`, `tool`, `token_usage`, terminal `completed`/`failed`), with
partial lines buffered across stdout chunks and plain text falling back to
`output`. Declared `HarnessCapabilities` describe only what this adapter really
does today: `sessionResume`, `liveInterjection`, and `mcpTools` are `false`;
`streaming`, `gracefulCancel`, `structuredEvents`, `tokenUsage`, and
`permissionControl` are `true` (fixed read-only enforcement, not interactive
approval).

## Storage split

- **Home Repo** (`git`): starter Global Habits, reusable Agents, Squads, and
  `projects/<id>/project.md` bindings. Committed as clean, human-readable
  commits. Target business repositories are read-only.
- **Runtime store** (`node:sqlite`): Missions, Tasks, Worker Runs, and ordered
  execution events. A terminal Mission/Task/Worker Run transition and every event
  describing it commit in one `BEGIN IMMEDIATE` transaction, and the events are
  published to SSE only after that commit, so a crash can never leave a terminal
  Mission without its terminal event. On startup any in-flight row is marked
  `interrupted` with a recovery event (ADR-0009), inside the same kind of
  transaction and only after exclusive ownership is established.

## Tests

```bash
# Default suite: fully deterministic, 0 skipped tests, and 0 host CLI calls.
# Harness descriptors are derived from injected FakeHarnessAdapter instances.
pnpm test

# Opt-in: requires all four real CLIs on this developer machine's PATH.
pnpm test:cli   # apps/daemon/test/cli/realCliDiscovery.test.ts
```

Integration tests use real temporary Git repositories (business + Home Repo),
real SQLite, real temporary CLI executables, and a real ephemeral HTTP/SSE
server. `FakeHarnessAdapter` is the only mocked execution seam; adapter parsing
is exercised with injected spawns and temporary scripts. Only the opt-in
`test/cli` suite probes the host `PATH` or executes locally installed CLIs.
