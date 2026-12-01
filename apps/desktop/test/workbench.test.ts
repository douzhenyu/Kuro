import "./domSetup.ts";

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  HarnessAdapter,
  HarnessRunRequest,
  HarnessStreamEvent,
  MissionDetail,
  MissionEvent,
  ProjectBinding,
} from "@kuro/core";
import { createDaemon } from "../../daemon/src/daemon.ts";
import { canonicalPath } from "../../daemon/src/paths.ts";
import { FakeHarnessAdapter } from "../../daemon/src/harness/fakeAdapter.ts";
import { descriptorFor, specFor } from "../../daemon/src/harness/specs.ts";
import type {
  ExternalLauncher,
  ExternalTarget,
} from "../../daemon/src/externalLauncher.ts";
import {
  gitCommit,
  makeGitRepository,
  makeTempDir,
  postJson,
  removeDir,
  runGit,
} from "../../daemon/test/helpers.ts";
import {
  createKuroApiClient,
  KuroApiError,
  type KuroApiClient,
} from "../src/lib/api.ts";

// These are live-Daemon integration tests: real HTTP/SSE callbacks resolve
// between `act` scopes, so React's advisory "not wrapped in act" message is
// harness noise rather than a product defect. Only that exact message is
// filtered; every other console error still fails the run visibly.
const consoleError = console.error.bind(console);
console.error = (...args: unknown[]) => {
  if (
    typeof args[0] === "string" &&
    args[0].includes("not wrapped in act")
  ) {
    return;
  }
  consoleError(...args);
};
import { useWorkbench } from "../src/workbench/useWorkbench.ts";
import { WorkbenchView } from "../src/workbench/WorkbenchView.tsx";
import { WorkerDrawer } from "../src/workbench/WorkerDrawer.tsx";

// ---------------------------------------------------------------------------
// Real DOM harness
// ---------------------------------------------------------------------------

