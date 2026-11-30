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

The runtime store may not live inside the Home Repo; the Daemon refuses to boot
in that configuration (symlink aliases into the Home Repo are canonicalized and
rejected too). A Home Repo path nested inside another Git repository is rejected
before any starter file is written or committed. Exactly one Daemon may own a
runtime store at a time: `${KURO_STATE_DB}.lock` is held for the Daemon lifetime
and a live owner fails fast with `DaemonAlreadyRunningError` before SQLite is
opened or in-flight work is marked interrupted. Stale locks from dead processes
are reclaimed on the next boot.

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
| Claude Code | `-p --verbose --output-format stream-json --permission-mode plan --append-system-prompt <instructions> <objective>` | Plan mode; no writes |
| Codex | `exec --sandbox read-only --json <prompt with role, instructions, objective>` | Read-only sandbox |
| OpenCode | `run --format json --agent plan <prompt>` | Plan agent plus `OPENCODE_PERMISSION` denies edit, shell, web, task, and external-directory access |
| Pi | `-p --mode json --no-session --no-mcp --no-extensions --tools read,grep,find,ls --append-system-prompt <instructions> <objective>` | Read-only tool allowlist, no session files, no MCP/extensions |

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
  execution events. On startup any in-flight row is marked `interrupted` with a
  recovery event (ADR-0009), after exclusive lock ownership is established.

## Tests

```bash
# Default suite: passes on any machine with 0 to 4 Harnesses installed.
pnpm test

# Opt-in: requires all four real CLIs on this developer machine's PATH.
pnpm --filter @kuro/daemon test:cli
```

Integration tests use real temporary Git repositories (business + Home Repo),
real SQLite, real temporary CLI executables, and a real ephemeral HTTP/SSE
server. `FakeHarnessAdapter` is the only mocked execution seam; discovery and
adapter parsing are exercised with injected spawns and temporary PATH scripts.
