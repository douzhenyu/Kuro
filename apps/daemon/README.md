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
| Context Budget | `4000` tokens | `KURO_CONTEXT_CAP_TOKENS` |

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
and kernel-enforced (ADR-0009): `<state.db>.lock.db` is a tiny second database
whose only job is to hold one `BEGIN EXCLUSIVE` transaction for the life of the
Daemon. A second Daemon — same process, separate process, or symlink alias —
fails fast with `DaemonAlreadyRunningError` before in-flight work is marked
interrupted, and an abruptly killed Daemon releases the OS lock immediately with
no PID file to reap and no stale-lock race to lose. `PRAGMA locking_mode =
EXCLUSIVE` on the state database itself is deliberately not used: WAL mode under
Node 26 checkpoints an idle connection and drops that cross-process lock while the
handle is still open.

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
| GET/POST | `/api/projects` | List or register a local Git repository as a Project (Solo Agent or Squad, optional worktree `setupHook`) |
| GET | `/api/projects/:id` | Read one Project binding |
| GET/POST | `/api/missions` | List or start a Solo or Squad Mission |
| GET | `/api/missions/:id` | Persisted Mission, Tasks, Worker Runs, ChangeSets, Friction, and events |
| ALL | `/mcp/missions/:id` | Mission-scoped Commander MCP endpoint (`squad_list`, `worker_dispatch`, `worker_status`, `worker_cancel`, `artifact_inspect`) |
| GET | `/api/missions/:id/worker-runs` | Worker Run attempts with their Context Snapshot, worktree, branch, and attempt number |
| GET | `/api/missions/:id/changesets` | Commit-bounded ChangeSets produced by the Mission |
| GET | `/api/missions/:id/changesets/:changeSetId` | Inspect one ChangeSet (`baseCommit`, `headCommit`, `changedFiles`, `diffStat`, `patch`) |
| GET | `/api/missions/:id/worker-runs/:workerRunId/changeset` | The ChangeSet one Worker Run produced |
| GET | `/api/missions/:id/friction` | Structured Friction evidence recorded for the Mission |
| GET/POST | `/api/missions/:id/turns` | List canonical turns or run a follow-up Leader turn (native resume or Handoff Packet fallback) |
| GET | `/api/missions/:id/brief` | Read the Daemon-maintained Mission Brief |
| GET/POST | `/api/missions/:id/pins` | List or manually add Mission Pins |
| PATCH/DELETE | `/api/missions/:id/pins/:pinId` | Lock/unlock or remove a Mission Pin on demand |
| GET | `/api/missions/:id/handoff-packets` | List persisted Handoff Packets |
| GET | `/api/missions/:id/context-snapshots` | List immutable Context Snapshots |
| GET | `/api/missions/:id/context-snapshots/:snapshotId` | Read one immutable Context Snapshot |
| GET | `/api/missions/:id/events` | SSE replay + live structured events |

All request bodies are validated with Zod. `404`/`400`/`409` responses use a consistent
`{ error: { code, message, issues? } }` shape.

## Execution boundary