async function mount(element: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
    // Let the initial live asset load settle inside this act scope instead of
    // resolving into an un-acted React update a tick later.
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  return {
    container,
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function settle(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function flush(milliseconds = 10): Promise<void> {
  await act(async () => {
    await settle(milliseconds);
  });
}

async function waitForDom(
  predicate: () => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await flush(15);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

/**
 * Runs one Daemon read inside an `act` scope. The Workbench updates from real
 * HTTP/SSE callbacks, so yielding to the event loop outside `act` would let a
 * callback resolve in the gap and produce a spurious act warning.
 */
async function read<T>(work: () => Promise<T>): Promise<T> {
  let value!: T;
  await act(async () => {
    value = await work();
  });
  return value;
}

/** An act-aware poll for an asynchronous Daemon condition. */
async function waitForValue<T>(
  check: () => Promise<T | null | undefined>,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read(check);
    if (value !== null && value !== undefined) return value;
    await flush(20);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

async function click(element: HTMLElement | null | undefined): Promise<void> {
  assert.ok(element, "the clickable element exists");
  await act(async () => {
    element.focus();
    element.click();
    // Let the action's first async step settle inside the scope.
    await settle(25);
  });
}

function query(container: HTMLElement, selector: string): HTMLElement | null {
  return container.querySelector(selector) as HTMLElement | null;
}

function text(container: HTMLElement): string {
  return container.textContent ?? "";
}

async function typeInto(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): Promise<void> {
  const prototype =
    element instanceof window.HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  assert.ok(setter, "a native value setter exists");
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** The mounted Workbench, exactly as the App composes it. */
function WorkbenchScreen({ api }: { api: KuroApiClient }) {
  const controller = useWorkbench(api);
  return createElement(WorkbenchView, { controller, api });
}

// ---------------------------------------------------------------------------
// Daemon fixtures
// ---------------------------------------------------------------------------

type RunScript = (
  request: HarnessRunRequest,
  context: { signal: AbortSignal | undefined },
) => void | Promise<void>;

interface LeaderTools {
  call(name: string, args?: Record<string, unknown>): Promise<unknown>;
}

/** A scripted Leader Session talking to the real Commander MCP endpoint. */
function leaderScript(
  body: (tools: LeaderTools, request: HarnessRunRequest) => Promise<void>,
): RunScript {
  return async (request) => {
    const server = request.mcpServers?.[0];
    assert.ok(server, "a Squad Leader Session receives the Commander endpoint");
    const client = new Client({ name: "workbench-ui-leader", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: server.headers ?? {} },
    });
    await client.connect(transport);
    try {
      const tools: LeaderTools = {
        async call(name, args = {}) {
          const result = (await client.callTool({
            name,
            arguments: args,
          })) as { content?: { type: string; text?: string }[]; isError?: boolean };
          const value = result.content?.find((entry) => entry.type === "text")?.text;
          if (result.isError) throw new Error(value ?? `Commander ${name} failed`);
          assert.ok(value, `Commander ${name} returns JSON`);
          return JSON.parse(value) as unknown;
        },
      };
      await body(tools, request);
    } finally {
      await client.close().catch(() => {});
    }
  };
}

/**
 * A Worker Harness that streams output immediately, then performs its scripted
 * work once the test releases the gate. The script can use the Daemon's real
 * `permissionGate`, exactly as an interactive CLI does.
 */
class GatedCoderAdapter implements HarnessAdapter {
  readonly descriptor = descriptorFor(specFor("codex"), {
    installed: true,
    version: "0.0.0-gated",
    binaryPath: null,
  });
  private readonly gate: Promise<void>;
  private readonly work: (request: HarnessRunRequest) => Promise<void>;
  private readonly beforeGate:
    | ((request: HarnessRunRequest) => Promise<void>)
    | undefined;

  constructor(
    gate: Promise<void>,
    work: (request: HarnessRunRequest) => Promise<void>,
    beforeGate?: (request: HarnessRunRequest) => Promise<void>,
  ) {
    this.gate = gate;
    this.work = work;
    this.beforeGate = beforeGate;
  }

  async *run(
    request: HarnessRunRequest,
    signal?: AbortSignal,
  ): AsyncIterable<HarnessStreamEvent> {
    yield { type: "output", text: "Reading src.ts in the isolated worktree…\n" };
    yield { type: "tool", tool: "read", label: "src.ts", status: "done" };
    if (this.beforeGate !== undefined) await this.beforeGate(request);
    await waitForGate(this.gate, signal);
    if (signal?.aborted) throw new Error("gated Harness Run aborted");
    await this.work(request);
    yield { type: "token_usage", inputTokens: 120, outputTokens: 30 };
    yield { type: "completed", summary: "Updated src.ts" };
  }
}

function waitForGate(
  gate: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("gated Harness Run aborted"));
      return;
    }
    const onAbort = (): void => reject(new Error("gated Harness Run aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    void gate.then(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function setup(
  t: TestContext,
  options: {
    leader?: RunScript;
    claudeAdapter?: HarnessAdapter;
    coderGate?: Promise<void>;
    coderRun?: (request: HarnessRunRequest) => Promise<void>;
    coderWritesBeforeGate?: boolean;
  } = {},
) {
  const root = await makeTempDir("workbench-ui");
  const businessRepo = await makeGitRepository(root, "workbench-ui-repo");
  const worktreesRoot = path.join(root, "worktrees");
  const launches: { target: ExternalTarget; directory: string }[] = [];
  const launcher: ExternalLauncher = {
    async open(target, directory) {
      launches.push({ target, directory });
    },
  };
  const coderGate = options.coderGate ?? Promise.resolve();
  const coderRun =
    options.coderRun ??
    (async (request: HarnessRunRequest) => {
      // A distinct marker per objective keeps consecutive delivered Missions
      // real edits even after an earlier Mission's merge landed in the primary.
      await writeFile(
        path.join(request.projectPath, "src.ts"),
        `export const answer = 43; // ${request.objective}\n`,
        "utf8",
      );
    });
  const daemon = await createDaemon({
    homeRepoPath: path.join(root, "kuro-home"),
    stateDbPath: path.join(root, ".kuro", "state.db"),
    worktreesRoot,
    port: 0,
    defaultWorkerTimeoutMs: 20_000,
    externalLauncher: launcher,
    adapters: [
      options.claudeAdapter ??
        new FakeHarnessAdapter({
          id: "claude",
          delayMs: 5,
          onRun: options.leader ?? (async () => {}),
          events: [
            { type: "output", text: "Dispatch Plan submitted for your approval.\n" },
            { type: "token_usage", inputTokens: 200, outputTokens: 40 },
            { type: "completed", summary: "Leader turn settled." },
          ],
        }),
      new GatedCoderAdapter(
        coderGate,
        coderRun,
        options.coderWritesBeforeGate === true
          ? async (request) => {
              await writeFile(
                path.join(request.projectPath, "src.ts"),
                "export const answer = 43;\n",
                "utf8",
              );
            }
          : undefined,
      ),
      new FakeHarnessAdapter({ id: "opencode", onRun: async () => {} }),
      new FakeHarnessAdapter({ id: "pi", onRun: async () => {} }),
    ],
    externalSkillsDirs: [],
  });
  t.after(async () => {
    await daemon.stop();
    await removeDir(root);
  });
  const { url } = await daemon.start();
  return {
    daemon,
    url,
    root,
    businessRepo,
    worktreesRoot,
    launches,
    api: createKuroApiClient({
      baseUrl: url,
      controlToken: daemon.controlToken,
    }),
  };
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

test("Issue #8 / Spec 1-4: register a Project, start a Squad Mission, approve its plan, and interject in the live Worker drawer", async (t) => {
  const gate = deferred();
  const { api, businessRepo, launches } = await setup(t, {
    coderGate: gate.promise,
    coderWritesBeforeGate: true,
    leader: leaderScript(async (tools) => {
      const plan = (await tools.call("plan_submit", {
        summary: "Let the coder update src.ts",
        dispatches: [
          {
            agentId: "coder",
            objective: "Update src.ts",
            writeScope: ["src.ts"],
            estimatedCostTier: "low",
          },
        ],
      })) as { decision: string };
      if (plan.decision !== "approved") return;
      const dispatched = (await tools.call("worker_dispatch", {
        objective: "Update src.ts",
        writeScope: ["src.ts"],
        agentId: "coder",
      })) as { workerRunId: string };
      // Wait until the attempt is terminal (the interjection stops it), so the
      // Leader turn settles while the test still holds the drawer open.
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const status = (await tools.call("worker_status", {
          workerRunId: dispatched.workerRunId,
        })) as { workerRun: { state: string } };
        if (["completed", "cancelled", "failed", "interrupted", "timed_out"].includes(status.workerRun.state)) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }),
  });

  const view = await mount(createElement(WorkbenchScreen, { api }));
  t.after(() => view.unmount());

  // 1. Register the local Git repository as a Project through the dialog.
  await waitForDom(
    () => text(view.container).includes("还没有登记 Project"),
    "the empty Workbench",
  );
  const registerFirst = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "登记第一个 Project",
  ) as HTMLElement | undefined;
  await click(registerFirst);
  await waitForDom(
    () => query(view.container, '[data-testid="new-project-dialog"]') !== null,
    "the New Project dialog",
  );
  await typeInto(
    query(view.container, 'input[aria-label="Project 名称"]') as HTMLInputElement,
    "Live Workbench",
  );
  await typeInto(
    query(view.container, 'input[aria-label="本地仓库路径"]') as HTMLInputElement,
    businessRepo,
  );
  await click(query(view.container, '[data-testid="register-project"]'));
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  const projects = await read(() => api.listProjects());
  assert.equal(projects.length, 1);
  assert.equal(projects[0]?.mode, "squad");
  assert.equal(projects[0]?.path, canonicalPath(businessRepo));
  assert.equal(launches.length, 0);

  // 2. Start a Mission from the live composer.
  await typeInto(
    query(view.container, 'textarea[aria-label="Mission 目标"]') as HTMLTextAreaElement,
    "Ship the live workbench slice",
  );
  await click(query(view.container, '[data-testid="start-mission"]'));
  await waitForDom(
    () => query(view.container, '[data-testid="mission-stream"]') !== null,
    "the Mission stream",
  );

  // 3. The Dispatch Plan card gates execution until the human approves it.
  await waitForDom(
    () => query(view.container, '[data-testid="plan-approval"]') !== null,
    "the Dispatch Plan card",
  );
  assert.match(text(view.container), /批准前不会启动任何 Worker Run/);
  const missions = await read(() => api.listMissions());
  assert.equal(missions.length, 1);
  const missionId = missions[0]!.id;
  await click(query(view.container, '[data-testid="plan-approve"]'));
  await waitForDom(
    () => query(view.container, "button[data-worker-run-id]") !== null,
    "the Squad progress card",
  );

  // 4. Open the live Worker drawer: streaming output and the diff surface.
  const row = query(
    view.container,
    "button[data-worker-run-id]",
  ) as HTMLElement;
  await click(row);
  await waitForDom(
    () => query(view.container, '[data-testid="worker-drawer"]') !== null,
    "the Worker drawer",
  );
  await waitForDom(
    () =>
      query(view.container, '[data-testid="worker-output"]')?.textContent?.includes(
        "Reading src.ts",
      ) ?? false,
    "the live Worker output",
  );

  // The drawer shows the running attempt's worktree diff BEFORE its ChangeSet
  // exists (the Worker is still gated and has not completed).
  await waitForDom(
    () =>
      query(view.container, '[data-testid="diff-view"]')?.textContent?.includes(
        "answer = 43",
      ) ?? false,
    "the live worktree diff in the drawer",
  );

  // 5. Interject live over HTTP; the Daemon records a human intervention.
  await typeInto(
    query(
      view.container,
      'input[aria-label="向 Worker Run 插话"]',
    ) as HTMLInputElement,
    "Only touch src.ts",
  );
  await click(query(view.container, '[data-testid="worker-interject"]'));
  const interventions = await waitForValue(
    async () => {
      const recorded = await api.listInterventions(missionId);
      return recorded.length > 0 ? recorded : null;
    },
    "the human intervention to be recorded",
  );
  assert.equal(interventions[0]?.message, "Only touch src.ts");
  assert.equal(interventions[0]?.source, "user");
  const detail = await read(() => api.getMission(missionId));
  assert.equal(detail.humanInterventions.length, 1);

  // 6. Release the Worker and verify attempt 2 delivers a ChangeSet diff.
  gate.resolve();
  await waitForDom(
    () =>
      [...view.container.querySelectorAll("button[data-worker-run-id]")].some(
        (element) => element.textContent?.includes("第 2 次"),
      ),
    "the follow-up Worker Run attempt",
  );
  const attempts = [
    ...view.container.querySelectorAll("button[data-worker-run-id]"),
  ];
  await click(attempts[attempts.length - 1] as HTMLElement | undefined);
  await waitForDom(
    () => query(view.container, '[data-testid="diff-view"]') !== null,
    "the Worker Run diff",
  );
  assert.match(
    query(view.container, '[data-testid="diff-view"]')?.textContent ?? "",
    /answer = 43/,
  );
  const withChangeSet = await waitForValue(
    async () => {
      const current = await api.getMission(missionId);
      return current.changeSets.length > 0 ? current : null;
    },
    "the follow-up ChangeSet",
  );
  assert.deepEqual(withChangeSet.changeSets[0]?.changedFiles, ["src.ts"]);
});

test("Issue #8 / Spec 6: the Acceptance Boundary renders the integrated diff, opens it externally, and merges safely", async (t) => {
  const { daemon, api, businessRepo, worktreesRoot, launches } = await setup(t);

  // A real Project, a real Integration branch/worktree, and a Mission already at
  // its human acceptance boundary.
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Acceptance Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  const integrationPath = path.join(worktreesRoot, "acceptance-integration");
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-accept/integration",
    integrationPath,
    "HEAD",
  ]);
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 44;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: integrated acceptance change");
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);

  const mission = daemon.store.createMission({
    id: "mission-accept",
    projectId: project.body.id,
    objective: "Deliver the acceptance slice",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  for (const state of ["planning", "executing", "verifying"] as const) {
    daemon.store.updateMissionState(mission.id, state);
  }
  daemon.store.recordMissionIntegration({
    id: "integration-accept",
    missionId: mission.id,
    branch: "kuro/mission-accept/integration",
    baseCommit,
    headCommit,
    state: "merged",
    mergedChangeSetIds: [],
    changedFiles: ["src.ts"],
    conflicts: [],
    crossMissionOverlaps: [],
    worktreePath: integrationPath,
  });
  daemon.store.updateMissionState(mission.id, "awaiting_acceptance");

  const view = await mount(createElement(WorkbenchScreen, { api }));
  t.after(() => view.unmount());

  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, "[data-mission-id]"));
  await waitForDom(
    () => query(view.container, '[data-testid="acceptance-panel"]') !== null,
    "the Acceptance Boundary",
  );
  await waitForDom(
    () => query(view.container, '[data-testid="diff-view"]') !== null,
    "the integrated diff",
  );
  assert.match(
    query(view.container, '[data-testid="diff-view"]')?.textContent ?? "",
    /answer = 44/,
  );
  assert.match(text(view.container), /kuro\/mission-accept\/integration/);

  // Opening externally uses the authoritative Integration worktree path.
  await click(query(view.container, '[data-testid="acceptance-open-terminal"]'));
  await waitForDom(() => launches.length === 1, "the external launch");
  assert.equal(launches[0]?.target, "terminal");
  assert.match(launches[0]?.directory ?? "", /acceptance-integration$/);

  // Safe merge into the clean primary branch.
  await click(query(view.container, '[data-testid="acceptance-merge"]'));
  const merged = await waitForValue(
    async () => {
      const current: MissionDetail = await api.getMission(mission.id);
      return current.mission.state === "completed" ? current : null;
    },
    "the merged Mission",
  );
  assert.equal(merged.acceptance?.strategy, "merge");
  assert.equal(merged.acceptance?.primaryBranch, "main");
  assert.match(
    await read(() => runGit(businessRepo, ["show", "HEAD:src.ts"])),
    /answer = 44/,
  );
});

test("Issue #8 / Spec 2: a Project can be registered Solo and re-bound to a Squad later", async (t) => {
  const { api, businessRepo } = await setup(t);
  const view = await mount(createElement(WorkbenchScreen, { api }));
  t.after(() => view.unmount());

  await waitForDom(
    () => text(view.container).includes("还没有登记 Project"),
    "the empty Workbench",
  );
  const registerFirst = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "登记第一个 Project",
  ) as HTMLElement | undefined;
  await click(registerFirst);
  await waitForDom(
    () => query(view.container, '[data-testid="new-project-dialog"]') !== null,
    "the New Project dialog",
  );
  await typeInto(
    query(view.container, 'input[aria-label="Project 名称"]') as HTMLInputElement,
    "Solo Project",
  );
  await typeInto(
    query(view.container, 'input[aria-label="本地仓库路径"]') as HTMLInputElement,
    businessRepo,
  );
  await typeInto(
    query(view.container, 'input[aria-label="Worktree setup hook"]') as HTMLInputElement,
    "ln -s ../.env .env",
  );
  const soloButton = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Solo Agent",
  ) as HTMLElement | undefined;
  await click(soloButton);
  const agentSelect = query(
    view.container,
    'select[aria-label="选择 Solo Agent"]',
  ) as HTMLSelectElement | null;
  assert.ok(agentSelect);
  await click(query(view.container, '[data-testid="register-project"]'));
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Solo Project overview",
  );

  const soloProject = (await read(() => api.listProjects()))[0];
  assert.ok(soloProject);
  assert.equal(soloProject.mode, "solo");
  assert.equal(soloProject.setupHook, "ln -s ../.env .env");

  // Re-bind the SAME Project to a reusable Squad.
  await click(query(view.container, '[data-testid="toggle-rebind"]'));
  await waitForDom(
    () => query(view.container, '[data-testid="binding-fields"]') !== null,
    "the rebind form",
  );
  const squadButton = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Squad",
  ) as HTMLElement | undefined;
  await click(squadButton);
  await click(query(view.container, '[data-testid="save-binding"]'));
  // The rebind form only closes once the action (and its Home Repo commit) has
  // fully settled, so the assertion below never races a half-written binding.
  await waitForDom(
    () => query(view.container, '[data-testid="save-binding"]') === null,
    "the rebind to settle",
  );
  const rebound = await waitForValue(
    async () => {
      const projects: ProjectBinding[] = await api.listProjects();
      return projects[0]?.mode === "squad" ? projects[0] : null;
    },
    "the Project to be re-bound to a Squad",
  );
  assert.equal(rebound.id, soloProject.id);
  assert.equal(rebound.squad, "starter-squad");
});

