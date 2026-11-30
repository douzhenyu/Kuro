# pnpm monorepo workspace layout

Kuro is structured as a pnpm workspace monorepo with `apps/desktop` (React + Vite frontend, wrapped by Tauri), `apps/daemon` (local TypeScript control-plane service), and `packages/core` (shared domain types and pure utilities). Keeping the GUI, daemon, and domain contracts in one repository lets the Day 1 interactive prototype consume real domain types directly and evolve into the live control plane without throwing away frontend code.

## Considered Options

- **Single flat React/Tauri package**: Faster for the first hour, but forces mixing UI components with Node daemon runtime dependencies and makes headless daemon execution messy.
- **Separate repos for GUI and daemon**: Clean deployment isolation, but creates version-drift friction on domain types (`Thread`, `Habit`, `Pin`, `HandoffPacket`, `Evolution`) during rapid solo iteration.
- **pnpm workspace monorepo (chosen)**: Preserves strict package boundaries while giving instant TypeScript type-sharing across GUI and daemon.

## Consequences

- Shared domain contracts must remain runtime-agnostic inside `packages/core` (no Node `fs` or browser `window` globals).
- Root scripts orchestrate development, typechecking, and builds across workspaces via `pnpm --filter`.