A Solo Mission runs one non-interactive, read-only turn. A Squad Mission runs its
Leader Session with a Mission-scoped Commander MCP endpoint; the Leader dispatches
Worker Run attempts through that endpoint and spends no Tokens re-implementing the
work itself. Every writable Worker Run executes in a Daemon-managed Git worktree
(created by `git worktree add` from the Project's current HEAD) prepared by the
Project's optional `setupHook`, and delivers a commit-bounded ChangeSet on
`kuro/<missionId>/<workerRunId>`; the Project's own checkout and HEAD are never
touched. Worktrees and branches are keyed by **Worker Run**, so two Tasks
dispatched to the same Agent can never collide. A setup hook's non-ignored files
and symlinks are fingerprinted after it runs, so an untouched setup artifact is
never staged into the Agent's ChangeSet, and a non-empty `writeScope` is enforced
before anything is persisted. Cancelled, failed, timed-out, and out-of-scope
attempts release their checkout and branch and append a Friction record.
Interactive approval gates arrive in a later ticket.

The Commander endpoint (`/mcp/missions/:missionId`) is closed by default: each
Leader turn mints a cryptographically random bearer token into the Leader's
generated MCP config and revokes it when that turn ends, requests are matched
against the token of *their* Mission in constant time, non-loopback `Origin`
headers are refused, and Solo or settled Missions expose no Commander surface.
Same-Harness follow-up turns prefer native session resume when the Harness declares
`sessionResume: true`; switching Harnesses or failing to resume automatically compiles
and injects a `Handoff Packet` from the Daemon's canonical transcript.

| Harness | Command shape | Read-only boundary |
| --- | --- | --- |
| Claude Code | `-p --verbose --output-format stream-json --permission-mode <plan\|acceptEdits> --tools <Read,Grep,Glob\|Read,Edit,Write,Glob,Grep,Bash> [--safe-mode --disallowedTools mcp__* \| --strict-mcp-config --mcp-config <Commander> --allowedTools <5 mcp__kuro-commander__* tools>] --settings <disableAllHooks + plansDirectory> [--resume <sessionId>] --disable-slash-commands --setting-sources user --append-system-prompt <instructions> <prompt>` | Read-only turns use plan mode plus the read-only tool allowlist and `--safe-mode`; every `mcp__*` tool is additionally denied. A Squad Leader Session pins exactly Kuro's Commander with `--strict-mcp-config --mcp-config` (bearer header included) and pre-approves its five tools; a writable Worker Run uses `acceptEdits` and the file/shell tool set inside its disposable worktree. `plansDirectory` is pinned outside any repository and no project slash commands/skills load. Declares `sessionResume: true` and `mcpTools: true` |
| Codex | `exec --sandbox <read-only\|workspace-write> --json <prompt>` | Read-only sandbox for read-only turns; a writable Worker Run gets Codex's `workspace-write` sandbox inside its disposable worktree |
| OpenCode | `run --pure --format json --agent <plan\|build> <prompt>` | `--pure` disables external/project plugins; `OPENCODE_PERMISSION` denies every mutating tool for `plan` and allows edit/shell only for `build` (still no web, task, or external-directory access) |
| Pi | `-p --mode json --no-session --no-mcp --no-extensions --no-skills --tools <read,grep,find,ls\|read,edit,write,bash,grep,find,ls> --append-system-prompt <instructions> <prompt>` | Read-only tool allowlist for read-only turns; the writable set for a Worker Run. No session files, MCP, extensions, or skills |

No CLI can load project-local executable plugins, hooks, extensions, skills, or
MCP servers during read-only Solo/follow-up runs: Claude runs with both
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
items (`output`, `session_started`, `tool`, `token_usage`, terminal `completed`/`failed`),
with partial lines buffered across stdout chunks and plain text falling back to
`output`. Declared `HarnessCapabilities` describe only what each adapter really
does today: Claude Code declares `sessionResume: true` while `codex`, `opencode`,
and `pi` declare `sessionResume: false` (falling back to Handoff Packets);
`liveInterjection` is `false` across all Harnesses and only Claude Code declares
`mcpTools: true` (the Commander Leader path); `streaming`,
`gracefulCancel`, `structuredEvents`, `tokenUsage`, and `permissionControl` are
`true` (each Harness can honor both the read-only and `workspace-write` boundary,
though interactive approval is still not offered).

## Storage split

- **Home Repo** (`git`): starter Global Habits, reusable Agents, Squads, optional
  Skills, and `projects/<id>/project.md` bindings. Committed as clean,
  human-readable commits. Target business repositories are read-only, and
  Context Budget filtering never deletes Habits from the Home Repo.
- **Daemon worktrees** (`git worktree`, disposable): one tree per writable Worker
  Run attempt under `<state dir>/worktrees/<storeName>/<missionId>/<workerRunId>`,
  prepared by the Project's `setupHook`. A Daemon-owned marker file proves the
  root is Kuro's before it is swept, only managed subdirectories are removed, and
  interrupted attempts without a persisted ChangeSet have their checkout and
  branch reclaimed on boot.
- **Runtime store** (`node:sqlite`): Missions, Tasks, Worker Runs, ChangeSets,
  Friction evidence, ordered
  execution events, canonical Mission turns, Mission Briefs, Mission Pins,
  native Harness session handles, Handoff Packets, and append-only immutable
  Context Snapshots (protected against `UPDATE`/`DELETE` by SQLite triggers).
  A terminal Mission/Task/Worker Run transition and every event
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

Integration tests use real temporary Git repositories (business + Home Repo + Git
worktrees), real SQLite, a real `@modelcontextprotocol/sdk` MCP server/client
transport, real temporary CLI executables, and a real ephemeral HTTP/SSE server. `FakeHarnessAdapter` is the only mocked execution seam; adapter parsing
is exercised with injected spawns and temporary scripts. Only the opt-in
`test/cli` suite probes the host `PATH` or executes locally installed CLIs.
