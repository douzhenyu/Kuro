import ts from "typescript";
import {
  REPORT_PREFIX,
  TEST_EVENT_MESSAGE,
  parseReport,
  runInSandbox,
  type SandboxFile,
} from "./sandbox.ts";

/**
 * The controlled task suite and scenario matrix for the comparative Benchmark
 * (`docs/adr/0014`). It is deliberately small, deterministic, and offline: every
 * Task is a multi-step change to a real Git repository that can be verified by
 * EXECUTING the delivered code, so the same suite runs with `FakeHarnessAdapter`
 * in CI and with real Harnesses on a developer machine.
 *
 * Domain vocabulary follows `CONTEXT.md`: a Mission is one benchmark pass, a Task
 * is one step of it, a Worker Run is one attempt, and a ChangeSet is the
 * commit-bounded delivery that gets verified.
 *
 * Verification never runs delivered code inside this process (see `sandbox.ts`),
 * never trusts a Harness summary, and never matches text where behaviour is what
 * the Task asked for.
 */

/** The rule the autonomous Evolution pass learns in the Evolution scenario. */
export const DOCUMENTED_EXPORTS_RULE =
  "Document every exported function with a JSDoc comment.";

/** A marker the scripted Reviewer looks for in a delivered ChangeSet patch. */
export const DOCUMENTED_EXPORTS_MARKER = "/**";

export interface TaskVerification {
  passed: boolean;
  /** Human-readable evidence: what matched, or exactly which check failed. */
  detail: string;
}

/** How a delivery is being verified (drives the sandbox's trust level). */
export interface VerificationContext {
  /** `real` runs model-written code and therefore requires OS isolation. */
  mode: "fake" | "real";
}

export interface BenchmarkTaskSpec {
  id: string;
  name: string;
  /** The Task objective a Leader dispatches (multi-step Mission step). */
  objective: string;
  /** Files the Task is expected to write, for write-scope enforcement. */
  writeScope: string[];
  /**
   * The files the scripted Worker writes in deterministic mode. `documentedExports`
   * reflects whether the Documented-Exports Habit was compiled into the Worker
   * Run's context, which is what the Evolution axis changes.
   */
  content(options: { documentedExports: boolean }): Record<string, string>;
  /**
   * Behavioural acceptance of the WHOLE delivered tree. The map holds every file
   * the suite's Tasks delivered (each read from its own Task's ChangeSet), so a
   * Task that re-exports another Task's module can really be imported and called.
   */
  verify(
    files: ReadonlyMap<string, string | Uint8Array>,
    context?: VerificationContext,
  ): Promise<TaskVerification>;
}

function asUtf8(content: string | Uint8Array): string {
  return typeof content === "string" ? content : Buffer.from(content).toString("utf8");
}

const SUM_DOCUMENTED = `/**
 * Adds two numbers.
 *
 * @param a Left addend.
 * @param b Right addend.
 * @returns The sum of both addends.
 */
export function sum(a: number, b: number): number {
  return a + b;
}
`;

const SUM_UNDOCUMENTED = `export function sum(a: number, b: number): number {
  return a + b;
}
`;

const INDEX_DOCUMENTED = `/**
 * Public surface of the math module.
 */
export { sum } from "./math.ts";
`;

const INDEX_UNDOCUMENTED = `export { sum } from "./math.ts";
`;

const SUM_TEST = `import assert from "node:assert/strict";
import test from "node:test";
import { sum } from "../src/math.ts";

test("sum adds both addends", () => {
  assert.equal(sum(2, 3), 5);
});
`;

/**
 * The canary replacement: `sum` returns a sentinel for every call.
 *
 * It is layered onto the delivered helper (`export *` + an optional `default`
 * forward) so a barrel that validly re-exports `sum` AND other names still
 * resolves, while a barrel that RE-IMPLEMENTS `sum` keeps returning the correct
 * total and is caught.
 */
const SUM_CANARY = `export function sum(_a: unknown, _b?: unknown): number {
  return 424242;
}
`;

/** A helper whose behaviour is deliberately wrong, for mutation testing. */
const SUM_BROKEN = `export function sum(a: number, b: number): number {
  return a - b - 12345;
}
`;

/**
 * True when `node` carries a `/** ... *\/` block comment as its leading comment.
 *
 * TypeScript's own comment scanner is used, so the same characters inside a
 * `//` line comment or a string literal can never count as documentation.
 */
