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
in that configuration.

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

## Storage split

- **Home Repo** (`git`): starter Global Habits, reusable Agents, Squads, and
  `projects/<id>/project.md` bindings. Committed as clean, human-readable
  commits. Target business repositories are read-only.
- **Runtime store** (`node:sqlite`): Missions, Tasks, Worker Runs, and ordered
  execution events. On startup any in-flight row is marked `interrupted` with a
  recovery event (ADR-0009).

## Tests

```bash
node --test apps/daemon/test/*.test.ts
```

Integration tests use real temporary Git repositories (business + Home Repo),
real SQLite, and a real ephemeral HTTP/SSE server. `FakeHarnessAdapter` is the
only mocked execution seam.
