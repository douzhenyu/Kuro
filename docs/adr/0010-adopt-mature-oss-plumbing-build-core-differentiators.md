# Adopt mature open-source components for commodity plumbing

Kuro will adopt battle-tested open-source libraries for commodity infrastructure (protocols, routing, validation, parsing, UI primitives, and diff rendering) and reserve custom implementation strictly for Kuro's core differentiators. Re-implementing standard protocol framing, HTTP routing, YAML/frontmatter parsing, or diff renderers by hand introduces subtle edge-case bugs and steals engineering time from orchestration, context compilation, and autonomous evolution.

Specifically, commodity layers should prefer standard, lightweight TypeScript ecosystems:

- **Protocols & Contracts**: `@modelcontextprotocol/sdk` for the Commander MCP server, `@agentclientprotocol/sdk` where Harnesses support ACP, and `zod` for runtime schema validation across MCP tools, HTTP APIs, and `Home Repo` configs.
- **Daemon Plumbing**: `hono` (with `@hono/node-server`) for local HTTP/SSE APIs, `gray-matter` and `yaml` for `Home Repo` Markdown/YAML parsing, and Node's built-in `node:sqlite` for zero-native-build local state persistence.
- **Desktop UI**: Tailwind CSS, `framer-motion`, `lucide-react`, accessible headless UI primitives (`@radix-ui/react-dialog`), `eventsource-parser` for SSE framing, `react-markdown` + `remark-gfm` for Markdown, and `react-diff-view` for unified Git diffs instead of hand-rolled components. A Worker `ChangeSet` and a Mission's integrated `Acceptance Boundary` diff both render through the same `react-diff-view` viewer, delegating hunk parsing and rendering to the OSS library while the Workbench adds only a thin completeness/coverage guard before acceptance.
- **Custom Core (Built In-House)**: The authoritative `Mission`/`Task`/`Worker Run` state machine, Git Worktree + `ChangeSet` integrator, Harness capability adapters, prefix-stable `Context Compiler` + `Context Snapshot`, and the dual-cadence autonomous `Evolution` / `Dream` engine.

## Considered Options

- **Zero-dependency hand-rolled plumbing**: Minimizes `node_modules`, but wastes effort re-implementing MCP JSON-RPC framing, frontmatter/YAML edge cases, HTTP routing, and accessible UI widgets.
- **Heavy all-in-one agent framework (e.g., LangGraph / CrewAI)**: Provides out-of-the-box chains, but fights against Kuro's ADR-0001 pure control-plane boundary over external coding CLIs and obscures ownership of the state machine.
- **Mature OSS libraries for plumbing + custom thin control plane (chosen)**: Maximizes iteration speed and protocol reliability while keeping full architectural ownership of Kuro's core IP.

## Consequences

- Before writing any utility or protocol parser, check whether a well-maintained, focused open-source package already solves it cleanly.
- Avoid heavy opaque meta-frameworks that take over the agent loop or hide Git/Worktree/Context state; prefer sharp, composable libraries with strong TypeScript types.
