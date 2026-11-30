import assert from "node:assert/strict";
import { accessSync, constants } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { HARNESS_IDS, type HarnessDescriptor } from "@kuro/core";
import {
  LocalHarnessDiscovery,
  parseVersion,
  resolveBinaryPath,
} from "../src/harness/discovery.ts";
import { HARNESS_SPECS } from "../src/harness/specs.ts";

const CAPABILITY_KEYS = [
  "streaming",
  "sessionResume",
  "liveInterjection",
  "gracefulCancel",
  "structuredEvents",
  "tokenUsage",
  "permissionControl",
  "mcpTools",
] as const;

function assertDescriptorShape(descriptor: HarnessDescriptor): void {
  assert.equal(descriptor.protocol, "CLI");
  assert.deepEqual(
    Object.keys(descriptor.capabilities).sort(),
    [...CAPABILITY_KEYS].sort(),
    `${descriptor.id} must declare every HarnessCapability`,
  );
  assert.ok(
    HARNESS_SPECS.some((spec) => spec.id === descriptor.id),
    `${descriptor.id} must have an adapter specification`,
  );
  assert.equal(
    descriptor.capabilities.sessionResume,
    false,
    "Ticket #2 does not resume sessions",
  );
  assert.equal(
    descriptor.capabilities.liveInterjection,
    false,
    "Ticket #2 does not interject into a live run",
  );
  assert.equal(
    descriptor.capabilities.mcpTools,
    false,
    "Ticket #2 does not expose MCP tools",
  );
  assert.equal(descriptor.capabilities.streaming, true);

  if (descriptor.installed) {
    assert.ok(
      descriptor.version,
      `${descriptor.id} is installed and must report a version`,
    );
    assert.match(
      descriptor.version,
      /^\d+\.\d+(\.\d+)?/,
      `${descriptor.id} version must be parsed from CLI output`,
    );
    assert.ok(descriptor.binaryPath, "installed binaries expose an absolute path");
    assert.ok(descriptor.binaryPath.startsWith(path.sep));
    accessSync(descriptor.binaryPath, constants.X_OK);
  } else {
    assert.equal(descriptor.version, null);
    assert.equal(descriptor.binaryPath, null);
  }
}

async function installScript(
  directory: string,
  name: string,
  body: string,
): Promise<string> {
  const target = path.join(directory, name);
  await writeFile(target, body, "utf8");
  await chmod(target, 0o755);
  return target;
}

test("discovery deterministically reports installed and missing Harnesses from a temporary PATH", async (t) => {
  const binDir = await mkdtemp(path.join(tmpdir(), "kuro-harnesses-"));
  t.after(() => rm(binDir, { recursive: true, force: true }));

  await installScript(
    binDir,
    "claude",
    '#!/bin/sh\nprintf "2.0.0 (Claude Code)\\n"\n',
  );
  await installScript(
    binDir,
    "codex",
    '#!/bin/sh\nprintf "codex-cli 0.9.0\\n" >&2\nexit 1\n',
  );
  await installScript(binDir, "pi", '#!/bin/sh\nprintf "1.2.3\\n"\n');
  // A non-executable file must not count as an installed Harness.
  await writeFile(path.join(binDir, "opencode"), '#!/bin/sh\nprintf "9.9.9\\n"\n');

  const discovery = new LocalHarnessDiscovery({
    env: { PATH: binDir },
    timeoutMs: 5000,
  });
  const descriptors = await discovery.discover();

  assert.deepEqual(
    descriptors.map((descriptor) => descriptor.id),
    [...HARNESS_IDS],
  );
  for (const descriptor of descriptors) assertDescriptorShape(descriptor);

  const byId = new Map(
    descriptors.map((descriptor) => [descriptor.id, descriptor]),
  );
  assert.equal(byId.get("claude")?.installed, true);
  assert.equal(byId.get("claude")?.version, "2.0.0");
  assert.equal(byId.get("claude")?.binaryPath, path.join(binDir, "claude"));
  assert.equal(byId.get("codex")?.installed, true);
  assert.equal(byId.get("codex")?.version, "0.9.0");
  assert.equal(byId.get("opencode")?.installed, false);
  assert.equal(byId.get("opencode")?.version, null);
  assert.equal(byId.get("pi")?.installed, true);
  assert.equal(byId.get("pi")?.version, "1.2.3");
});

test("discovery reports missing Harnesses as not installed instead of failing", async () => {
  const discovery = new LocalHarnessDiscovery({
    env: { PATH: "/nonexistent-kuro-bin" },
    timeoutMs: 2000,
  });
  const descriptors = await discovery.discover();

  assert.equal(descriptors.length, HARNESS_IDS.length);
  for (const descriptor of descriptors) {
    assertDescriptorShape(descriptor);
    assert.equal(descriptor.installed, false);
    assert.equal(descriptor.version, null);
    assert.equal(descriptor.binaryPath, null);
  }
});

test("version parsing handles the real CLI output formats", () => {
  assert.equal(parseVersion("2.1.332 (Claude Code)"), "2.1.332");
  assert.equal(parseVersion("codex-cli 0.172.0"), "0.172.0");
  assert.equal(parseVersion("1.19.5"), "1.19.5");
  assert.equal(parseVersion("\u001b[32m1.7.0\u001b[0m"), "1.7.0");
  assert.equal(parseVersion("unversioned build"), null);
});

test("binary resolution only returns executable absolute paths", () => {
  assert.equal(resolveBinaryPath("definitely-not-a-kuro-binary"), null);
  const git = resolveBinaryPath("git", process.env);
  assert.ok(git);
  assert.ok(git.startsWith(path.sep));
  accessSync(git, constants.X_OK);
});

test("real host PATH discovery returns valid descriptors for every Harness", async () => {
  const descriptors = await new LocalHarnessDiscovery().discover();
  assert.deepEqual(
    descriptors.map((descriptor) => descriptor.id),
    [...HARNESS_IDS],
  );
  for (const descriptor of descriptors) assertDescriptorShape(descriptor);
});

// Opt in with `pnpm --filter @kuro/daemon test:cli` on a developer machine that
// actually has all four CLIs installed. The default suite must pass everywhere.
const realCliTest = process.env.KURO_REAL_CLI_TESTS === "1" ? test : test.skip;

realCliTest("opt-in: all four local Harnesses are really installed on this machine", async () => {
  const descriptors = await new LocalHarnessDiscovery().discover();
  const installed = descriptors.filter((descriptor) => descriptor.installed);
  assert.deepEqual(
    installed.map((descriptor) => descriptor.id).sort(),
    [...HARNESS_IDS].sort(),
    "expected claude, codex, opencode, and pi on PATH",
  );
});