test("Issue #8 / Spec 5: cross-Mission overlap warnings and the token/context inspectors read Daemon state", async (t) => {
  const { daemon, api, businessRepo } = await setup(t);
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Inspector Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);

  const first = daemon.store.createMission({
    id: "mission-inspect-one",
    projectId: project.body.id,
    objective: "Own src.ts",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  daemon.store.createTask({
    id: "task-inspect-one",
    missionId: first.id,
    objective: "Write src.ts",
    writeScope: ["src.ts"],
  });
  const second = daemon.store.createMission({
    id: "mission-inspect-two",
    projectId: project.body.id,
    objective: "Also own src.ts",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  daemon.store.createTask({
    id: "task-inspect-two",
    missionId: second.id,
    objective: "Write src.ts too",
    writeScope: ["src.ts"],
  });

  const view = await mount(createElement(WorkbenchScreen, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await waitForDom(
    () => query(view.container, '[data-testid="overlap-warning"]') !== null,
    "the cross-Mission overlap warning",
  );
  assert.match(text(view.container), /src\.ts/);

  await click(query(view.container, "[data-mission-id]"));
  await waitForDom(
    () => query(view.container, '[data-testid="mission-stream"]') !== null,
    "the Mission stream",
  );
  await click(query(view.container, '[data-testid="inspect-token-usage"]'));
  await waitForDom(
    () => query(view.container, '[data-testid="token-usage"]') !== null,
    "the token usage inspector",
  );
  assert.match(text(view.container), /输入 Tokens/);
  await click(query(view.container, '[data-testid="inspect-context-snapshots"]'));
  await waitForDom(
    () =>
      query(view.container, '[data-testid="mission-inspector"]')?.textContent?.includes(
        "Context Snapshot",
      ) ?? false,
    "the Context Snapshot inspector",
  );
  const usage = await read(() => api.getMissionTokenUsage(first.id));
  assert.deepEqual(usage.total, { inputTokens: 0, outputTokens: 0 });
});

test("Issue #8 / Spec 5: an independent Permission Gate is answered end-to-end from the live stream", async (t) => {
  const { daemon, api, businessRepo } = await setup(t, {
    // The Worker asks the Daemon's real gate before its non-routine action, so
    // the request is pending in memory exactly like a live CLI's prompt.
    coderRun: async (request) => {
      const gate = request.permissionGate;
      assert.ok(gate, "a writable Worker Run receives the Permission Gate");
      await gate.authorize({
        kind: "command",
        action: "rm -rf /tmp/outside-the-worktree",
        reason: "The Task asks to clean a host directory",
      });
    },
  });
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Permission Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  const mission = daemon.store.createMission({
    id: "mission-permission",
    projectId: project.body.id,
    objective: "Ask before touching the host",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  daemon.store.updateMissionState(mission.id, "planning");
  daemon.store.updateMissionState(mission.id, "executing");

  const view = await mount(createElement(WorkbenchScreen, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, "[data-mission-id]"));
  await waitForDom(
    () => query(view.container, '[data-testid="mission-stream"]') !== null,
    "the Mission stream",
  );

  const dispatched = await read(() =>
    daemon.dispatch.dispatch(mission.id, {
      objective: "Clean a host directory",
      acceptanceCriteria: [],
      writeScope: [],
      dependsOn: [],
      agentId: "coder",
    }),
  );
  await waitForDom(
    () => query(view.container, '[data-testid="permission-prompt"]') !== null,
    "the Permission Gate card",
  );
  assert.match(text(view.container), /rm -rf \/tmp\/outside-the-worktree/);

  await click(query(view.container, '[data-testid="permission-allow"]'));
  const decided = await waitForValue(
    async () => {
      const current = await api.getMission(mission.id);
      return current.permissionRequests[0]?.state === "allowed" ? current : null;
    },
    "the Permission Gate decision",
  );
  assert.equal(decided.permissionRequests[0]?.state, "allowed");
  const settled = await waitForValue(
    async () => {
      const run = daemon.store.getWorkerRun(dispatched.workerRunId);
      return run?.state === "completed" ? run : null;
    },
    "the Worker Run to resume after the decision",
  );
  assert.equal(settled.state, "completed");
});

// ---------------------------------------------------------------------------
// Review-fix regressions (Issue #8)
// ---------------------------------------------------------------------------

/** A Leader that takes one real Mission all the way to `awaiting_acceptance`. */
function deliveryLeader(): RunScript {
  return leaderScript(async (tools, request) => {
    const planned = (await tools.call("plan_submit", {
      summary: `Deliver ${request.objective}`,
      dispatches: [
        {
          agentId: "coder",
          objective: request.objective,
          writeScope: ["src.ts"],
          estimatedCostTier: "low",
        },
      ],
    })) as { decision: string };
    if (planned.decision !== "approved") return;
    const dispatched = (await tools.call("worker_dispatch", {
      objective: request.objective,
      writeScope: ["src.ts"],
      agentId: "coder",
    })) as { workerRunId: string };
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const status = (await tools.call("worker_status", {
        workerRunId: dispatched.workerRunId,
      })) as { workerRun: { state: string } };
      if (
        ["completed", "failed", "cancelled", "timed_out", "interrupted"].includes(
          status.workerRun.state,
        )
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await tools.call("mission_integrate", {});
    await tools.call("mission_complete", { summary: "delivered" });
  });
}

async function driveToAcceptance(
  api: KuroApiClient,
  projectId: string,
  objective: string,
): Promise<MissionDetail> {
  const mission = await read(() => api.startMission({ projectId, objective }));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const plans = await read(() => api.getMissionPlans(mission.id));
    if (plans.plan?.state === "pending") {
      await read(() => api.approveMissionPlan(mission.id));
    }
    const detail = await read(() => api.getMission(mission.id));
    if (detail.mission.state === "awaiting_acceptance") return detail;
    if (
      ["completed", "failed", "interrupted"].includes(detail.mission.state)
    ) {
      throw new Error(
        `Mission reached ${detail.mission.state} instead of awaiting_acceptance: ${detail.mission.failureReason ?? "no reason"}\n` +
          JSON.stringify({
            workerRuns: detail.workerRuns.map((run) => [run.attempt, run.state, run.failureReason, run.worktreePath, run.baseCommit, run.branch]),
            friction: detail.friction.map((entry) => [entry.kind, entry.message]),
            plans: detail.plans.map((plan) => [plan.revision, plan.state]),
            changeSets: detail.changeSets.length,
          }),
      );
    }
    await flush(25);
  }
  throw new Error("Timed out driving the Mission to awaiting_acceptance");
}

test("Issue #8 / Fix 9: a real Mission reaches the Acceptance Boundary, merges cleanly, and refuses a dirty primary checkout", async (t) => {
  const { api, businessRepo } = await setup(t, { leader: deliveryLeader() });
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Driven Acceptance",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);

  const view = await mount(createElement(WorkbenchScreen, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  const openMission = async (missionId: string): Promise<void> => {
    await click(query(view.container, '[data-testid="refresh-workbench"]'));
    await waitForDom(
      () => query(view.container, `[data-mission-id="${missionId}"]`) !== null,
      `the Mission ${missionId} row`,
    );
    await click(query(view.container, `[data-mission-id="${missionId}"]`));
  };

  // 1. A real Mission through execute → integrate → accept boundary.
  const first = await driveToAcceptance(
    api,
    project.body.id,
    "Ship the first integrated change",
  );
  await openMission(first.mission.id);
  await waitForDom(
    () => query(view.container, '[data-testid="acceptance-panel"]') !== null,
    "the Acceptance Boundary",
  );
  await waitForDom(
    () =>
      query(view.container, '[data-testid="diff-view"]')?.textContent?.includes(
        "answer = 43",
      ) ?? false,
    "the integrated diff",
  );
  assert.match(
    query(view.container, '[data-testid="acceptance-primary-state"]')
      ?.textContent ?? "",
    /干净可合并/,
  );
  await click(query(view.container, '[data-testid="acceptance-merge"]'));
  const merged = await waitForValue(
    async () => {
      const current = await api.getMission(first.mission.id);
      return current.mission.state === "completed" ? current : null;
    },
    "the merged Mission",
  );
  assert.equal(merged.acceptance?.strategy, "merge");
  await waitForDom(
    () =>
      query(view.container, '[data-testid="acceptance-result"]')?.textContent?.includes(
        "合并到主分支",
      ) ?? false,
    "the acceptance result",
  );

  // 2. A dirty primary checkout refuses merge but offers keep-branch.
  await click(query(view.container, '[aria-label="返回 Project 概览"]'));
  const second = await driveToAcceptance(
    api,
    project.body.id,
    "Ship the second change onto a dirty checkout",
  );
  await writeFile(
    path.join(businessRepo, "README.md"),
    "# Business repo\n\nuncommitted local work\n",
    "utf8",
  );
  await openMission(second.mission.id);
  await waitForDom(
    () => query(view.container, '[data-testid="acceptance-panel"]') !== null,
    "the dirty-checkout Acceptance Boundary",
  );
  await waitForDom(
    () =>
      query(view.container, '[data-testid="acceptance-primary-state"]')
        ?.textContent?.includes("有未提交改动") ?? false,
    "the dirty primary checkout state",
  );
  assert.equal(
    (query(view.container, '[data-testid="acceptance-merge"]') as
      | HTMLButtonElement
      | null)?.disabled,
    true,
    "merge is refused while the primary checkout is dirty",
  );
  assert.match(text(view.container), /keep the branch|保留分支/);
  await click(query(view.container, '[data-testid="acceptance-keep-branch"]'));
  const kept = await waitForValue(
    async () => {
      const current = await api.getMission(second.mission.id);
      return current.mission.state === "completed" ? current : null;
    },
    "the kept-branch Mission",
  );
  assert.equal(kept.acceptance?.strategy, "keep_branch");
  await waitForDom(
    () =>
      query(view.container, '[data-testid="acceptance-result"]')?.textContent?.includes(
        "保留分支",
      ) ?? false,
    "the keep-branch result",
  );

  // 3. PR handoff renders the returned title and body.
  await click(query(view.container, '[aria-label="返回 Project 概览"]'));
  const third = await driveToAcceptance(
    api,
    project.body.id,
    "Ship the third change as a pull request",
  );
  await openMission(third.mission.id);
  await waitForDom(
    () => query(view.container, '[data-testid="acceptance-panel"]') !== null,
    "the PR Acceptance Boundary",
  );
  await click(query(view.container, '[data-testid="acceptance-pr"]'));
  const handoff = await waitForValue(
    async () => {
      const current = await api.getMission(third.mission.id);
      return current.acceptance?.strategy === "pr_handoff" ? current : null;
    },
    "the PR handoff",
  );
  assert.equal(handoff.acceptance?.strategy, "pr_handoff");
  await waitForDom(
    () =>
      (query(view.container, '[data-testid="acceptance-result"]')?.textContent ?? "")
        .includes("PR：") ?? false,
    "the PR handoff payload",
  );
  const handoffText =
    query(view.container, '[data-testid="acceptance-result"]')?.textContent ??
    "";
  assert.match(handoffText, /pull request/i);
  assert.match(handoffText, /primary checkout was left untouched/);

  // Reopening the accepted Mission (a reload) still shows the persisted PR
  // branch, title, and body from Daemon state.
  await click(query(view.container, '[aria-label="返回 Project 概览"]'));
  await click(query(view.container, '[data-testid="refresh-workbench"]'));
  await waitForDom(
    () => query(view.container, `[data-mission-id="${third.mission.id}"]`) !== null,
    "the accepted Mission row after reload",
  );
  await click(query(view.container, `[data-mission-id="${third.mission.id}"]`));
  await waitForDom(
    () =>
      (query(view.container, '[data-testid="acceptance-result"]')?.textContent ?? "")
        .includes("PR：") ?? false,
    "the persisted PR payload after reopening",
  );
  const reopened =
    query(view.container, '[data-testid="acceptance-result"]')?.textContent ??
    "";
  assert.match(reopened, /primary checkout was left untouched/);
  assert.match(reopened, /kuro\//);
});

test("Issue #8 / Fix 2: switching Missions never shows or acts on the previous Mission's acceptance state", async (t) => {
  const { daemon, api, businessRepo, worktreesRoot } = await setup(t);
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Switch Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);

  // Mission A has a real integration diff; Mission B has none.
  const integrationPath = path.join(worktreesRoot, "switch-integration");
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-switch-a/integration",
    integrationPath,
    "HEAD",
  ]);
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 44;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: switch acceptance");
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);

  const missionA = daemon.store.createMission({
    id: "mission-switch-a",
    projectId: project.body.id,
    objective: "Mission A delivers a diff",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  for (const state of ["planning", "executing", "verifying"] as const) {
    daemon.store.updateMissionState(missionA.id, state);
  }
  daemon.store.recordMissionIntegration({
    id: "integration-switch",
    missionId: missionA.id,
    branch: "kuro/mission-switch-a/integration",
    baseCommit,
    headCommit,
    state: "merged",
    mergedChangeSetIds: [],
    changedFiles: ["src.ts"],
    conflicts: [],
    crossMissionOverlaps: [],
    worktreePath: integrationPath,
  });
  daemon.store.updateMissionState(missionA.id, "awaiting_acceptance");

  const missionB = daemon.store.createMission({
    id: "mission-switch-b",
    projectId: project.body.id,
    objective: "Mission B has no diff",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  daemon.store.updateMissionState(missionB.id, "planning");
  daemon.store.updateMissionState(missionB.id, "executing");

  const view = await mount(createElement(WorkbenchScreen, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, `[data-mission-id="${missionA.id}"]`));
  await waitForDom(
    () =>
      query(view.container, '[data-testid="diff-view"]')?.textContent?.includes(
        "answer = 44",
      ) ?? false,
    "Mission A's integrated diff",
  );

  // A significant event for A schedules a debounced detail refresh; switch to B
  // immediately afterwards so that stale refresh must not repaint A.
  daemon.store.appendEvent({
    missionId: missionA.id,
    type: "mission.state_changed",
    payload: { from: "verifying", to: "awaiting_acceptance" },
  });
  await click(query(view.container, '[aria-label="返回 Project 概览"]'));
  await click(query(view.container, `[data-mission-id="${missionB.id}"]`));

  // The previous Mission's state is cleared synchronously: no stale diff, no
  // stale acceptance panel, and no stale mutation target.
  assert.doesNotMatch(
    text(view.container),
    /answer = 44/,
    "the previous Mission's diff must never survive the switch",
  );
  assert.equal(
    query(view.container, '[data-testid="acceptance-panel"]'),
    null,
    "the previous Mission's acceptance panel must never survive the switch",
  );

  await waitForDom(
    () => query(view.container, '[data-testid="mission-stream"]') !== null,
    "Mission B's stream",
  );
  await flush(400);
  assert.doesNotMatch(
    text(view.container),
    /answer = 44/,
    "a stale refresh for Mission A must not overwrite Mission B",
  );
  assert.equal(
    query(view.container, '[data-testid="acceptance-panel"]'),
    null,
    "Mission B has nothing to accept",
  );
  assert.match(text(view.container), /Mission B has no diff/);
});

test("Issue #8 / Round 2 Fix 7: a sibling Mission created externally surfaces its overlap automatically", async (t) => {
  const { daemon, api, businessRepo } = await setup(t);
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Poll Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  const missionA = daemon.store.createMission({
    id: "mission-poll-a",
    projectId: project.body.id,
    objective: "Polling mission A",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  daemon.store.createTask({
    id: "task-poll-a",
    missionId: missionA.id,
    objective: "A writes src.ts",
    writeScope: ["src.ts"],
  });

  const view = await mount(createElement(WorkbenchScreen, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  assert.equal(query(view.container, '[data-testid="overlap-warning"]'), null);

  // A second Mission is created from OUTSIDE this Workbench (another tab/CLI),
  // claiming the same file. The project poll must add the Mission and the
  // overlap advisory on its own.
  const missionB = daemon.store.createMission({
    id: "mission-poll-b",
    projectId: project.body.id,
    objective: "Polling mission B",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  daemon.store.createTask({
    id: "task-poll-b",
    missionId: missionB.id,
    objective: "B writes src.ts",
    writeScope: ["src.ts"],
  });
  await waitForDom(
    () => query(view.container, '[data-testid="overlap-warning"]') !== null,
    "the polled overlap warning",
    // The project poll is 4s; allow one cycle plus scheduling slack.
    8_000,
  );
  await waitForDom(
    () => query(view.container, '[data-mission-id="mission-poll-b"]') !== null,
    "the externally created sibling Mission",
  );
});

test("Issue #8 / Fix 1: a control call without a token opens an in-memory unlock and retries", async (t) => {
  const { daemon, api, businessRepo, worktreesRoot, launches } = await setup(t);
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Token Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);

  const integrationPath = path.join(worktreesRoot, "token-integration");
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    "kuro/mission-token/integration",
    integrationPath,
    "HEAD",
  ]);
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 45;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: token acceptance");
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);

  const mission = daemon.store.createMission({
    id: "mission-token",
    projectId: project.body.id,
    objective: "Needs a human token",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  for (const state of ["planning", "executing", "verifying"] as const) {
    daemon.store.updateMissionState(mission.id, state);
  }
  daemon.store.recordMissionIntegration({
    id: "integration-token",
    missionId: mission.id,
    branch: "kuro/mission-token/integration",
    baseCommit,
    headCommit,
    state: "merged",
    mergedChangeSetIds: [],
    changedFiles: ["src.ts"],
    conflicts: [],
    crossMissionOverlaps: [],
    worktreePath: integrationPath,
  });
  daemon.store.updateMissionState(mission.id, "awaiting_acceptance");

  // A client with no control token is refused by the Daemon…
  const tokenless = createKuroApiClient({ baseUrl: api.baseUrl });
  const unauthorized = await read(() =>
    tokenless.decidePermission(mission.id, "request-ghost", {
      decision: "allow",
    }),
  ).then(
    () => null,
    (error: unknown) => error,
  );
  assert.ok(unauthorized instanceof KuroApiError);
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.code, "unauthorized");

  // …and the Workbench lets the human unlock it in memory, then retries.
  const view = await mount(createElement(WorkbenchScreen, { api: tokenless }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, `[data-mission-id="${mission.id}"]`));
  await waitForDom(
    () => query(view.container, '[data-testid="acceptance-panel"]') !== null,
    "the Acceptance Boundary",
  );
  // Opening the Integration worktree externally is a control-gated action.
  await click(query(view.container, '[data-testid="acceptance-open-editor"]'));
  await waitForDom(
    () => query(view.container, '[data-testid="control-token-prompt"]') !== null,
    "the in-memory Control Token prompt",
  );
  assert.equal(tokenless.hasControlToken, false);
  assert.equal(launches.length, 0);
  await typeInto(
    query(view.container, 'input[aria-label="Control Token"]') as HTMLInputElement,
    daemon.controlToken,
  );
  await click(query(view.container, '[data-testid="unlock-control"]'));
  await waitForDom(() => launches.length === 1, "the retried external open");
  assert.equal(launches[0]?.target, "editor");
  assert.equal(tokenless.hasControlToken, true);
  assert.equal(
    query(view.container, '[data-testid="control-token-prompt"]'),
    null,
    "the prompt closes after the token is used",
  );
});

test("Issue #8 / Fix 6: a follow-up turn on a finished Mission streams live deltas", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  class FollowUpStreamAdapter implements HarnessAdapter {
    readonly descriptor = descriptorFor(specFor("claude"), {
      installed: true,
      version: "0.0.0-followup",
      binaryPath: null,
    });
    private runs = 0;

    async *run(
      _request: HarnessRunRequest,
      signal?: AbortSignal,
    ): AsyncIterable<HarnessStreamEvent> {
      this.runs += 1;
      if (this.runs === 1) {
        yield { type: "completed", summary: "initial turn" };
        return;
      }
      yield { type: "output", text: "FOLLOW-UP DELTA from the Leader Session.\n" };
      await waitForGate(gate, signal);
      yield { type: "completed", summary: "follow-up settled" };
    }
  }

  const { api, businessRepo } = await setup(t, {
    claudeAdapter: new FollowUpStreamAdapter(),
  });
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Follow-up Project",
    path: businessRepo,
    agentId: "solo-engineer",
  });
  assert.equal(project.status, 201);
  const mission = await read(() =>
    api.startMission({
      projectId: project.body.id,
      objective: "Complete once, then continue",
    }),
  );
  await waitForValue(
    async () => {
      const current = await api.getMission(mission.id);
      return current.mission.state === "completed" ? current : null;
    },
    "the finished Mission",
  );

  const view = await mount(createElement(WorkbenchScreen, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, `[data-mission-id="${mission.id}"]`));
  await waitForDom(
    () => query(view.container, '[data-testid="mission-stream"]') !== null,
    "the Mission stream",
  );

  await typeInto(
    query(view.container, 'textarea[aria-label="Mission follow-up"]') as HTMLTextAreaElement,
    "Continue with the polish pass",
  );
  await click(query(view.container, '[data-testid="mission-send"]'));

  // The delta must paint WHILE the turn is still gated: the stream was
  // re-attached before the POST and the Daemon keeps it open for the turn.
  await waitForDom(
    () =>
      query(view.container, '[data-stream="leader"]')?.textContent?.includes(
        "FOLLOW-UP DELTA",
      ) ?? false,
    "the live follow-up delta",
  );
  const turnsDuring = await api.listMissionTurns(mission.id);
  assert.ok(
    turnsDuring.length >= 2,
    "the follow-up turn is being written while the stream is live",
  );

  release();
  await waitForValue(
    async () => {
      const current = await api.getMission(mission.id);
      return current.humanInterventions.length >= 0 &&
        current.mission.state === "completed"
        ? current
        : null;
    },
    "the follow-up turn to settle",
  );
});

test("Issue #8 / Fix 6: a dropped Mission stream reconnects from the last sequence", async (t) => {
  const project = {
    id: "project-reconnect",
    name: "Reconnect",
    path: "/tmp/reconnect",
    squad: "starter-squad",
    leader: "solo-engineer",
    mode: "squad" as const,
    registeredAt: "2026-01-01T00:00:00.000Z",
    body: "",
  };
  const missionRecord = {
    id: "mission-reconnect",
    projectId: project.id,
    objective: "Reconnect and stream",
    state: "executing" as const,
    mode: "squad" as const,
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    failureReason: null,
  };
  const detail: MissionDetail = {
    mission: missionRecord,
    tasks: [],
    workerRuns: [],
    changeSets: [],
    friction: [],
    events: [],
    plans: [],
    reviews: [],
    integration: null,
    acceptance: null,
    humanInterventions: [],
    permissionRequests: [],
  };
  let opens = 0;
  let lastAfter = -1;
  const fake = {
    baseUrl: "http://fake",
    hasControlToken: true,
    setControlToken() {},
    async getHealth() {
      return {
        status: "ok" as const,
        homeRepoPath: "/tmp/home",
        homeHeadCommit: null,
        stateDbPath: "/tmp/state.db",
      };
    },
    async listAgents() {
      return [];
    },
    async listSquads() {
      return [];
    },
    async listHarnesses() {
      return [];
    },
    async listProjects() {
      return [project];
    },
    async listMissions() {
      return [missionRecord];
    },
    async getMission() {
      return detail;
    },
    async getMissionAcceptance() {
      return {
        missionId: missionRecord.id,
        missionState: missionRecord.state,
        integrationBranch: null,
        integrationWorktreePath: null,
        integrationState: null,
        conflicts: [],
        crossMissionOverlaps: [],
        changedFiles: [],
        primaryBranch: "main",
        primaryDirty: false,
        primaryModifiedFiles: [],
        availableActions: [],
        blockedReasons: [],
        acceptance: null,
        pullRequest: null,
      };
    },
    async getMissionIntegrationDiff() {
      throw new Error("not used");
    },
    async getProjectFileOverlaps() {
      return { projectId: project.id, overlaps: [] };
    },
    streamMissionEvents(
      _missionId: string,
      handlers: {
        after?: number;
        onEvent: (event: MissionEvent) => void;
        onClose?: (reason: "terminal" | "ended" | "closed") => void;
      },
    ) {
      opens += 1;
      lastAfter = handlers.after ?? 0;
      if (opens === 1) {
        handlers.onEvent({
          id: 41,
          missionId: missionRecord.id,
          sequence: 41,
          type: "harness.tool",
          payload: {
            leaderSession: true,
            turnId: "turn-1",
            tool: "read",
            label: "CONTEXT.md",
            status: "done",
          },
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        handlers.onClose?.("ended");
      } else {
        handlers.onEvent({
          id: 99,
          missionId: missionRecord.id,
          sequence: 99,
          type: "harness.output",
          payload: {
            leaderSession: true,
            turnId: "turn-1",
            text: "RECONNECTED DELTA after backoff.\n",
          },
          createdAt: "2026-01-01T00:00:00.000Z",
        });
      }
      return () => {};
    },
  } as unknown as KuroApiClient;

  const view = await mount(createElement(WorkbenchScreen, { api: fake }));
  t.after(() => view.unmount());
  await waitForDom(
    () =>
      query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, `[data-mission-id="${missionRecord.id}"]`));
  await waitForDom(
    () =>
      query(view.container, '[data-stream="leader"]')?.textContent?.includes(
        "RECONNECTED DELTA",
      ) ?? false,
    "the reconnected stream delta",
    8_000,
  );
  assert.ok(opens >= 2, "the stream was reopened after the drop");
  assert.equal(
    lastAfter,
    41,
    "the reconnect resumed after the last sequence it saw",
  );
});

test("Issue #8 / Fix 10: the New Project dialog traps focus, closes on Escape, and restores focus", async (t) => {
  const { api } = await setup(t);
  const view = await mount(createElement(WorkbenchScreen, { api }));
  t.after(() => view.unmount());

  await waitForDom(
    () => text(view.container).includes("还没有登记 Project"),
    "the empty Workbench",
  );
  const trigger = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "登记第一个 Project",
  ) as HTMLElement;
  await click(trigger);
  await waitForDom(
    () => query(view.container, '[data-testid="new-project-dialog"]') !== null,
    "the dialog",
  );

  const dialog = query(view.container, '[data-testid="new-project-dialog"]');
  assert.ok(dialog);
  assert.equal(dialog.getAttribute("role"), "dialog");
  assert.equal(dialog.getAttribute("aria-modal"), "true");
  const labelledBy = dialog.getAttribute("aria-labelledby");
  assert.ok(labelledBy);
  assert.ok(view.container.querySelector(`#${labelledBy}`));
  // Initial focus lands on the first field.
  assert.ok(
    document.activeElement ===
      query(view.container, 'input[aria-label="Project 名称"]'),
    "initial focus moves to the Project name field",
  );

  // Tab from the last focusable wraps to the first; Shift+Tab wraps back.
  const focusables = () =>
    [...dialog.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )];
  const last = focusables()[focusables().length - 1]!;
  await act(async () => {
    last.focus();
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }),
    );
  });
  assert.ok(
    document.activeElement === focusables()[0],
    "Tab from the last focusable wraps to the first",
  );

  await act(async () => {
    focusables()[0]!.focus();
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
      }),
    );
  });
  assert.ok(
    document.activeElement === focusables()[focusables().length - 1],
    "Shift+Tab from the first focusable wraps to the last",
  );

  await act(async () => {
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  await waitForDom(
    () => query(view.container, '[data-testid="new-project-dialog"]') === null,
    "the dialog to close on Escape",
  );
  assert.ok(
    document.activeElement === trigger,
    "focus returns to the element that opened the dialog",
  );
});

/** Seeds a Mission already at its Acceptance Boundary with a real integration. */
async function seedIntegratedMission(
  daemon: KuroDaemon,
  businessRepo: string,
  worktreesRoot: string,
  projectId: string,
  id: string,
  objective: string,
): Promise<void> {
  const integrationPath = path.join(worktreesRoot, `${id}-integration`);
  const baseCommit = await runGit(businessRepo, ["rev-parse", "HEAD"]);
  await runGit(businessRepo, [
    "worktree",
    "add",
    "-b",
    `kuro/${id}/integration`,
    integrationPath,
    "HEAD",
  ]);
  await writeFile(
    path.join(integrationPath, "src.ts"),
    `export const answer = 48; // ${objective}\n`,
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, `feat: ${objective}`);
  const headCommit = await runGit(integrationPath, ["rev-parse", "HEAD"]);
  daemon.store.createMission({
    id,
    projectId,
    objective,
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  for (const state of ["planning", "executing", "verifying"] as const) {
    daemon.store.updateMissionState(id, state);
  }
  daemon.store.recordMissionIntegration({
    id: `integration-${id}`,
    missionId: id,
    branch: `kuro/${id}/integration`,
    baseCommit,
    headCommit,
    state: "merged",
    mergedChangeSetIds: [],
    changedFiles: ["src.ts"],
    conflicts: [],
    crossMissionOverlaps: [],
    worktreePath: integrationPath,
  });
  daemon.store.updateMissionState(id, "awaiting_acceptance");
}

test("Issue #8 / Round 2 Fix 4: a late 401 from Mission A never opens an unlock or retries on Mission B", async (t) => {
  const { daemon, api, businessRepo, worktreesRoot } = await setup(t);
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Late Auth Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  await seedIntegratedMission(
    daemon,
    businessRepo,
    worktreesRoot,
    project.body.id,
    "mission-late-a",
    "Late auth A",
  );
  await seedIntegratedMission(
    daemon,
    businessRepo,
    worktreesRoot,
    project.body.id,
    "mission-late-b",
    "Late auth B",
  );

  let releaseAuth!: () => void;
  const authGate = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });
  let openCalls = 0;
  const slowApi = {
    ...api,
    async openMissionExternally() {
      openCalls += 1;
      await authGate;
      throw new KuroApiError(401, "unauthorized", "unauthorized");
    },
  } as KuroApiClient;

  const view = await mount(createElement(WorkbenchScreen, { api: slowApi }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, '[data-mission-id="mission-late-a"]'));
  await waitForDom(
    () => query(view.container, '[data-testid="acceptance-open-editor"]') !== null,
    "Mission A's acceptance panel",
  );
  await click(query(view.container, '[data-testid="acceptance-open-editor"]'));
  assert.equal(openCalls, 1);

  // Switch to Mission B while Mission A's 401 is still in flight.
  await click(query(view.container, '[aria-label="返回 Project 概览"]'));
  await click(query(view.container, '[data-mission-id="mission-late-b"]'));
  await waitForDom(
    () =>
      (query(view.container, '[data-testid="mission-stream"]')?.textContent ?? "").includes(
        "Late auth B",
      ) ||
      (query(view.container, '[data-testid="acceptance-panel"]') !== null &&
        text(view.container).includes("Late auth B")),
    "Mission B's panel",
  );

  // The late 401 must be ignored: no unlock prompt, no Mission A retry.
  releaseAuth();
  await flush(500);
  assert.equal(
    query(view.container, '[data-testid="control-token-prompt"]'),
    null,
    "a stale 401 from Mission A must not open the unlock modal",
  );
  assert.equal(openCalls, 1, "Mission A's action must never be retried");
  assert.match(text(view.container), /Late auth B/);
});

test("Issue #8 / Round 2 Fix 5: real SSE clean EOF after a Solo follow-up ends without reconnect errors", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  class GatedSoloAdapter implements HarnessAdapter {
    readonly descriptor = descriptorFor(specFor("claude"), {
      installed: true,
      version: "0.0.0-solo-eof",
      binaryPath: null,
    });
    private runs = 0;

    async *run(
      _request: HarnessRunRequest,
      signal?: AbortSignal,
    ): AsyncIterable<HarnessStreamEvent> {
      this.runs += 1;
      if (this.runs === 1) {
        yield { type: "completed", summary: "initial" };
        return;
      }
      yield { type: "output", text: "SOLO FOLLOW-UP DELTA\n" };
      await waitForGate(gate, signal);
      yield { type: "completed", summary: "follow-up" };
    }
  }
  const { api, businessRepo } = await setup(t, {
    claudeAdapter: new GatedSoloAdapter(),
  });
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "EOF Project",
    path: businessRepo,
    agentId: "solo-engineer",
  });
  assert.equal(project.status, 201);
  const mission = await read(() =>
    api.startMission({ projectId: project.body.id, objective: "Settle cleanly" }),
  );
  await waitForValue(
    async () => {
      const current = await api.getMission(mission.id);
      return current.mission.state === "completed" ? current : null;
    },
    "the finished Solo Mission",
  );

  // A settled Mission's stream closes explicitly as terminal, with no error.
  const closes: string[] = [];
  const errors: unknown[] = [];
  let firstLastSequence = 0;
  api.streamMissionEvents(mission.id, {
    onEvent: (event) => {
      if (event.sequence > firstLastSequence) firstLastSequence = event.sequence;
    },
    onError: (error) => errors.push(error),
    onClose: (reason) => closes.push(reason),
  });
  await waitForValue(
    async () => (closes.length > 0 ? true : null),
    "the initial stream to close",
  );
  assert.deepEqual(closes, ["terminal"]);
  assert.equal(errors.length, 0);

  // A Solo follow-up on the finished Mission streams its delta and then closes
  // cleanly as terminal (not as an unexpected drop that keeps retrying).
  const follow = api.followUpMission(mission.id, { message: "Continue once" });
  await flush(50);
  const followCloses: string[] = [];
  const followErrors: unknown[] = [];
  let sawDelta = false;
  let sawTerminalEvent = false;
  api.streamMissionEvents(mission.id, {
    // Resume AFTER the first turn's terminal event so this stream cannot pass by
    // replaying that historical terminal event.
    after: firstLastSequence,
    onEvent: (event) => {
      if (
        event.type === "harness.output" &&
        JSON.stringify(event.payload).includes("SOLO FOLLOW-UP DELTA")
      ) {
        sawDelta = true;
      }
      if (event.type === "mission.completed") sawTerminalEvent = true;
    },
    onError: (error) => followErrors.push(error),
    onClose: (reason) => followCloses.push(reason),
  });
  release();
  await follow;
  await waitForValue(
    async () => (followCloses.length > 0 ? true : null),
    "the follow-up stream to close",
  );
  assert.equal(sawDelta, true);
  assert.equal(
    sawTerminalEvent,
    false,
    "the follow-up stream starts after the first turn's terminal event",
  );
  assert.deepEqual(followCloses, ["terminal"]);
  assert.equal(followErrors.length, 0);
  assert.ok(firstLastSequence > 0);
});

test("Issue #8 / Round 2 Fix 5: a real transport drop reconnects from the last sequence over HTTP", async (t) => {
  const { daemon, api, businessRepo } = await setup(t);
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Drop Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  const mission = daemon.store.createMission({
    id: "mission-drop",
    projectId: project.body.id,
    objective: "Survive a transport drop",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  daemon.store.updateMissionState(mission.id, "planning");
  daemon.store.updateMissionState(mission.id, "executing");

  // A real loopback proxy that kills the FIRST SSE connection after one chunk.
  const upstream = new URL(api.baseUrl);
  let dropped = false;
  const sseRequests: { url: string; afterDrop: boolean }[] = [];
  const proxy = createServer((incoming, response) => {
    const isEvents = (incoming.url ?? "").includes("/events");
    if (isEvents) {
      sseRequests.push({
        url: incoming.url ?? "",
        afterDrop: dropped,
      });
    }
    const upstreamRequest = httpRequest(
      {
        host: upstream.hostname,
        port: upstream.port,
        path: incoming.url,
        method: incoming.method,
        headers: incoming.headers,
      },
      (upstreamResponse) => {
        response.writeHead(
          upstreamResponse.statusCode ?? 502,
          upstreamResponse.headers,
        );
        if (isEvents && !dropped) {
          upstreamResponse.once("data", (chunk: Buffer) => {
            // Flush the first frame, give the client a moment to parse it, then
            // tear the transport down and only THEN report the drop.
            response.write(chunk, () => {
              setTimeout(() => {
                response.destroy();
                upstreamResponse.destroy();
                dropped = true;
              }, 300);
            });
          });
          return;
        }
        upstreamResponse.pipe(response);
      },
    );
    upstreamRequest.on("error", () => response.destroy());
    incoming.pipe(upstreamRequest);
  });
  t.after(() => {
    proxy.close();
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = (proxy.address() as AddressInfo).port;
  const proxied = createKuroApiClient({
    baseUrl: `http://127.0.0.1:${proxyPort}`,
    controlToken: daemon.controlToken,
  });

  const view = await mount(createElement(WorkbenchScreen, { api: proxied }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, '[data-mission-id="mission-drop"]'));
  await waitForDom(
    () => sseRequests.length > 0,
    "the SSE connection to open",
  );
  // Let the Daemon's subscription attach before publishing the live frame.
  await flush(150);
  // The first frame is a LIVE event published after mount, so its appearance in
  // the DOM proves the client actually received it over SSE before the drop.
  const before = daemon.store.appendEvent({
    missionId: mission.id,
    type: "harness.output",
    payload: {
      leaderSession: true,
      turnId: "turn-drop",
      text: "BEFORE THE DROP\n",
    },
  });
  daemon.bus.publish(before);
  await waitForDom(
    () =>
      (query(view.container, '[data-testid="mission-stream"]')?.textContent ?? "")
        .includes("BEFORE THE DROP"),
    "the live event before the drop",
  );
  await waitForDom(() => dropped, "the proxy to drop the first connection");

  // After the reconnect, a live event published on the bus must be rendered.
  const after = daemon.store.appendEvent({
    missionId: mission.id,
    type: "harness.output",
    payload: {
      leaderSession: true,
      turnId: "turn-drop",
      text: "AFTER THE RECONNECT\n",
    },
  });
  daemon.bus.publish(after);
  await waitForDom(
    () =>
      (query(view.container, '[data-testid="mission-stream"]')?.textContent ?? "")
        .includes("AFTER THE RECONNECT"),
    "the event delivered after reconnecting",
    10_000,
  );
  assert.doesNotMatch(
    view.container.textContent ?? "",
    /Mission 事件流已断开|Mission 事件流中断/,
    "a recovered drop leaves no error banner",
  );
  const resumed = sseRequests.filter((request) => request.afterDrop);
  assert.ok(resumed.length > 0, "the client reconnected after the drop");
  const resumedAfter = resumed.map((request) => {
    const after = new URL(`http://localhost${request.url}`).searchParams.get(
      "after",
    );
    return after;
  });
  assert.ok(
    resumedAfter.includes(String(before.sequence)),
    `the reconnect resumed after the last received sequence (${before.sequence}), got ${resumedAfter.join(",")}`,
  );
});

test("Issue #8 / Round 2 Fix 8: a transient Worker diff error clears on the next successful poll", async (t) => {
  let calls = 0;
  const api = {
    async getWorkerRunDiff() {
      calls += 1;
      if (calls === 1) throw new Error("transient diff failure");
      return {
        missionId: "mission-drawer",
        workerRunId: "run-drawer",
        source: "worktree" as const,
        baseCommit: null,
        headCommit: null,
        changedFiles: ["src.ts"],
        untrackedFiles: [],
        patch: [
          "diff --git a/src.ts b/src.ts",
          "--- a/src.ts",
          "+++ b/src.ts",
          "@@ -1 +1 @@",
          "-export const answer = 1;",
          "+export const answer = 2;",
          "",
        ].join("\n"),
      };
    },
  } as unknown as KuroApiClient;
  const detail: MissionDetail = {
    mission: {
      id: "mission-drawer",
      projectId: "project-drawer",
      objective: "Drawer recovery",
      state: "executing",
      mode: "squad",
      squadId: "starter-squad",
      leaderAgentId: "solo-engineer",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      completedAt: null,
      failureReason: null,
    },
    tasks: [
      {
        id: "task-drawer",
        missionId: "mission-drawer",
        objective: "Write src.ts",
        acceptanceCriteria: [],
        writeScope: ["src.ts"],
        dependsOn: [],
        state: "running",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    workerRuns: [
      {
        id: "run-drawer",
        missionId: "mission-drawer",
        taskId: "task-drawer",
        attempt: 1,
        agentId: "coder",
        harnessId: "codex",
        state: "running",
        contextSnapshotId: null,
        worktreePath: "/tmp/worktree",
        branch: "kuro/run-drawer",
        permissionMode: "workspace-write",
        summary: null,
        nativeSessionId: null,
        baseCommit: null,
        preservedWorktree: false,
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: null,
        failureReason: null,
      },
    ],
    changeSets: [],
    friction: [],
    events: [],
    plans: [],
    reviews: [],
    integration: null,
    acceptance: null,
    humanInterventions: [],
    permissionRequests: [],
  };

  const view = await mount(
    createElement(WorkerDrawer, {
      api,
      detail,
      liveEvents: [],
      workerRunId: "run-drawer",
      harnesses: [],
      pending: false,
      onClose: () => {},
      onPause: async () => {},
      onCancel: async () => {},
      onInterject: async () => {},
    }),
  );
  t.after(() => view.unmount());
  await waitForDom(
    () => text(view.container).includes("transient diff failure"),
    "the transient diff error",
  );
  await waitForDom(
    () => query(view.container, '[data-testid="diff-view"]') !== null,
    "the recovered diff",
  );
  assert.doesNotMatch(
    text(view.container),
    /transient diff failure/,
    "a successful poll clears the stale error",
  );
  assert.match(text(view.container), /answer = 2/);
});

test("Issue #8 / Round 2 Fix 10: only the topmost modal handles Escape and Tab", async (t) => {
  const { createElement: h } = await import("react");
  const { ControlTokenPrompt } = await import(
    "../src/workbench/ControlTokenPrompt.tsx"
  );
  const closes = { first: 0, second: 0 };
  const view = await mount(
    h("div", null,
      h(ControlTokenPrompt, {
        pending: false,
        onSubmit: async () => {},
        onClose: () => {
          closes.first += 1;
        },
      }),
      h(ControlTokenPrompt, {
        pending: false,
        onSubmit: async () => {},
        onClose: () => {
          closes.second += 1;
        },
      }),
    ),
  );
  t.after(() => view.unmount());

  const dialogs = [
    ...view.container.querySelectorAll<HTMLElement>(
      '[data-testid="control-token-prompt"]',
    ),
  ];
  assert.equal(dialogs.length, 2);
  const top = dialogs[1]!;
  const topInput = top.querySelector<HTMLInputElement>(
    'input[aria-label="Control Token"]',
  )!;
  await act(async () => {
    topInput.focus();
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
      }),
    );
  });
  assert.ok(
    top.contains(document.activeElement),
    "Tab is trapped inside the topmost modal",
  );

  await act(async () => {
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  assert.equal(closes.first, 0, "the lower modal never handles Escape");
  assert.equal(closes.second, 1, "only the topmost modal closes");
});

test("Issue #8 / Round 2 Fix 3: the UI refuses a merge whose Integration branch moved past the reviewed HEAD", async (t) => {
  const { daemon, api, businessRepo, worktreesRoot } = await setup(t);
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Pinned UI Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  const missionId = "mission-pinned-ui";
  await seedIntegratedMission(
    daemon,
    businessRepo,
    worktreesRoot,
    project.body.id,
    missionId,
    "Pinned UI acceptance",
  );

  // An external commit lands on the integration branch AFTER integration. The
  // human has not reviewed it, so the pinned merge must be refused.
  const integrationPath = path.join(worktreesRoot, `${missionId}-integration`);
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 50;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: unreviewed follow-up commit");

  const view = await mount(createElement(WorkbenchScreen, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, `[data-mission-id="${missionId}"]`));
  await waitForDom(
    () => query(view.container, '[data-testid="acceptance-merge"]') !== null,
    "the Acceptance Boundary",
  );
  await click(query(view.container, '[data-testid="acceptance-merge"]'));
  await waitForDom(
    () => /refuse to (merge|accept) commits/.test(text(view.container)),
    "the pinned-merge refusal",
  );
  const detail = await read(() => api.getMission(missionId));
  assert.equal(
    detail.mission.state,
    "awaiting_acceptance",
    "a refused merge never accepts the Mission",
  );
});

test("Issue #8 / Round 4 Fix 3: acceptance actions stay disabled when the real diff endpoint fails", async (t) => {
  const { daemon, api, businessRepo, worktreesRoot } = await setup(t);
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Diff Guard Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  const missionId = "mission-diff-guard";
  await seedIntegratedMission(
    daemon,
    businessRepo,
    worktreesRoot,
    project.body.id,
    missionId,
    "Diff guard acceptance",
  );
  // Remove the real Integration worktree: the Daemon's diff endpoint then
  // genuinely returns 409, no client-side monkey patch involved.
  await runGit(businessRepo, [
    "worktree",
    "remove",
    "--force",
    path.join(worktreesRoot, `${missionId}-integration`),
  ]);

  const view = await mount(createElement(WorkbenchScreen, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, `[data-mission-id="${missionId}"]`));
  await waitForDom(
    () => query(view.container, '[data-testid="acceptance-panel"]') !== null,
    "the Acceptance Boundary",
  );
  await waitForDom(
    () => text(view.container).includes("整合 Diff 加载失败"),
    "the acceptance block reason",
  );
  for (const testId of [
    "acceptance-merge",
    "acceptance-keep-branch",
    "acceptance-pr",
  ]) {
    assert.equal(
      (query(view.container, `[data-testid="${testId}"]`) as HTMLButtonElement)
        .disabled,
      true,
      `${testId} is disabled without a reviewed diff`,
    );
  }
  assert.equal(
    (await read(() => api.getMission(missionId))).mission.state,
    "awaiting_acceptance",
  );
});

test("Issue #8 / Round 4 Fix 3: an unparseable integrated diff disables every acceptance action", async (t) => {
  const { daemon, api, businessRepo, worktreesRoot } = await setup(t);
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Unparseable Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  const missionId = "mission-unparseable";
  await seedIntegratedMission(
    daemon,
    businessRepo,
    worktreesRoot,
    project.body.id,
    missionId,
    "Unparseable acceptance",
  );
  const seeded = await read(() => api.getMission(missionId));
  const integration = seeded.integration;
  assert.ok(integration !== null);
  const unparseableApi = {
    ...api,
    async getMissionIntegrationDiff() {
      return {
        missionId,
        integrationBranch: integration.branch,
        baseCommit: integration.baseCommit,
        headCommit: integration.headCommit,
        changedFiles: integration.changedFiles,
        patch: "this is definitely not a diff\n",
      };
    },
  } as KuroApiClient;

  const view = await mount(
    createElement(WorkbenchScreen, { api: unparseableApi }),
  );
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, `[data-mission-id="${missionId}"]`));
  await waitForDom(
    () => query(view.container, '[data-testid="diff-parse-error"]') !== null,
    "the diff parse error",
  );
  assert.match(text(view.container), /Diff 解析失败/);
  assert.match(text(view.container), /解析失败，无法完整审阅，验收已禁用/);
  for (const testId of [
    "acceptance-merge",
    "acceptance-keep-branch",
    "acceptance-pr",
  ]) {
    assert.equal(
      (query(view.container, `[data-testid="${testId}"]`) as HTMLButtonElement)
        .disabled,
      true,
      `${testId} is disabled for an unparseable diff`,
    );
  }
});

test("Issue #8 / Round 2 Fix 4: a late 401 from Mission A never opens an unlock or retries on Mission B", async (t) => {
  const { daemon, api, businessRepo, worktreesRoot } = await setup(t);
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Late Auth Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  await seedIntegratedMission(
    daemon,
    businessRepo,
    worktreesRoot,
    project.body.id,
    "mission-late-a",
    "Late auth A",
  );
  await seedIntegratedMission(
    daemon,
    businessRepo,
    worktreesRoot,
    project.body.id,
    "mission-late-b",
    "Late auth B",
  );

  let releaseAuth!: () => void;
  const authGate = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });
  let openCalls = 0;
  const slowApi = {
    ...api,
    async openMissionExternally() {
      openCalls += 1;
      await authGate;
      throw new KuroApiError(401, "unauthorized", "unauthorized");
    },
  } as KuroApiClient;

  const view = await mount(createElement(WorkbenchScreen, { api: slowApi }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, '[data-mission-id="mission-late-a"]'));
  await waitForDom(
    () => query(view.container, '[data-testid="acceptance-open-editor"]') !== null,
    "Mission A's acceptance panel",
  );
  await click(query(view.container, '[data-testid="acceptance-open-editor"]'));
  assert.equal(openCalls, 1);

  // Switch to Mission B while Mission A's 401 is still in flight.
  await click(query(view.container, '[aria-label="返回 Project 概览"]'));
  await click(query(view.container, '[data-mission-id="mission-late-b"]'));
  await waitForDom(
    () =>
      (query(view.container, '[data-testid="mission-stream"]')?.textContent ?? "").includes(
        "Late auth B",
      ) ||
      (query(view.container, '[data-testid="acceptance-panel"]') !== null &&
        text(view.container).includes("Late auth B")),
    "Mission B's panel",
  );

  // The late 401 must be ignored: no unlock prompt, no Mission A retry.
  releaseAuth();
  await flush(500);
  assert.equal(
    query(view.container, '[data-testid="control-token-prompt"]'),
    null,
    "a stale 401 from Mission A must not open the unlock modal",
  );
  assert.equal(openCalls, 1, "Mission A's action must never be retried");
  assert.match(text(view.container), /Late auth B/);
});

test("Issue #8 / Round 2 Fix 5: real SSE clean EOF after a Solo follow-up ends without reconnect errors", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  class GatedSoloAdapter implements HarnessAdapter {
    readonly descriptor = descriptorFor(specFor("claude"), {
      installed: true,
      version: "0.0.0-solo-eof",
      binaryPath: null,
    });
    private runs = 0;

    async *run(
      _request: HarnessRunRequest,
      signal?: AbortSignal,
    ): AsyncIterable<HarnessStreamEvent> {
      this.runs += 1;
      if (this.runs === 1) {
        yield { type: "completed", summary: "initial" };
        return;
      }
      yield { type: "output", text: "SOLO FOLLOW-UP DELTA\n" };
      await waitForGate(gate, signal);
      yield { type: "completed", summary: "follow-up" };
    }
  }
  const { api, businessRepo } = await setup(t, {
    claudeAdapter: new GatedSoloAdapter(),
  });
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "EOF Project",
    path: businessRepo,
    agentId: "solo-engineer",
  });
  assert.equal(project.status, 201);
  const mission = await read(() =>
    api.startMission({ projectId: project.body.id, objective: "Settle cleanly" }),
  );
  await waitForValue(
    async () => {
      const current = await api.getMission(mission.id);
      return current.mission.state === "completed" ? current : null;
    },
    "the finished Solo Mission",
  );

  // A settled Mission's stream closes explicitly as terminal, with no error.
  const closes: string[] = [];
  const errors: unknown[] = [];
  let firstLastSequence = 0;
  api.streamMissionEvents(mission.id, {
    onEvent: (event) => {
      if (event.sequence > firstLastSequence) firstLastSequence = event.sequence;
    },
    onError: (error) => errors.push(error),
    onClose: (reason) => closes.push(reason),
  });
  await waitForValue(
    async () => (closes.length > 0 ? true : null),
    "the initial stream to close",
  );
  assert.deepEqual(closes, ["terminal"]);
  assert.equal(errors.length, 0);

  // A Solo follow-up on the finished Mission streams its delta and then closes
  // cleanly as terminal (not as an unexpected drop that keeps retrying).
  const follow = api.followUpMission(mission.id, { message: "Continue once" });
  await flush(50);
  const followCloses: string[] = [];
  const followErrors: unknown[] = [];
  let sawDelta = false;
  let sawTerminalEvent = false;
  api.streamMissionEvents(mission.id, {
    // Resume AFTER the first turn's terminal event so this stream cannot pass by
    // replaying that historical terminal event.
    after: firstLastSequence,
    onEvent: (event) => {
      if (
        event.type === "harness.output" &&
        JSON.stringify(event.payload).includes("SOLO FOLLOW-UP DELTA")
      ) {
        sawDelta = true;
      }
      if (event.type === "mission.completed") sawTerminalEvent = true;
    },
    onError: (error) => followErrors.push(error),
    onClose: (reason) => followCloses.push(reason),
  });
  release();
  await follow;
  await waitForValue(
    async () => (followCloses.length > 0 ? true : null),
    "the follow-up stream to close",
  );
  assert.equal(sawDelta, true);
  assert.equal(
    sawTerminalEvent,
    false,
    "the follow-up stream starts after the first turn's terminal event",
  );
  assert.deepEqual(followCloses, ["terminal"]);
  assert.equal(followErrors.length, 0);
  assert.ok(firstLastSequence > 0);
});

