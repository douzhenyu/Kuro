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
| External Skills (read-only) | `~/.agents/skills` | `KURO_EXTERNAL_SKILLS_DIRS` (path-delimiter separated) |
| Control token file | `control.token` beside the runtime store | `KURO_CONTROL_TOKEN_FILE` |
| Control token value | minted per Daemon (`randomBytes(32)`) | `KURO_CONTROL_TOKEN` |
| Harness discovery | `local` (probes the host PATH once at boot) | `KURO_HARNESS_DISCOVERY` (`local`/`none`), or `KURO_SKIP_HARNESS_DISCOVERY=1` |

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
and kernel-enforced (ADR-0009): `<state.db>.kuro-lock` is a tiny second database
whose only job is to hold one `BEGIN EXCLUSIVE` transaction for the life of the
Daemon. The sidecar never ends in `.db` (so it can never collide with a profile
database literally named `state.db.lock.db`) and is deliberately **never
unlinked**: removing a lock file after closing it splits the inode, letting one
process hold the old inode while another "acquires" a fresh one at the same path.
A second Daemon — same process, separate process, or symlink alias — fails fast
with `DaemonAlreadyRunningError` before in-flight work is marked interrupted, and
an abruptly killed Daemon releases the OS lock immediately with no PID file to
reap and no stale-lock race to lose. `PRAGMA locking_mode = EXCLUSIVE` on the
state database itself is deliberately not used: WAL mode under Node 26
checkpoints an idle connection and drops that cross-process lock while the handle
is still open.

Harness discovery runs before Home Repo seeding, so the starter Agents bind to a
locally usable Harness (Solo Engineer prefers `claude`, Code Reviewer prefers
`codex`, Researcher prefers `opencode`, with the first available Harness as the
fallback). Existing Agent documents are never rewritten.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Liveness plus Home Repo commit and runtime store paths |
| GET | `/api/home-repo` | Live Home Repo snapshot: Habits, merged Skills, Agents, Squads, Project notes, paths, and HEAD |
| GET/POST | `/api/agents` | List or create a reusable Agent (`model`, `args`, `worktreePreference`, …) |
| GET/PUT/DELETE | `/api/agents/:id` | Read, replace, or delete one Agent (409 when referenced by a Squad or Project) |
| POST | `/api/agents/:id/duplicate` | Duplicate an Agent under a new id/name |
| GET/POST | `/api/squads` | List or create a reusable Squad (one Leader, 0..N members) |
| GET/PUT/DELETE | `/api/squads/:id` | Read, replace, or delete one Squad (409 when bound to a Project) |
| GET/PATCH | `/api/habits/:id` | Read (via `/api/habits`) or lock/unlock a Habit |
| GET | `/api/skills` | Merged Home Repo + read-only external Skills with override precedence |
| GET | `/api/harnesses` | Discovered Harnesses with versions and `HarnessCapabilities` |
| GET/POST | `/api/projects` | List or register a local Git repository as a Project (Solo Agent or Squad, optional worktree `setupHook`) |
| GET | `/api/projects/:id` | Read one Project binding |
| GET | `/api/projects/:id/notes` | Markdown notes stored beside a Project binding in the Home Repo |
| GET/POST | `/api/missions` | List or start a Solo or Squad Mission |
| GET | `/api/missions/:id` | Persisted Mission, Tasks, Worker Runs, ChangeSets, Friction, and events |
| ALL | `/mcp/missions/:id` | Mission-scoped Commander MCP endpoint (`squad_list`, `worker_dispatch`, `worker_status`, `worker_cancel`, `worker_message`, `artifact_inspect`, `mission_verify`, `mission_integrate`, `mission_complete`) |
| GET | `/api/missions/:id/worker-runs` | Worker Run attempts with their Context Snapshot, worktree, branch, and attempt number |
| GET | `/api/missions/:id/changesets` | Commit-bounded ChangeSets produced by the Mission |
| GET | `/api/missions/:id/changesets/:changeSetId` | Inspect one ChangeSet (`baseCommit`, `headCommit`, `changedFiles`, `diffStat`, `patch`) |
| GET | `/api/missions/:id/worker-runs/:workerRunId/changeset` | The ChangeSet one Worker Run produced |
| POST | `/api/missions/:id/worker-runs/:workerRunId/message` | Send a live user interjection to a running Worker Run (capability-degraded: direct, queued, stop-and-resume, cancel-and-redispatch). Requires `Authorization: Bearer <controlToken>` — a Commander or permission-prompt token gets `401` |
| GET | `/api/missions/:id/interventions` | Recorded `HumanIntervention` signals with their applied strategy and Leader synchronization flag |
| GET | `/api/missions/:id/permission-requests` | Explicit authorization requests, optionally filtered by `workerRunId` |
| POST | `/api/missions/:id/permission-requests/:requestId/decision` | Answer one pending request with `allow` or `deny`, independent of plan approval. Requires `Authorization: Bearer <controlToken>` — a Commander or permission-prompt token gets `401` |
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
`{ error: { code, message, issues? } }` shape. Every request must carry a **loopback**
`Host` header — any `127.0.0.0/8` address (not only `127.0.0.1`), `localhost`, or
`[::1]`, with an optional valid port — otherwise it is rejected with
`403 forbidden_host` for DNS-rebinding defence. A browser request that carries an
`Origin` header must come from the explicit Desktop allowlist
(`http://localhost:1420`, `http://127.0.0.1:1420`, `http://[::1]:1420`, the Tauri
origins, and anything added through `KURO_ALLOWED_ORIGINS`); anything else is
rejected with `403 forbidden_origin`. An allowed origin receives CORS headers and
an `OPTIONS` preflight, so the Vite dev UI can talk to the Daemon directly.
Requests without `Origin` (the desktop app, CLI clients, tests) are unaffected.