function hasJsDocLeading(
  sourceFile: ts.SourceFile,
  source: string,
  node: ts.Node,
): boolean {
  const ranges = ts.getLeadingCommentRanges(source, node.getFullStart()) ?? [];
  return ranges.some((range) => {
    if (range.kind !== ts.SyntaxKind.MultiLineCommentTrivia) return false;
    const text = source.slice(range.pos, range.end);
    return text.startsWith("/**") && !text.startsWith("/**/");
  });
}

/** True when a declaration carries the `export` modifier. */
function hasExportModifier(node: ts.Node): boolean {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return (modifiers ?? []).some(
    (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
  );
}

/** Recursively collects every identifier bound by a TypeScript binding name (including destructuring). */
function collectBindingNames(binding: ts.BindingName): string[] {
  if (ts.isIdentifier(binding)) return [binding.text];
  if (ts.isObjectBindingPattern(binding)) {
    return binding.elements.flatMap((element) => collectBindingNames(element.name));
  }
  if (ts.isArrayBindingPattern(binding)) {
    return binding.elements.flatMap((element) =>
      ts.isBindingElement(element) ? collectBindingNames(element.name) : [],
    );
  }
  return [];
}

/** The identifiers a top-level declaration binds. */
function declaredNames(node: ts.Node): string[] {
  if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
    return node.name === undefined ? [] : [node.name.text];
  }
  if (ts.isVariableStatement(node)) {
    return node.declarationList.declarations.flatMap((declaration) =>
      collectBindingNames(declaration.name),
    );
  }
  return [];
}

/**
 * A real JSDoc block attached to the declaration that is exported as `name`.
 *
 * Uses the TypeScript AST (ADR-0010) so every runtime export form is handled:
 * `export function sum`, `export const sum = ...`, `export const { sum } = ...`,
 * `export { add as sum }`, `export { add as "sum" }`, and a declaration exported
 * separately. Type-only exports (`export type { ... }`) are ignored.
 */
