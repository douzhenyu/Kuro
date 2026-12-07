import assert from "node:assert/strict";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import test from "node:test";
import { HARNESS_IDS, type HarnessDescriptor } from "@kuro/core";
import {
  LocalHarnessDiscovery,
  resolveBinaryPath,
} from "../../src/harness/discovery.ts";
import { HARNESS_SPECS } from "../../src/harness/specs/index.ts";

/**
 * Opt-in suite for a developer machine that really has the coding CLIs
 * installed. Run it with `pnpm test:cli`; the default `pnpm test` suite never
 * probes the host PATH or executes a locally installed Harness.
 */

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

test("all four local Harnesses are really installed on this machine", async () => {
  const descriptors = await new LocalHarnessDiscovery().discover();
  const installed = descriptors.filter((descriptor) => descriptor.installed);
  assert.deepEqual(
    installed.map((descriptor) => descriptor.id).sort(),
    [...HARNESS_IDS].sort(),
    "expected claude, codex, opencode, and pi on PATH",
  );
});
