import assert from "node:assert/strict";
import { accessSync, constants } from "node:fs";
import test from "node:test";
import { HARNESS_IDS } from "@kuro/core";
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

test("local Harness discovery detects claude, codex, opencode, and pi with versions and declared capabilities", async () => {
  const descriptors = await new LocalHarnessDiscovery().discover();

  assert.deepEqual(
    descriptors.map((descriptor) => descriptor.id),
    [...HARNESS_IDS],
  );

  for (const descriptor of descriptors) {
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
        `${descriptor.id} version must be parsed from real CLI output`,
      );
      assert.ok(descriptor.binaryPath, "installed binaries expose an absolute path");
      assert.ok(descriptor.binaryPath.startsWith("/"));
      accessSync(descriptor.binaryPath, constants.X_OK);
    } else {
      assert.equal(descriptor.version, null);
      assert.equal(descriptor.binaryPath, null);
    }
  }

  // The current local machine has all four CLIs installed; discovery must
  // verify the real binaries rather than trusting a static table.
  const installed = descriptors.filter((descriptor) => descriptor.installed);
  assert.equal(installed.length, 4, "expected claude, codex, opencode, and pi on PATH");

  const claude = descriptors.find((descriptor) => descriptor.id === "claude");
  assert.equal(claude?.capabilities.streaming, true);
  assert.equal(claude?.capabilities.mcpTools, true);
  const pi = descriptors.find((descriptor) => descriptor.id === "pi");
  assert.equal(pi?.capabilities.mcpTools, false);
  assert.equal(pi?.capabilities.permissionControl, false);
});

test("discovery reports missing Harnesses as not installed instead of failing", async () => {
  const discovery = new LocalHarnessDiscovery({
    env: { PATH: "/nonexistent-kuro-bin" },
    timeoutMs: 2000,
  });
  const descriptors = await discovery.discover();

  assert.equal(descriptors.length, HARNESS_IDS.length);
  for (const descriptor of descriptors) {
    assert.equal(descriptor.installed, false);
    assert.equal(descriptor.version, null);
    assert.equal(descriptor.binaryPath, null);
    assert.equal(descriptor.capabilities.streaming, true);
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
  assert.ok(git.startsWith("/"));
  accessSync(git, constants.X_OK);
});
