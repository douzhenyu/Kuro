# Thin Tauri shell with TypeScript local daemon

Kuro's desktop app will use a thin Tauri (Rust) shell solely for native windowing, desktop integration, and process lifecycle, while all control-plane logic (harness orchestration, Home Repo compilation, thread state, and RSI) lives in a local TypeScript daemon. Putting the backend in TypeScript lets the frontend and control plane share strict domain types, directly consume the TypeScript ACP ecosystem, and keep iteration fast for an agile, learn-as-you-build workflow.

## Considered Options

- **Pure Rust backend inside Tauri**: Produces a single native binary with minimal runtime overhead, but introduces a steep Rust async and protocol-implementation learning curve that would significantly slow early iterations.
- **Electron**: Keeps everything in Node/TypeScript with mature tooling, but carries heavier memory footprint and bundle size than Tauri.
- **Thin Tauri shell + TypeScript daemon (chosen)**: Balances native desktop lightness with TypeScript productivity and allows the daemon to run headlessly or alongside a browser dev view during rapid UI prototyping.

## Consequences

- Packaging and startup must supervise the local TypeScript daemon process (sidecar or managed local runtime) cleanly across app open/close.
- Communication between the React GUI and the control plane goes over an explicit local boundary (HTTP/WebSocket or JSON-RPC), naturally keeping UI and core logic decoupled.
