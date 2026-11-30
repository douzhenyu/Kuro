import type {
  HarnessCapabilities,
  HarnessDescriptor,
  HarnessId,
} from "@kuro/core";

interface HarnessSpec {
  id: HarnessId;
  name: string;
  command: string;
  protocol: "ACP" | "CLI";
  capabilities: HarnessCapabilities;
}

/**
 * Capability declarations per Harness (ADR-0008). These describe what the
 * adapter can actually do today; unsupported actions degrade in the UI rather
 * than failing at call time.
 */
export const HARNESS_SPECS: readonly HarnessSpec[] = [
  {
    id: "claude",
    name: "Claude Code",
    command: "claude",
    protocol: "CLI",
    capabilities: {
      streaming: true,
      sessionResume: true,
      liveInterjection: false,
      gracefulCancel: true,
      structuredEvents: true,
      tokenUsage: true,
      permissionControl: true,
      mcpTools: true,
    },
  },
  {
    id: "codex",
    name: "Codex",
    command: "codex",
    protocol: "CLI",
    capabilities: {
      streaming: true,
      sessionResume: true,
      liveInterjection: false,
      gracefulCancel: true,
      structuredEvents: true,
      tokenUsage: true,
      permissionControl: true,
      mcpTools: true,
    },
  },
  {
    id: "opencode",
    name: "OpenCode",
    command: "opencode",
    protocol: "CLI",
    capabilities: {
      streaming: true,
      sessionResume: true,
      liveInterjection: false,
      gracefulCancel: true,
      structuredEvents: true,
      tokenUsage: true,
      permissionControl: true,
      mcpTools: true,
    },
  },
  {
    id: "pi",
    name: "Pi",
    command: "pi",
    protocol: "CLI",
    capabilities: {
      streaming: true,
      sessionResume: true,
      liveInterjection: false,
      gracefulCancel: true,
      structuredEvents: true,
      tokenUsage: true,
      permissionControl: false,
      mcpTools: false,
    },
  },
];

export function specFor(id: HarnessId): HarnessSpec {
  const spec = HARNESS_SPECS.find((candidate) => candidate.id === id);
  if (!spec) throw new Error(`Unknown Harness: ${id}`);
  return spec;
}

/** Non-interactive argv used by the CLI adapter for a single-turn Worker Run. */
export function cliArgsFor(id: HarnessId, prompt: string): string[] {
  switch (id) {
    case "claude":
      return ["-p", prompt];
    case "codex":
      return ["exec", prompt];
    case "opencode":
      return ["run", prompt];
    case "pi":
      return ["-p", prompt];
  }
}

export function descriptorFor(
  spec: HarnessSpec,
  observed: Pick<HarnessDescriptor, "installed" | "version" | "binaryPath">,
): HarnessDescriptor {
  return {
    id: spec.id,
    name: spec.name,
    command: spec.command,
    protocol: spec.protocol,
    capabilities: spec.capabilities,
    ...observed,
  };
}