test("Issue #8 / Round 2 Fix 5: a real transport drop reconnects from the last sequence over HTTP", async (t) => {
  const { daemon, api, businessRepo } = await setup(t);
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Drop Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  const mission = daemon.store.createMission({
    id: "mission-drop",
    projectId: project.body.id,
    objective: "Survive a transport drop",
    mode: "squad",
    squadId: "starter-squad",
    leaderAgentId: "solo-engineer",
  });
  daemon.store.updateMissionState(mission.id, "planning");
  daemon.store.updateMissionState(mission.id, "executing");

  // A real loopback proxy that kills the FIRST SSE connection after one chunk.
  const upstream = new URL(api.baseUrl);
  let dropped = false;
  const sseRequests: { url: string; afterDrop: boolean }[] = [];
  const proxy = createServer((incoming, response) => {
    const isEvents = (incoming.url ?? "").includes("/events");
    if (isEvents) {
      sseRequests.push({
        url: incoming.url ?? "",
        afterDrop: dropped,
      });
    }
    const upstreamRequest = httpRequest(
      {
        host: upstream.hostname,
        port: upstream.port,
        path: incoming.url,
        method: incoming.method,
        headers: incoming.headers,
      },
      (upstreamResponse) => {
        response.writeHead(
          upstreamResponse.statusCode ?? 502,
          upstreamResponse.headers,
        );
        if (isEvents && !dropped) {
          upstreamResponse.once("data", (chunk: Buffer) => {
            // Flush the first frame, give the client a moment to parse it, then
            // tear the transport down and only THEN report the drop.
            response.write(chunk, () => {
              setTimeout(() => {
                response.destroy();
                upstreamResponse.destroy();
                dropped = true;
              }, 300);
            });
          });
          return;
        }
        upstreamResponse.pipe(response);
      },
    );
    upstreamRequest.on("error", () => response.destroy());
    incoming.pipe(upstreamRequest);
  });
  t.after(() => {
    proxy.close();
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = (proxy.address() as AddressInfo).port;
  const proxied = createKuroApiClient({
    baseUrl: `http://127.0.0.1:${proxyPort}`,
    controlToken: daemon.controlToken,
  });

  const view = await mount(createElement(WorkbenchScreen, { api: proxied }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, '[data-mission-id="mission-drop"]'));
  await waitForDom(
    () => sseRequests.length > 0,
    "the SSE connection to open",
  );
  // Let the Daemon's subscription attach before publishing the live frame.
  await flush(150);
  // The first frame is a LIVE event published after mount, so its appearance in
  // the DOM proves the client actually received it over SSE before the drop.
  const before = daemon.store.appendEvent({
    missionId: mission.id,
    type: "harness.output",
    payload: {
      leaderSession: true,
      turnId: "turn-drop",
      text: "BEFORE THE DROP\n",
    },
  });
  daemon.bus.publish(before);
  await waitForDom(
    () =>
      (query(view.container, '[data-testid="mission-stream"]')?.textContent ?? "")
        .includes("BEFORE THE DROP"),
    "the live event before the drop",
  );
  await waitForDom(() => dropped, "the proxy to drop the first connection");

  // After the reconnect, a live event published on the bus must be rendered.
  const after = daemon.store.appendEvent({
    missionId: mission.id,
    type: "harness.output",
    payload: {
      leaderSession: true,
      turnId: "turn-drop",
      text: "AFTER THE RECONNECT\n",
    },
  });
  daemon.bus.publish(after);
  await waitForDom(
    () =>
      (query(view.container, '[data-testid="mission-stream"]')?.textContent ?? "")
        .includes("AFTER THE RECONNECT"),
    "the event delivered after reconnecting",
    10_000,
  );
  assert.doesNotMatch(
    view.container.textContent ?? "",
    /Mission 事件流已断开|Mission 事件流中断/,
    "a recovered drop leaves no error banner",
  );
  const resumed = sseRequests.filter((request) => request.afterDrop);
  assert.ok(resumed.length > 0, "the client reconnected after the drop");
  const resumedAfter = resumed.map((request) => {
    const after = new URL(`http://localhost${request.url}`).searchParams.get(
      "after",
    );
    return after;
  });
  assert.ok(
    resumedAfter.includes(String(before.sequence)),
    `the reconnect resumed after the last received sequence (${before.sequence}), got ${resumedAfter.join(",")}`,
  );
});

test("Issue #8 / Round 2 Fix 8: a transient Worker diff error clears on the next successful poll", async (t) => {
  let calls = 0;
  const api = {
    async getWorkerRunDiff() {
      calls += 1;
      if (calls === 1) throw new Error("transient diff failure");
      return {
        missionId: "mission-drawer",
        workerRunId: "run-drawer",
        source: "worktree" as const,
        baseCommit: null,
        headCommit: null,
        changedFiles: ["src.ts"],
        untrackedFiles: [],
        patch: [
          "diff --git a/src.ts b/src.ts",
          "--- a/src.ts",
          "+++ b/src.ts",
          "@@ -1 +1 @@",
          "-export const answer = 1;",
          "+export const answer = 2;",
          "",
        ].join("\n"),
      };
    },
  } as unknown as KuroApiClient;
  const detail: MissionDetail = {
    mission: {
      id: "mission-drawer",
      projectId: "project-drawer",
      objective: "Drawer recovery",
      state: "executing",
      mode: "squad",
      squadId: "starter-squad",
      leaderAgentId: "solo-engineer",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      completedAt: null,
      failureReason: null,
    },
    tasks: [
      {
        id: "task-drawer",
        missionId: "mission-drawer",
        objective: "Write src.ts",
        acceptanceCriteria: [],
        writeScope: ["src.ts"],
        dependsOn: [],
        state: "running",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    workerRuns: [
      {
        id: "run-drawer",
        missionId: "mission-drawer",
        taskId: "task-drawer",
        attempt: 1,
        agentId: "coder",
        harnessId: "codex",
        state: "running",
        contextSnapshotId: null,
        worktreePath: "/tmp/worktree",
        branch: "kuro/run-drawer",
        permissionMode: "workspace-write",
        summary: null,
        nativeSessionId: null,
        baseCommit: null,
        preservedWorktree: false,
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: null,
        failureReason: null,
      },
    ],
    changeSets: [],
    friction: [],
    events: [],
    plans: [],
    reviews: [],
    integration: null,
    acceptance: null,
    humanInterventions: [],
    permissionRequests: [],
  };

  const view = await mount(
    createElement(WorkerDrawer, {
      api,
      detail,
      liveEvents: [],
      workerRunId: "run-drawer",
      harnesses: [],
      pending: false,
      onClose: () => {},
      onPause: async () => {},
      onCancel: async () => {},
      onInterject: async () => {},
    }),
  );
  t.after(() => view.unmount());
  await waitForDom(
    () => text(view.container).includes("transient diff failure"),
    "the transient diff error",
  );
  await waitForDom(
    () => query(view.container, '[data-testid="diff-view"]') !== null,
    "the recovered diff",
  );
  assert.doesNotMatch(
    text(view.container),
    /transient diff failure/,
    "a successful poll clears the stale error",
  );
  assert.match(text(view.container), /answer = 2/);
});

test("Issue #8 / Round 2 Fix 10: only the topmost modal handles Escape and Tab", async (t) => {
  const { createElement: h } = await import("react");
  const { ControlTokenPrompt } = await import(
    "../src/workbench/ControlTokenPrompt.tsx"
  );
  const closes = { first: 0, second: 0 };
  const view = await mount(
    h("div", null,
      h(ControlTokenPrompt, {
        pending: false,
        onSubmit: async () => {},
        onClose: () => {
          closes.first += 1;
        },
      }),
      h(ControlTokenPrompt, {
        pending: false,
        onSubmit: async () => {},
        onClose: () => {
          closes.second += 1;
        },
      }),
    ),
  );
  t.after(() => view.unmount());

  const dialogs = [
    ...view.container.querySelectorAll<HTMLElement>(
      '[data-testid="control-token-prompt"]',
    ),
  ];
  assert.equal(dialogs.length, 2);
  const top = dialogs[1]!;
  const topInput = top.querySelector<HTMLInputElement>(
    'input[aria-label="Control Token"]',
  )!;
  await act(async () => {
    topInput.focus();
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
      }),
    );
  });
  assert.ok(
    top.contains(document.activeElement),
    "Tab is trapped inside the topmost modal",
  );

  await act(async () => {
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  assert.equal(closes.first, 0, "the lower modal never handles Escape");
  assert.equal(closes.second, 1, "only the topmost modal closes");
});

test("Issue #8 / Round 2 Fix 3: the UI refuses a merge whose Integration branch moved past the reviewed HEAD", async (t) => {
  const { daemon, api, businessRepo, worktreesRoot } = await setup(t);
  const project = await postJson<ProjectBinding>(`${api.baseUrl}/api/projects`, {
    name: "Pinned UI Project",
    path: businessRepo,
    squadId: "starter-squad",
  });
  assert.equal(project.status, 201);
  const missionId = "mission-pinned-ui";
  await seedIntegratedMission(
    daemon,
    businessRepo,
    worktreesRoot,
    project.body.id,
    missionId,
    "Pinned UI acceptance",
  );

  // An external commit lands on the integration branch AFTER integration. The
  // human has not reviewed it, so the pinned merge must be refused.
  const integrationPath = path.join(worktreesRoot, `${missionId}-integration`);
  await writeFile(
    path.join(integrationPath, "src.ts"),
    "export const answer = 50;\n",
    "utf8",
  );
  await runGit(integrationPath, ["add", "--all"]);
  await gitCommit(integrationPath, "feat: unreviewed follow-up commit");

  const view = await mount(createElement(WorkbenchScreen, { api }));
  t.after(() => view.unmount());
  await waitForDom(
    () => query(view.container, '[data-testid="project-overview"]') !== null,
    "the Project overview",
  );
  await click(query(view.container, `[data-mission-id="${missionId}"]`));
  await waitForDom(
    () => query(view.container, '[data-testid="acceptance-merge"]') !== null,
    "the Acceptance Boundary",
  );
  await click(query(view.container, '[data-testid="acceptance-merge"]'));
  await waitForDom(
    () => /refuse to (merge|accept) commits/.test(text(view.container)),
    "the pinned-merge refusal",
  );
  const detail = await read(() => api.getMission(missionId));
  assert.equal(
    detail.mission.state,
    "awaiting_acceptance",
    "a refused merge never accepts the Mission",
  );
});

test("Issue #8 / Round 3 Fix 5: unmounting a background modal keeps focus in the topmost modal", async (t) => {
  const { createElement: h, Fragment, useState } = await import("react");
  const { ControlTokenPrompt } = await import(
    "../src/workbench/ControlTokenPrompt.tsx"
  );
  let hideBackground: (() => void) | null = null;
  function StackHarness() {
    const [showBackground, setShowBackground] = useState(true);
    hideBackground = () => setShowBackground(false);
    return h(
      Fragment,
      null,
      showBackground
        ? h(ControlTokenPrompt, {
            pending: false,
            onSubmit: async () => {},
            onClose: () => {},
          })
        : null,
      h(ControlTokenPrompt, {
        pending: false,
        onSubmit: async () => {},
        onClose: () => {},
      }),
    );
  }
  const view = await mount(h(StackHarness));
  t.after(() => view.unmount());

  const dialogs = [
    ...view.container.querySelectorAll<HTMLElement>(
      '[data-testid="control-token-prompt"]',
    ),
  ];
  assert.equal(dialogs.length, 2);
  const top = dialogs[1]!;
  const topInput = top.querySelector<HTMLInputElement>(
    'input[aria-label="Control Token"]',
  )!;
  await act(async () => {
    topInput.focus();
  });
  assert.ok(topInput === document.activeElement);

  assert.ok(hideBackground !== null);
  await act(async () => {
    hideBackground!();
  });
  assert.equal(
    view.container.querySelectorAll('[data-testid="control-token-prompt"]')
      .length,
    1,
    "the background modal unmounted",
  );
  assert.ok(
    top.contains(document.activeElement),
    "focus stays inside the topmost modal instead of jumping to a background trigger",
  );
});

test("Issue #8 / Round 4 Fix 4: closing the topmost modal returns focus into the lower modal", async (t) => {
  const { createElement: h, Fragment, useState } = await import("react");
  const { ControlTokenPrompt } = await import(
    "../src/workbench/ControlTokenPrompt.tsx"
  );
  let hideTop: (() => void) | null = null;
  function StackHarness() {
    const [showTop, setShowTop] = useState(true);
    hideTop = () => setShowTop(false);
    return h(
      Fragment,
      null,
      h(ControlTokenPrompt, {
        pending: false,
        onSubmit: async () => {},
        onClose: () => {},
      }),
      showTop
        ? h(ControlTokenPrompt, {
            pending: false,
            onSubmit: async () => {},
            onClose: () => {},
          })
        : null,
    );
  }
  const view = await mount(h(StackHarness));
  t.after(() => view.unmount());
  const dialogs = [
    ...view.container.querySelectorAll<HTMLElement>(
      '[data-testid="control-token-prompt"]',
    ),
  ];
  assert.equal(dialogs.length, 2);
  const top = dialogs[1]!;
  await act(async () => {
    top
      .querySelector<HTMLInputElement>('input[aria-label="Control Token"]')!
      .focus();
  });
  assert.ok(top.contains(document.activeElement));

  assert.ok(hideTop !== null);
  await act(async () => {
    hideTop!();
  });
  const remaining = [
    ...view.container.querySelectorAll<HTMLElement>(
      '[data-testid="control-token-prompt"]',
    ),
  ];
  assert.equal(remaining.length, 1);
  const lowerInput = remaining[0]!.querySelector<HTMLInputElement>(
    'input[aria-label="Control Token"]',
  )!;
  assert.ok(
    document.activeElement === lowerInput,
    "focus moves back into the newly topmost modal",
  );
});