Agent, Squad, and Habit mutations are serialized through one Home Repo write
queue. Each mutation writes one document atomically and commits **only that
path**, so unrelated user edits — staged or not — are never swept into a Kuro
commit. Deleting an Agent referenced by a Squad or Project, or a Squad bound to a
Project, fails with `409` instead of leaving a dangling binding.

A Project's `setupHook` runs inside the disposable worktree with the Daemon's own
local developer privileges. Registering one is therefore a trusted-loopback
operation: the loopback `Origin` guard above stops a hostile web page from
POSTing a hook that would execute arbitrary commands on the developer's machine.

## Execution boundary

A Solo Mission runs one Agent for the whole Mission. When that Agent's permission
boundary is `workspace-write` the turn executes in the same Daemon-managed,
`PermissionGate`-guarded Git worktree a delegated Worker Run uses and delivers a
commit-bounded ChangeSet; a read-only Solo Agent keeps the disposable detached
read-only checkout and delivers nothing (ADR-0014). A Squad Mission runs its
Leader Session with a Mission-scoped Commander MCP endpoint; the Leader dispatches
Worker Run attempts through that endpoint and spends no Tokens re-implementing the
work itself. Every writable Worker Run executes in a Daemon-managed Git worktree
(created by `git worktree add` from the Project's current HEAD) prepared by the
Project's optional `setupHook`, and delivers a commit-bounded ChangeSet on
`kuro/<missionId>/<workerRunId>`; the Project's own checkout and HEAD are never
touched. Worktrees and branches are keyed by **Worker Run**, so two Tasks
dispatched to the same Agent can never collide.

A setup hook's non-ignored files and symlinks are fingerprinted after it runs
(`git status --porcelain=v1 -z -uall --ignore-submodules=none`, so every file of a setup-created untracked
directory is captured individually), and an untouched setup artifact is never
staged into the Agent's ChangeSet — even when the worker runs
`git add -A && git commit`, in which case untouched setup artifacts (both untracked files and setup-modified tracked files) are stripped and the worker branch is rewritten cleanly onto `baseCommit` so they never remain in branch history. `changedFiles` and
`writeScope` validation use `git diff --no-renames --no-ext-diff --ignore-submodules=none --name-only`, so both the
deleted source and the added destination of a committed rename as well as submodule gitlink changes are checked, and
the patch is generated with `git diff --no-textconv --no-ext-diff --ignore-submodules=none --binary` so a repo-local
textconv driver can never fake a binary edit. A non-empty `writeScope` is
enforced before anything is persisted. Cancelled, failed, timed-out, and
out-of-scope attempts release their checkout and branch and append a Friction
record; a cleanup failure is logged but never skips the terminal state or its
Friction evidence. Interactive approval gates arrive in a later ticket.

The Commander endpoint (`/mcp/missions/:missionId`) is closed by default: each
Leader turn mints a cryptographically random bearer token and a per-turn session
id into the Leader's generated MCP config, requests are matched against the token
of *their* Mission in constant time, and non-loopback `Origin` headers are
refused. Every tool action re-verifies that the Leader turn which authenticated
the request is still active, and the token is revoked the moment the Leader
Harness exits — before dispatched Worker Runs are drained — so a slow or
in-flight call from an earlier turn can never register work under a later one.
Solo or settled Missions expose no Commander surface, and a Squad follow-up turn
may not switch to a Harness that declares `mcpTools: false`.
Same-Harness follow-up turns prefer native session resume when the Harness declares
`sessionResume: true`; switching Harnesses or failing to resume automatically compiles
and injects a `Handoff Packet` from the Daemon's canonical transcript.

| Harness | Command shape | Read-only boundary |
| --- | --- | --- |
| Claude Code | `-p --verbose --output-format stream-json --permission-mode <plan\|acceptEdits\|manual> --tools <Read,Grep,Glob\|Read,Edit,Write,Glob,Grep,Bash> [--allowedTools <Commander + permission-prompt tools> \| --safe-mode --disallowedTools mcp__*] --permission-prompts <host\|none> [--permission-prompt-tool mcp__kuro-permission-gate__permission_prompt] --settings <disableAllHooks + plansDirectory + cleared permissions + fail-closed sandbox> [--resume <sessionId>] --disable-slash-commands --setting-sources "" --append-system-prompt <instructions> <prompt>` | Read-only turns use plan mode plus the read-only tool allowlist and `--safe-mode`; every `mcp__*` tool is additionally denied. A Squad Leader Session pins exactly Kuro's Commander with `--strict-mcp-config --mcp-config` (bearer header included) and pre-approves its tools. A gated writable Worker Run uses `--permission-mode manual` (NOT `acceptEdits`, which natively auto-approves `rm`/`mv`/`cp`/`mkdir` without ever consulting the prompt tool) together with `--permission-prompts host --permission-prompt-tool mcp__kuro-permission-gate__permission_prompt`: EVERY write and Bash call reaches Kuro's gate, which immediately approves routine in-worktree edits and routine sandboxed commands (`pnpm test`, `git status`) and pauses for SSE/HTTP `allow`/`deny` on anything dangerous or out of scope. An ungated writable run keeps `acceptEdits` with `--permission-prompts none`. Its `--settings` pin `sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false, excludedCommands: [], filesystem: { disabled: false, allowWrite: [], denyRead: [<control.token + state dir>] }, network: { allowedDomains: [], allowAllUnixSockets: false, allowLocalBinding: false } }` so filesystem isolation can never be disabled and a sandboxed command is never self-authorizing, plus `permissions: { allow: [], ask: [], deny: [<state dir rules>] }` — the `deny` list carries canonical Claude absolute-path rules (`Read(//<path>)`, `Read(//<path>/**)`) for `control.token`, `state.db` and its SQLite sidecars, so its built-in file tools cannot read them, while `sandbox.filesystem.denyRead` denies the same paths at the OS level. The whole state DIRECTORY joins both lists only when it cannot contain a Worker Run checkout, because the default worktrees root lives inside it (Kuro does not claim process isolation against the same OS user; a Harness runs as the Daemon's user). `--setting-sources ""` loads NO user/project/local settings at all, because Claude merges LISTS across sources instead of overriding them; Kuro's `--settings` JSON is the sole source. `plansDirectory` is pinned outside any repository, all hooks are disabled, and no project slash commands/skills load. Declares `sessionResume: true` and `mcpTools: true` |
| Codex | `exec --sandbox <read-only\|workspace-write> --json <prompt>` | Read-only sandbox for read-only turns; a writable Worker Run gets Codex's native `--sandbox workspace-write` inside its disposable worktree |
| OpenCode | `run --pure --format json --agent <plan\|build> <prompt>` | `--pure` disables external/project plugins. `OPENCODE_DISABLE_PROJECT_CONFIG=true` refuses a target repository's own `opencode.json`, and `OPENCODE_CONFIG_CONTENT` pins the global `permission` plus `agent.build.permission` / `agent.plan.permission` and disables the `bash` tool outright (`tools: { bash: false }`); `OPENCODE_PERMISSION` carries the same policy. `build` allows only workspace file tools (`read`, `glob`, `grep`, `list`, `edit`, `write`) while `bash: "deny"` (a SCALAR, so a deep-merged inherited `bash["npm test*"] = "allow"` cannot shadow it), `external_directory: "deny"`, web, and task stay denied — OpenCode has no OS-level subprocess sandbox, so unsandboxed shell work is hard-denied natively rather than routed through the interactive gate |
| Pi | `-p --mode json --no-session --no-mcp --no-extensions --no-skills --tools read,grep,find,ls --append-system-prompt <instructions> <prompt>` | Read-only allowlist only; Pi's built-in file writer has no workspace sandbox, so `permissionControl` is `false` and writable Worker Runs refuse Pi until sandboxed writes exist. No session files, MCP, extensions, or skills |

Every real CLI is spawned with `stdio: ["ignore", "pipe", "pipe"]`: `codex exec`,
`claude -p`, and `opencode run` all block at startup waiting for stdin EOF when
stdin is a pipe, and Claude's permission answers travel over HTTP MCP instead.
Claude's prompt endpoint is a scoped, per-run, bearer-authenticated MCP route that
is released when the attempt settles; a released gate expires whatever it still
owned and refuses any later request, so a terminal Worker Run can never leave a
pending request or a hanging MCP call behind.

Routine in-worktree edits and test commands run non-interactively through those
native sandbox flags. Anything outside the routine allowlist (an escaping path,
`rm -rf`, `git push`, network egress, or a command not on the list) is surfaced by
the Daemon's `PermissionGateService` as a pending `permission.requested` SSE event
and pauses the Worker Run until the user answers over HTTP; a denial fails the
attempt with structured Friction (written atomically with the decision, so a
crash right after `deny` still records it), and a pending request expires when the
run is cancelled, times out, is released, or the Daemon restarts. Real CLI
adapters whose native sandbox refuses such an action report it honestly rather
than hanging on stdin.

Answering a request or messaging a Worker Run is a HUMAN action: both control
endpoints require `Authorization: Bearer <daemon.controlToken>` (a per-Daemon
`randomBytes(32)` token compared in constant time). `start()` publishes that token
to `paths.controlTokenPath` (default `control.token` beside the runtime store,
overridable with `KURO_CONTROL_TOKEN_FILE`) with mode `0600`, so a trusted local
client such as the Desktop app can read it. A Harness is denied even READ access:
the token, the runtime store and its SQLite sidecars are in Claude's
`sandbox.filesystem.denyRead` and in its absolute-path `permissions.deny` rules
(the state directory itself is included whenever it cannot contain a worktree —
see the table above); `stop()` removes it again and the log
line prints only the file path, never the value. `KURO_CONTROL_TOKEN` forces a
specific token instead of a minted one. The token is never placed in a Harness
child's environment (the adapter strips `KURO_CONTROL_TOKEN` and
`KURO_CONTROL_TOKEN_FILE`), so a Commander MCP token or a permission-prompt token
is refused with `401 unauthorized`.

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
breaking out of `run()` sends `SIGTERM` to the CLI's own process group and keeps
escalating `SIGKILL` until the group reports `ESRCH`, so a descendant that
ignores `SIGTERM` cannot outlive the cancellation that reported the run settled.

Each CLI's line-delimited JSON is parsed into structured `HarnessStreamEvent`
items (`output`, `session_started`, `tool`, `token_usage`, terminal `completed`/`failed`),
with partial lines buffered across stdout chunks and plain text falling back to
`output`. Declared `HarnessCapabilities` describe only what each adapter really
does today: Claude Code declares `sessionResume: true` while `codex`, `opencode`,
and `pi` declare `sessionResume: false` (falling back to Handoff Packets);
`liveInterjection` is `false` across the real CLIs today, so a live
`worker_message` degrades to queued, stop-and-resume, or cancel-and-redispatch
delivery; only Claude Code declares `mcpTools: true` (the Commander Leader path);
the `FakeHarnessAdapter` seam exercises every declared capability in tests. `streaming`,
`gracefulCancel`, `structuredEvents`, and `tokenUsage` are `true` across all Harnesses, while `permissionControl` is `true` for `claude`, `codex`, and `opencode` and `false` for `pi` (which has no native workspace-write sandbox; interactive approval is still not offered).

## Storage split

- **Home Repo** (`git`): starter Global Habits, reusable Agents, Squads, optional
  Skills, and `projects/<id>/project.md` bindings. Committed as clean,
  human-readable commits. Target business repositories are read-only, and
  Context Budget filtering never deletes Habits from the Home Repo.
- **Daemon worktrees** (`git worktree`, disposable): one tree per writable Worker
  Run attempt under
  `<state dir>/worktrees/worktrees-<storeName>-<hash12>/<missionId>/<workerRunId>`,
  where the digest is a SHA-256 of the canonical runtime store path (so
  `profile.db` and a database literally named `profile` never share a root),
  prepared by the Project's `setupHook`. The `.kuro-worktrees-root` marker records
  the owning store; a root stamped by a different store is refused rather than
  swept. Ownership is verified before any stored path is touched, and `sweep`,
  `release`, and `discard` all re-prove canonical containment inside the root
  before a recursive delete, so a symlinked ancestor can never redirect cleanup
  outside it. Interrupted attempts without a persisted ChangeSet have their
  checkout, Git registration, and branch reclaimed on boot — including a crash
  during `setupHook`, because the deterministic worktree path and branch are
  persisted in the registration transaction *before* Git provisions them.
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

## Desktop supervision (Tauri shell)

The native shell (`apps/desktop/src-tauri`) owns the Daemon process. The contract
is opt-in, so headless use is unchanged:

| Flag / env | Purpose |
| --- | --- |
| `--exit-on-stdin-eof` / `KURO_EXIT_ON_STDIN_EOF=1` | Shut down gracefully when the parent's stdin pipe closes (the shell died) |
| `--parent-pid <pid>` / `KURO_PARENT_PID` | Also shut down when that parent PID disappears |
| `--parent-poll-ms <n>` / `KURO_PARENT_POLL_MS` | Liveness probe interval for `--parent-pid` |
| `--ready-file <path>` / `KURO_READY_FILE` | Publish a `0600` JSON ready handshake (pid, URL, paths, control-token **file**) once the listener is bound |

Every probe runs the same graceful `daemon.stop()`, which aborts and reaps child
Harness process groups. A standalone `node src/main.ts` / `pnpm dev:daemon`
passes no flags, so closed stdin or `/dev/null` changes nothing.

The packaged app ships a self-contained Daemon bundle (`apps/desktop/scripts/
stage-daemon.mjs` → `resources/daemon/main.mjs`, bundled by esbuild with its
dependencies inlined), which the shell locates under its resource directory.

## Tests

```bash
# Default suite: fully deterministic and 0 host CLI calls, even though it spawns
# the real Daemon entry point (`KURO_HARNESS_DISCOVERY=none`). Harness descriptors
# otherwise come from injected FakeHarnessAdapter instances.
pnpm test

# Opt-in real-CLI suite (KURO_REAL_CLI_TESTS=1 is set by the script):
#   - bin/PATH discovery for all four Harnesses
#   - each installed adapter's real invocation, JSONL parser, and token usage
#   - a real `codex` Worker delivering a commit-bounded ChangeSet through the
#     real Commander MCP endpoint in a real worktree
#   - a full real `claude` Leader -> `codex` Worker Mission
pnpm test:cli
```

Skip semantics: a Harness that is not installed, or is installed but
unauthenticated (the CLI itself says `not logged in` / `please run /login`), is
reported as a `skip` with its exact reason — an operator setup problem, never a
silently green pass. The adapter smoke test skips when no tested CLI is
available, and the end-to-end Mission is skipped unless both `claude` and `codex`
are installed and authenticated.

Integration tests use real temporary Git repositories (business + Home Repo + Git
worktrees), real SQLite, a real `@modelcontextprotocol/sdk` MCP server/client
transport, real temporary CLI executables, and a real ephemeral HTTP/SSE server. `FakeHarnessAdapter` is the only mocked execution seam; adapter parsing
is exercised with injected spawns and temporary scripts. Only the opt-in
`test/cli` suite probes the host `PATH` or executes locally installed CLIs.
