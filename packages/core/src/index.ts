/**
 * `@kuro/core` — the zero-I/O contract layer (ADR-0016 §2).
 *
 * Layers, strictly downward, no cycles:
 *   Layer 0: `errors.ts`, `primitives.ts`
 *   Layer 1: `permission.ts`, `domain.ts`, `control.ts`
 *   Layer 2: `harness.ts`, `events.ts`, `context.ts`
 *   Layer 3: this barrel
 *
 * Nothing here imports a Node.js builtin, touches the filesystem, Git, SQLite,
 * or HTTP. The only external dependency is `zod`.
 */
export * from "./errors.ts";
export * from "./primitives.ts";
export * from "./domain.ts";
export * from "./events.ts";
export * from "./harness.ts";
export * from "./permission.ts";
export * from "./control.ts";
export * from "./context.ts";
