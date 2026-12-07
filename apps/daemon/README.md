# @kuro/daemon

The local-first TypeScript control plane (ADR-0016, `docs/architecture/control-plane.md`). It owns Projects, Threads, Turns, Timeline items, Subtasks, Checkpoints, Diffs, PTY terminals, Harness execution, and the HTTP REST + unified `/ws` + MCP / `kuro-ctl` interfaces.

## Architecture (5-module downward DAG)

```text
transport ──▶ runtime ──▶ workspace ──▶ kernel ──▶ @kuro/core
                │                         ▲
                └───────▶ harness ────────┘
```

- `kernel/`: SQLite WAL store + exclusive `.kuro-lock`, append-only `EventLog`, hermetic Git wrappers, path containment, process-group cleanup, Electron supervision handshake, and loopback/token auth.
- `harness/`: CLI discovery, streaming JSONL adapters (`claude`, `codex`, `opencode`, `pi`), and `FakeHarnessAdapter`.
- `workspace/`: `ProjectStore`, isolated Git `WorktreeManager`, `CheckpointService`, `diffService`, `fileService`, and POSIX PTY `TerminalService`.
- `runtime/`: `ThreadStore`, `TurnRunner`, `runAgent`, `PermissionGateService`, `Delegator`, and `contextBuilder`.
- `transport/`: Hono HTTP routes (`/api/*`, `/control/*`, `/health`), unified `/ws` gateway (event replay + PTY frames), Thread-scoped MCP server (`/mcp/control/:threadId`), and `kuro-ctl`.

## Run

```bash
node apps/daemon/src/main.ts
# or, from the repo root:
pnpm dev:daemon
```

Defaults & environment variables:

| Setting | Default | Env override |
| --- | --- | --- |
| Runtime store | `~/.kuro/state.db` | `KURO_STATE_DB` |
| Bind host (literal loopback only) | `127.0.0.1` | `KURO_HOST` |
| Port | `4317` | `KURO_PORT` (`0` = ephemeral) |
| Allowed Origins | `http://localhost:1420`, `http://127.0.0.1:1420`, `http://[::1]:1420`, `app://kuro`, `file://` | `KURO_ALLOWED_ORIGINS` |
| Control token file | `control.token` beside `state.db` (`0600`) | `KURO_CONTROL_TOKEN_FILE` |
| Control token value | Minted per Daemon (`randomBytes(32)`) | `KURO_CONTROL_TOKEN` |
| Ephemeral in-memory token (no file) | `false` (enabled by Electron shell) | `KURO_EPHEMERAL_TOKEN=1` |
| Harness discovery | `local` | `KURO_HARNESS_DISCOVERY` (`local`/`none`), `KURO_SKIP_HARNESS_DISCOVERY=1` |

## Endpoints

- **Health**: `GET /health` (unauthenticated liveness probe)
- **Human REST (`/api/*`, requires `Authorization: Bearer <controlToken>`)**:
  - `GET /api/harnesses`
  - `GET/POST /api/projects`, `PATCH/DELETE /api/projects/:id`, `GET /api/projects/:id/branches`
  - `GET/POST /api/threads`, `GET/DELETE /api/threads/:id`, `PATCH /api/threads/:id/config`
  - `POST /api/threads/:id/messages`, `POST /api/threads/:id/interrupt`, `POST /api/threads/:id/accept`
  - `POST /api/threads/:id/subtasks/:subtaskId/cancel`
  - `GET /api/threads/:id/diff`, `POST /api/threads/:id/revert-file`, `POST /api/threads/:id/checkpoints/:checkpointId/restore`
  - `GET /api/threads/:id/files`, `GET /api/threads/:id/file?path=...`
  - `GET /api/permissions`, `POST /api/permissions/:requestId/decide`
- **Realtime (`/ws`, requires controlToken)**: monotonic `seq` event replay (`subscribe` / `afterSeq` / `replay_gap`) and multiplexed PTY frames (`terminal.open|input|resize|close`).
- **Agent Control Plane (scoped per-run Bearer session token)**:
  - `POST /control/{read-context,search-threads,delegate,ask-human}` (via `kuro-ctl`)
  - `ALL /mcp/control/:threadId` (Stateless Streamable HTTP MCP)

## Electron Desktop Supervision

`apps/desktop/electron/supervisor.ts` launches the staged Daemon bundle (`dist-electron/daemon/main.mjs`) under `ELECTRON_RUN_AS_NODE=1` using `--ready-file`, `--parent-pid`, `--exit-on-stdin-eof`, and `KURO_EPHEMERAL_TOKEN=1`.

## Tests

```bash
pnpm --filter @kuro/daemon test
# Opt-in real CLI smoke tests:
pnpm test:cli
```