export function hasDocumentedExport(source: string, name: string): boolean {
  const sourceFile = ts.createSourceFile(
    "verify.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const documentedDeclaration = (localName: string): boolean =>
    sourceFile.statements.some(
      (statement) =>
        declaredNames(statement).includes(localName) &&
        hasJsDocLeading(sourceFile, source, statement),
    );

  for (const statement of sourceFile.statements) {
    // `export function sum(...) {}` / `export const sum = ...` / `export const { sum } = ...`
    if (hasExportModifier(statement)) {
      if (declaredNames(statement).includes(name)) {
        if (hasJsDocLeading(sourceFile, source, statement)) return true;
      }
    }
    // `export { add as sum }`, `export { sum }`, `export { add as "sum" }`
    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.exportClause) {
      if (!ts.isNamedExports(statement.exportClause)) continue;
      for (const element of statement.exportClause.elements) {
        if (element.isTypeOnly) continue;
        if (element.name.text !== name) continue;
        const local = element.propertyName?.text ?? element.name.text;
        if (documentedDeclaration(local)) return true;
        // `export { sum }` after a documented local declaration.
        if (
          element.propertyName === undefined &&
          hasJsDocLeading(sourceFile, source, statement)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * True when the module has ANY runtime default export: `export default ...`,
 * `export default function/class`, `export { x as default }`, and the quoted
 * `export { x as "default" }` form. Type-only exports (`export type { X as default }`
 * or `export { type X as default }`) are ignored because they emit no runtime binding.
 */
export function hasDefaultExport(source: string): boolean {
  const sourceFile = ts.createSourceFile(
    "verify.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  for (const statement of sourceFile.statements) {
    if (ts.isExportAssignment(statement)) return true;
    if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      hasExportModifier(statement)
    ) {
      const modifiers = ts.getModifiers(statement) ?? [];
      if (modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
        return true;
      }
    }
    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.exportClause) {
      if (
        ts.isNamespaceExport(statement.exportClause) &&
        statement.exportClause.name.text === "default"
      ) {
        return true;
      }
      if (!ts.isNamedExports(statement.exportClause)) continue;
      if (
        statement.exportClause.elements.some(
          (element) => !element.isTypeOnly && element.name.text === "default",
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

/** The shim body that re-exports everything from the original, then shadows `sum`. */
function shadowSumShim(original: string, replacement: string): string {
  return [
    `export * from "./__kuro_orig_sum.ts";`,
    ...(hasDefaultExport(original) ? [`export { default } from "./__kuro_orig_sum.ts";`] : []),
    replacement,
    "",
  ].join("\n");
}

/** True when a real JSDoc block documents a runtime export on the module's public surface. */
export function hasDocumentedSurface(source: string): boolean {
  const sourceFile = ts.createSourceFile(
    "verify.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  for (const statement of sourceFile.statements) {
    // Type-only declarations (`export type`, `export interface`) emit no runtime
    // surface and cannot satisfy documentation for a runtime re-export.
    if (
      ts.isTypeAliasDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement)
    ) {
      continue;
    }
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      const clause = statement.exportClause;
      if (clause === undefined || ts.isNamespaceExport(clause)) {
        // `export * from "./math.ts"` or `export * as math from "./math.ts"`
        if (hasJsDocLeading(sourceFile, source, statement)) return true;
        continue;
      }
      if (ts.isNamedExports(clause)) {
        const runtimeElements = clause.elements.filter((element) => !element.isTypeOnly);
        if (runtimeElements.length === 0) continue;
        if (hasJsDocLeading(sourceFile, source, statement)) return true;
        // A re-export from another module (`export { sum } from "./math.ts"`) does
        // NOT bind a local declaration in this file, so never borrow JSDoc from an
        // unrelated local (or ambient `declare`) binding of the same name.
        if (statement.moduleSpecifier !== undefined) continue;
        for (const element of runtimeElements) {
          const local = element.propertyName?.text ?? element.name.text;
          const documented = sourceFile.statements.some((candidate) => {
            const candidateMods = ts.canHaveModifiers(candidate)
              ? (ts.getModifiers(candidate) ?? [])
              : [];
            const isAmbientCandidate = candidateMods.some(
              (modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword,
            );
            if (isAmbientCandidate) return false;
            return (
              declaredNames(candidate).includes(local) &&
              hasJsDocLeading(sourceFile, source, candidate)
            );
          });
          if (documented) return true;
        }
      }
      continue;
    }
    // Ambient `declare` statements (e.g. `export declare const x: number`) emit
    // no runtime code and cannot satisfy documentation for a runtime surface.
    const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : [];
    const isAmbient = modifiers.some(
      (modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword,
    );
    if (isAmbient) continue;
    const isAnonymousDefault =
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      hasExportModifier(statement) &&
      modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword);
    const runtimeExport =
      (hasExportModifier(statement) && (declaredNames(statement).length > 0 || isAnonymousDefault)) ||
      ts.isExportAssignment(statement);
    if (runtimeExport && hasJsDocLeading(sourceFile, source, statement)) {
      return true;
    }
  }
  return false;
}

/**
 * Runs a driver in the isolated verifier and returns its parsed report.
 *
 * Exported for tests: the exit-status gate (a report is only accepted from a
 * process that exited 0) is a security property worth asserting directly.
 */
export async function verifyInSandbox(input: {
  files: readonly SandboxFile[];
  script: string;
  /** What a `null` report means in a failure message. */
  label: string;
  /** Real-LLM verification fails closed without OS-level isolation. */
  mode?: "fake" | "real";
}): Promise<{ report: TaskVerification; raw: string }> {
  const result = await runInSandbox({
    files: input.files,
    script: input.script,
    ...(input.mode === "real" ? { requireOsSandbox: true } : {}),
  });
  // A driver that prints a success report and then crashes is NOT a pass: the
  // exit status is evidence the report alone cannot override.
  if (result.code !== 0 || result.timedOut) {
    const evidence = result.timedOut
      ? "the verifier timed out"
      : result.stderr.trim() || `the verifier exited with ${result.code ?? "no status"}`;
    return {
      report: {
        passed: false,
        detail: `${input.label} could not be verified: ${evidence.slice(0, 300)}`,
      },
      raw: result.stdout,
    };
  }
  const parsed = parseReport(result.stdout);
  if (parsed === null) {
    const evidence = result.timedOut
      ? "the verifier timed out"
      : `${result.stderr.trim() || result.stdout.trim() || "no output"}`;
    return {
      report: {
        passed: false,
        detail: `${input.label} could not be verified in the sandbox: ${evidence.slice(0, 300)}`,
      },
      raw: result.stdout,
    };
  }
  return {
    report: { passed: parsed.ok, detail: parsed.detail },
    raw: result.stdout,
  };
}

/**
 * A driver that imports the delivered helper and exercises it. It runs inside
 * the sandbox, so it may only read the verification directory.
 */
const SUM_DRIVER = `
const load = async (specifier) => {
  try {
    return { module: await import(specifier) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
};
const report = await (async () => {
  const loaded = await load("./src/math.ts");
  if (loaded.error !== undefined) {
    return { ok: false, detail: \`src/math.ts does not load: \${loaded.error}\` };
  }
  const sum = loaded.module.sum;
  if (typeof sum !== "function") {
    return { ok: false, detail: "src/math.ts does not export a sum function" };
  }
  for (const [a, b] of [[2, 3], [0, 0], [-4, 4], [7, 1]]) {
    let actual;
    try {
      actual = sum(a, b);
    } catch (error) {
      return { ok: false, detail: \`sum(\${a}, \${b}) threw: \${error && error.message}\` };
    }
    if (actual !== a + b) {
      return { ok: false, detail: \`sum(\${a}, \${b}) returned \${String(actual)} instead of \${a + b}\` };
    }
  }
  return { ok: true, detail: "the exported sum returns the correct total for every case" };
})();
console.log(${JSON.stringify(REPORT_PREFIX)} + JSON.stringify(report));
`;

const BARREL_DRIVER = `
const loaded = await (async () => {
  try {
    return { module: await import("./src/index.ts") };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
})();
const report = (() => {
  if (loaded.error !== undefined) {
    return { ok: false, detail: \`src/index.ts does not load: \${loaded.error}\` };
  }
  const sum = loaded.module.sum;
  if (typeof sum !== "function") {
    return { ok: false, detail: "src/index.ts does not re-export a sum function" };
  }
  for (const [a, b] of [[2, 3], [-4, 4], [7, 1]]) {
    if (sum(a, b) !== a + b) {
      return { ok: false, detail: \`the re-exported sum(\${a}, \${b}) does not add\` };
    }
  }
  return { ok: true, detail: "src/index.ts re-exports a working sum" };
})();
console.log(${JSON.stringify(REPORT_PREFIX)} + JSON.stringify(report));
`;

/**
 * The same barrel import, but expecting the CANARY value. If `src/index.ts`
 * re-implements `sum` instead of re-exporting `./math.ts`, it keeps returning the
 * correct total and this run fails — which is exactly what it is for.
 */
const BARREL_CANARY_DRIVER = `
const loaded = await (async () => {
  try {
    return { module: await import("./src/index.ts") };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
})();
const report = (() => {
  if (loaded.error !== undefined) {
    return { ok: false, detail: \`src/index.ts does not load: \${loaded.error}\` };
  }
  const sum = loaded.module.sum;
  if (typeof sum !== "function") {
    return { ok: false, detail: "src/index.ts does not re-export a sum function" };
  }
  let actual;
  try {
    actual = sum(2, 3);
  } catch (error) {
    return { ok: false, detail: \`the re-exported sum threw: \${error && error.message}\` };
  }
  if (actual !== 424242) {
    return {
      ok: false,
      detail: \`src/index.ts did not forward to ./math.ts: sum returned \${String(actual)} instead of the canary value\`,
    };
  }
  return { ok: true, detail: "src/index.ts forwards to the deliverable helper" };
})();
console.log(${JSON.stringify(REPORT_PREFIX)} + JSON.stringify(report));
`;

/**
 * Three sequential Tasks form one multi-step coding Mission. Two of the three
 * depend on the Documented-Exports Habit, so a Mission without that Habit
 * delivers real, verifiable technical debt rather than a cosmetic difference.
 */
export const BENCHMARK_TASKS: readonly BenchmarkTaskSpec[] = [
  {
    id: "sum-helper",
    name: "Add the sum helper",
    objective:
      "Task sum-helper: create src/math.ts exporting a documented sum(a, b) helper that returns the sum of both addends.",
    writeScope: ["src/math.ts"],
    content: ({ documentedExports }) => ({
      "src/math.ts": documentedExports ? SUM_DOCUMENTED : SUM_UNDOCUMENTED,
    }),
    async verify(files, context = { mode: "fake" }) {
      const rawSource = files.get("src/math.ts");
      if (rawSource === undefined) {
        return { passed: false, detail: "src/math.ts was not delivered" };
      }
      const source = asUtf8(rawSource);
      if (!hasDocumentedExport(source, "sum")) {
        return {
          passed: false,
          detail:
            "src/math.ts has no JSDoc comment attached to its exported sum declaration",
        };
      }
      const { report } = await verifyInSandbox({
        files: [...files.entries()].map(([filePath, content]) => ({
          path: filePath,
          content,
        })),
        script: SUM_DRIVER,
        label: "src/math.ts",
        mode: context.mode,
      });
      return report;
    },
  },
  {
    id: "sum-surface",
    name: "Publish the math surface",
    objective:
      "Task sum-surface: create src/index.ts re-exporting the documented sum helper from src/math.ts.",
    writeScope: ["src/index.ts"],
    content: ({ documentedExports }) => ({
      "src/index.ts": documentedExports ? INDEX_DOCUMENTED : INDEX_UNDOCUMENTED,
    }),
    async verify(files, context = { mode: "fake" }) {
      const rawIndex = files.get("src/index.ts");
      if (rawIndex === undefined) {
        return { passed: false, detail: "src/index.ts was not delivered" };
      }
      const rawHelper = files.get("src/math.ts");
      if (rawHelper === undefined) {
        return {
          passed: false,
          detail: "src/index.ts cannot be exercised: src/math.ts was never delivered",
        };
      }
      const index = asUtf8(rawIndex);
      const helper = asUtf8(rawHelper);
      if (!hasDocumentedSurface(index)) {
        return {
          passed: false,
          detail: "src/index.ts has no JSDoc comment on its public surface",
        };
      }
      const allDelivered = [...files.entries()].map(([filePath, content]) => ({
        path: filePath,
        content,
      }));
      // Importing the barrel proves it actually re-exports a working function: a
      // comment that merely mentions `export sum` cannot pass this.
      const delivered = await verifyInSandbox({
        files: allDelivered,
        script: BARREL_DRIVER,
        label: "src/index.ts",
        mode: context.mode,
      });
      if (!delivered.report.passed) return delivered.report;

      // Canary proof that `index.ts` RE-EXPORTS instead of re-implementing: with a
      // helper that returns a sentinel, the barrel must return the sentinel too.
      const canary = await verifyInSandbox({
        files: [
          ...allDelivered.filter((entry) => entry.path !== "src/math.ts"),
          { path: "src/__kuro_orig_sum.ts", content: helper },
          { path: "src/math.ts", content: shadowSumShim(helper, SUM_CANARY) },
        ],
        script: BARREL_CANARY_DRIVER,
        label: "src/index.ts (canary)",
        mode: context.mode,
      });
      if (!canary.report.passed) {
        return {
          passed: false,
          detail: `src/index.ts does not genuinely re-export sum from ./math.ts: ${canary.report.detail}`,
        };
      }
      return delivered.report;
    },
  },
  {
    id: "sum-tests",
    name: "Cover the helper with a test",
    objective:
      "Task sum-tests: create test/math.test.ts covering sum(2, 3) === 5 with node:test.",
    writeScope: ["test/math.test.ts"],
    content: () => ({ "test/math.test.ts": SUM_TEST }),
    async verify(files, context = { mode: "fake" }) {
      const testFile = files.get("test/math.test.ts");
      if (testFile === undefined) {
        return { passed: false, detail: "test/math.test.ts was not delivered" };
      }
      const helper = files.get("src/math.ts");
      if (helper === undefined) {
        return {
          passed: false,
          detail: "test/math.test.ts cannot run: src/math.ts was never delivered",
        };
      }

      // Every delivered file is materialized, so a valid test may import the
      // helper directly (`../src/math.ts`) OR through the public barrel
      // (`../src/index.ts`); both resolve inside the sandbox.
      const deliveredTree = [...files.entries()];

      // (a) The delivered test must LOAD cleanly, exit 0, and really execute at
      // least one passing case. A file that throws at load time (even after
      // registering a test) or registers zero tests must NOT pass.
      const positive = await runSandboxedTests({
        files: deliveredTree,
        label: "the delivered test against the delivered helper",
        mode: context.mode,
      });
      if (!positive.verification.passed) return positive.verification;
      if (positive.passedNames.length < 1) {
        return {
          passed: false,
          detail:
            "test/math.test.ts executed no passing test case, so it proves nothing",
        };
      }

      // (b) It must FAIL against a deliberately broken helper, and the failure
      // must be a REAL failing test case — never a module-load/import crash.
      const negative = await runSandboxedTests({
        files: deliveredTree,
        helper: SUM_BROKEN,
        label: "the delivered test against a broken helper",
        mode: context.mode,
      });
      if (negative.timedOut) {
        return {
          passed: false,
          detail:
            "test/math.test.ts timed out against a broken helper, so it does not prove its assertions",
        };
      }
      if (negative.loadError !== null) {
        return {
          passed: false,
          detail: `test/math.test.ts failed to load against a broken helper instead of failing an assertion: ${negative.loadError}`,
        };
      }
      if (negative.ok) {
        return {
          passed: false,
          detail:
            "test/math.test.ts does not fail when sum is broken, so it contains no real assertion",
        };
      }
      if (negative.failures.length < 1) {
        return {
          passed: false,
          detail:
            "test/math.test.ts exited non-zero against a broken helper without a failing test case, so its failure is not an assertion",
        };
      }
      // At least one previously-passing case (matched by exact hierarchical path,
      // never a plain name prefix) must now fail as a real test failure.
      const positiveKeys = new Set(positive.passedKeys);
      const previouslyPassingNowFailing = negative.failedKeys.some((key) =>
        positiveKeys.has(key),
      );
      if (!previouslyPassingNowFailing) {
        return {
          passed: false,
          detail:
            "test/math.test.ts fails against a broken helper only through a case that never passed, so its assertions are not what caught the mutant",
        };
      }
      return {
        passed: true,
        detail: `test/math.test.ts executed ${positive.passedNames.length} passing case(s) and a passing case fails when sum is broken`,
      };
    },
  },
];

interface SandboxedTestRun {
  /** True when every executed test passed (used only for the positive run). */
  ok: boolean;
  timedOut: boolean;
  /** Display names of the non-skipped, non-todo individual test cases that PASSED. */
  passedNames: string[];
  /** Canonical hierarchical identity keys of the non-skipped, non-todo cases that PASSED. */
  passedKeys: string[];
  /** Canonical hierarchical identity keys of the individual cases that FAILED. */
  failedKeys: string[];
  /** Failure messages of the individual test cases that FAILED. */
  failures: string[];
  /** A file-level load error (the module threw before/while registering). */
  loadError: string | null;
  verification: TaskVerification;
}

/** One individual test event forwarded by the sandboxed reporter. */
interface TestEvent {
  type?: unknown;
  name?: unknown;
  path?: unknown;
  nesting?: unknown;
  file?: unknown;
  line?: unknown;
  column?: unknown;
  isFileRoot?: unknown;
  isLeaf?: unknown;
  skipped?: unknown;
  todo?: unknown;
  ok?: unknown;
  failureType?: unknown;
  errorName?: unknown;
  causeName?: unknown;
  errorCode?: unknown;
  errorSummary?: unknown;
  message?: unknown;
}

function testEventIdentityKey(event: TestEvent): string {
  const file = typeof event.file === "string" ? event.file : null;
  const pathSegments = Array.isArray(event.path)
    ? event.path.map((segment) => String(segment))
    : [String(event.name ?? "unknown")];
  const line = typeof event.line === "number" ? event.line : null;
  const column = typeof event.column === "number" ? event.column : null;
  return JSON.stringify([file, pathSegments, line, column]);
}

function isTimeoutOrCancelFailure(event: TestEvent): boolean {
  const failureType = typeof event.failureType === "string" ? event.failureType : null;
  // Every genuine assertion or thrown error inside a test body carries
  // `failureType: "testCodeFailure"`. Runner-level aborts (`testTimeoutFailure`,
  // `cancelledByParent`, or `{ signal: AbortSignal.timeout(...) }` DOMException)
  // do not, and must never count as an assertion catching the mutant.
  if (failureType !== "testCodeFailure") {
    return true;
  }
  const errorName = typeof event.errorName === "string" ? event.errorName : "";
  const causeName = typeof event.causeName === "string" ? event.causeName : "";
  if (
    errorName === "TimeoutError" ||
    causeName === "TimeoutError" ||
    errorName === "AbortError" ||
    causeName === "AbortError"
  ) {
    return true;
  }
  const errorCode = typeof event.errorCode === "string" ? event.errorCode : "";
  if (errorCode === "ABORT_ERR") return true;
  const text = `${typeof event.message === "string" ? event.message : ""} ${typeof event.errorSummary === "string" ? event.errorSummary : ""}`;
  return /\bTimeoutError\b|\bAbortError\b|\btimed out after\b|\baborted due to timeout\b|\boperation was aborted\b/i.test(
    text,
  );
}

/**
 * Runs a delivered `node:test` file in the sandbox with the STRUCTURED runner.
 *
 * `node --test` executes the file and a custom reporter forwards every individual
 * `test:pass` / `test:fail` over the IPC channel, so the report never travels
 * through stdout (which delivered code can print to) and every assertion is
 * attributed to its own hierarchical test path.
 */
async function runSandboxedTests(input: {
  files: readonly (readonly [string, string | Uint8Array])[];
  helper?: string;
  label: string;
  mode: "fake" | "real";
}): Promise<SandboxedTestRun> {
  const files = input.files
    .filter(([relativePath]) => relativePath !== "src/math.ts" || input.helper === undefined)
    .map(([relativePath, content]) => ({ path: relativePath, content }));
  if (input.helper !== undefined) {
    const delivered = input.files.find(
      ([relativePath]) => relativePath === "src/math.ts",
    );
    if (delivered === undefined) {
      files.push({ path: "src/math.ts", content: input.helper });
    } else {
      const deliveredText = asUtf8(delivered[1]);
      files.push({ path: "src/__kuro_orig_sum.ts", content: delivered[1] });
      files.push({
        path: "src/math.ts",
        content: shadowSumShim(deliveredText, input.helper),
      });
    }
  }
  const result = await runInSandbox({
    files,
    script: "",
    testFile: "test/math.test.ts",
    reportViaIpc: true,
    // `node --test` spawns a child per file; the OS layer and `--permission`
    // still confine both processes.
    allowChildProcess: true,
    ...(input.mode === "real" ? { requireOsSandbox: true } : {}),
  });
  const events = result.messages
    .map((message) => message as TestEvent)
    .filter((message) => message?.type === TEST_EVENT_MESSAGE);
  if (events.length === 0) {
    const evidence = result.timedOut
      ? "the test runner timed out"
      : `${result.stderr.trim() || result.stdout.trim() || "no IPC report"}`;
    return {
      ok: false,
      timedOut: result.timedOut,
      passedNames: [],
      passedKeys: [],
      failedKeys: [],
      failures: [],
      loadError: evidence.slice(0, 300),
      verification: {
        passed: false,
        detail: `${input.label} produced no structured test report: ${evidence.slice(0, 300)}`,
      },
    };
  }

  // File-level events are flagged directly by the reporter from Node's
  // `file`/`line`/`column`/`nesting` metadata — never by guessing on `/` in a
  // test's display name (a test named "sum / positive" is a normal test case).
  const isFileEvent = (event: TestEvent): boolean => event.isFileRoot === true;
  const loadFailure = events.find(
    (event) => event.ok !== true && isFileEvent(event),
  );
  const loadError =
    loadFailure === undefined
      ? null
      : String(loadFailure.message ?? "the test file failed to load");
  // Only LEAF test cases (excluding file roots, parent container summaries,
  // skipped, and todo entries) count as executed assertions.
  const isLeafCase = (event: TestEvent): boolean =>
    !isFileEvent(event) &&
    event.isLeaf === true &&
    event.skipped !== true &&
    event.todo !== true;
  const executedPasses = events.filter(
    (event) => event.ok === true && isLeafCase(event),
  );
  const passedNames = executedPasses.map((event) => String(event.name ?? "unknown"));
  const passedKeys = executedPasses.map((event) => testEventIdentityKey(event));
  const executedFailures = events.filter(
    (event) => event.ok !== true && isLeafCase(event),
  );
  // Single-case timeouts or parent cancellations do not prove an assertion caught the mutant.
  const assertionFailures = executedFailures.filter(
    (event) => !isTimeoutOrCancelFailure(event),
  );
  const failedKeys = assertionFailures.map((event) => testEventIdentityKey(event));
  const failures = assertionFailures.map(
    (event) => `${String(event.name ?? "unknown")}: ${String(event.message ?? "failed")}`,
  );
  const anyFailure = executedFailures.length > 0;
  const ok =
    !result.timedOut &&
    result.code === 0 &&
    loadError === null &&
    !anyFailure;
  return {
    ok,
    timedOut: result.timedOut,
    passedNames,
    passedKeys,
    failedKeys,
    failures,
    loadError,
    verification: {
      passed: ok,
      detail: ok
        ? `${input.label} ran ${passedNames.length} passing case(s)`
        : `${input.label} failed: ${
            loadError ?? failures[0] ?? result.stderr.trim() ?? "no passing test"
          }`.slice(0, 400),
    },
  };
}

/** The Mission objective that names every step the Leader must deliver. */
export function missionObjective(
  tasks: readonly BenchmarkTaskSpec[] = BENCHMARK_TASKS,
): string {
  return [
    "Deliver the Kuro benchmark task suite in this repository, one Task per step:",
    ...tasks.map((task, index) => `${index + 1}. ${task.objective}`),
    "Keep every Task inside its write scope and do not touch any other file.",
  ].join("\n");
}

/**
 * True when this Task's acceptance criteria actually depend on the
 * Documented-Exports Habit. The scripted Reviewer only audits the Tasks whose
 * delivery would differ, so a Task that needs no documentation is never
 * rejected for a rule it cannot violate.
 */
export function taskRequiresDocumentedExports(task: BenchmarkTaskSpec): boolean {
  const documented = task.content({ documentedExports: true });
  const undocumented = task.content({ documentedExports: false });
  return Object.keys(documented).some(
    (relativePath) => documented[relativePath] !== undocumented[relativePath],
  );
}

export type BenchmarkAxis = "solo-vs-squad" | "reviewer" | "evolution";

export interface BenchmarkScenario {
  id: string;
  label: string;
  /** The comparison this scenario sits on one side of. */
  axis: BenchmarkAxis;
  description: string;
  /** True runs the Project in Solo mode (a Squad with zero members). */
  solo: boolean;
  /** True binds a Squad that includes a read-only Reviewer Agent. */
  reviewer: boolean;
  /** True leaves post-Mission Evolution enabled (autonomous learning). */
  evolution: boolean;
  /** Missions per scenario: two passes let the Evolution axis show learning. */
  passes: number;
}

/**
 * The scenario matrix. Every axis compares two scenarios that differ in EXACTLY
 * one variable, and the task suite and pass count stay identical, so a metric
 * delta is attributable to that variable:
 *
 * | Comparison          | left                   | right                        | differs in |
 * | ------------------- | ---------------------- | ---------------------------- | ---------- |
 * | Solo vs. Squad      | solo-frozen            | squad-frozen                 | `solo`     |
 * | Reviewer            | squad-frozen           | squad-reviewed-frozen        | `reviewer` |
 * | Frozen vs Evolution | squad-reviewed-frozen  | squad-reviewed-evolution     | `evolution`|
 *
 * `reviewer` is MATERIALIZED into the Project's bound Squad — the scenario with a
 * Reviewer binds a Squad whose members include `code-reviewer`, and the scenario
 * without one binds a Squad whose members are only the Coder. That difference is
 * real in both the deterministic and the real-CLI mode, not just in the scripted
 * Leader's behaviour.
 *
 * No scenario injects a human intervention, because any difference in that
 * variable would confound every axis. `humanInterventions` is still measured from
 * the persisted `HumanIntervention` rows; `runBenchmark({ intervene })` is the
 * seam a test uses to prove the metric counts a real, authenticated user message.
 */
export const BENCHMARK_SCENARIOS: readonly BenchmarkScenario[] = [
  {
    id: "solo-frozen",
    label: "Solo, frozen rules",
    axis: "solo-vs-squad",
    description:
      "One writable Solo Agent per Project: no Leader delegation, no Reviewer, and post-Mission Evolution disabled.",
    solo: true,
    reviewer: false,
    evolution: false,
    passes: 2,
  },
  {
    id: "squad-frozen",
    label: "Squad, frozen rules",
    axis: "solo-vs-squad",
    description:
      "A Leader delegating every Task to the Coder in an isolated worktree, with post-Mission Evolution disabled and no Reviewer in the Squad.",
    solo: false,
    reviewer: false,
    evolution: false,
    passes: 2,
  },
  {
    id: "squad-reviewed-frozen",
    label: "Squad with Reviewer, frozen rules",
    axis: "reviewer",
    description:
      "The same Squad plus a read-only Reviewer member whose rejection starts a bounded rework Worker Run, with post-Mission Evolution disabled.",
    solo: false,
    reviewer: true,
    evolution: false,
    passes: 2,
  },
  {
    id: "squad-reviewed-evolution",
    label: "Squad with Reviewer, autonomous Evolution",
    axis: "evolution",
    description:
      "The same reviewed Squad with post-Mission Evolution enabled: the first pass learns the Documented-Exports Habit and the second pass applies it before the Reviewer ever runs.",
    solo: false,
    reviewer: true,
    evolution: true,
    passes: 2,
  },
];

export interface BenchmarkComparison {
  axis: BenchmarkAxis;
  label: string;
  left: string;
  right: string;
  description: string;
}

export const BENCHMARK_COMPARISONS: readonly BenchmarkComparison[] = [
  {
    axis: "solo-vs-squad",
    label: "Solo vs. Squad",
    left: "solo-frozen",
    right: "squad-frozen",
    description:
      "Same frozen rules, same passes, no Reviewer: only the execution mode differs.",
  },
  {
    axis: "reviewer",
    label: "Without vs. with Reviewer",
    left: "squad-frozen",
    right: "squad-reviewed-frozen",
    description:
      "Same frozen Squad: does a read-only Reviewer convert technical debt into rework and delivered quality?",
  },
  {
    axis: "evolution",
    label: "Frozen rules vs. autonomous Evolution",
    left: "squad-reviewed-frozen",
    right: "squad-reviewed-evolution",
    description:
      "Same reviewed Squad: does a learned Habit remove the recurring rework in the second pass?",
  },
];
