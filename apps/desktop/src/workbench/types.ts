import type {
  AgentDefinition,
  ChangeSetRecord,
  ContextSnapshotRecord,
  HarnessDescriptor,
  MissionAcceptanceResult,
  MissionAcceptanceView,
  MissionBriefRecord,
  MissionDetail,
  MissionEvent,
  MissionIntegrationDiff,
  MissionPlanRecord,
  MissionRecord,
  MissionTokenUsage,
  ProjectBinding,
  ProjectFileOverlap,
  SquadDefinition,
  TaskRecord,
  WorkerRunRecord,
} from "@kuro/core";

/** The static Home Repo / Daemon assets the Workbench reads on mount. */
export interface WorkbenchAssets {
  agents: AgentDefinition[];
  squads: SquadDefinition[];
  harnesses: HarnessDescriptor[];
  projects: ProjectBinding[];
  missions: MissionRecord[];
  homeRepoPath: string | null;
  /** True once the Daemon answered `/health`; a calm "offline" banner otherwise. */
  connected: boolean;
}

export type WorkbenchNoticeTone = "info" | "success" | "warning" | "error";

export interface WorkbenchNotice {
  id: number;
  tone: WorkbenchNoticeTone;
  text: string;
}

export interface WorkbenchState {
  status: "loading" | "ready" | "error";
  error: string | null;
  assets: WorkbenchAssets;
  selectedProjectId: string | null;
  selectedMissionId: string | null;
  /**
   * The Mission whose authoritative detail is actually loaded. Mission panels
   * and mutations are only enabled while this equals `selectedMissionId`, so a
   * switch can never show (or act on) the previous Mission's data.
   */
  loadedMissionId: string | null;
  /** Authoritative Mission detail, refreshed on every significant SSE event. */
  mission: MissionDetail | null;
  /** Live events received after the detail snapshot; never merged destructively. */
  liveEvents: readonly MissionEvent[];
  projectOverlaps: readonly ProjectFileOverlap[];
  tokenUsage: MissionTokenUsage | null;
  snapshots: readonly ContextSnapshotRecord[];
  brief: MissionBriefRecord | null;
  acceptance: MissionAcceptanceView | null;
  integrationDiff: MissionIntegrationDiff | null;
  /** A short label of the action currently awaiting the Daemon. */
  pending: string | null;
  notice: WorkbenchNotice | null;
  /** True while the New Project dialog is open (a shell control may open it). */
  newProjectOpen: boolean;
  /** True when a human-control call returned 401 and needs an in-session token. */
  controlTokenRequired: boolean;
  /** The Daemon's last acceptance result, including a PR handoff payload. */
  lastAcceptance: MissionAcceptanceResult | null;
}

/** A Worker Run plus the Task and Agent context the drawer needs. */
export interface SquadRunView {
  workerRun: WorkerRunRecord;
  task: TaskRecord | null;
  agentName: string;
  harnessName: string;
  lastActivity: string | null;
  changeSet: ChangeSetRecord | null;
}

export interface WorkbenchActions {
  refresh(): Promise<void>;
  /** Opens the New Project dialog (the sidebar "＋" uses this too). */
  openNewProject(): void;
  closeNewProject(): void;
  selectProject(projectId: string): Promise<void>;
  selectMission(missionId: string): Promise<void>;
  /** Stores a human control token in memory and retries the blocked action. */
  unlockControlToken(token: string): Promise<void>;
  dismissControlTokenPrompt(): void;
  clearNotice(): void;
  registerProject(input: {
    name: string;
    path: string;
    mode: "solo" | "squad";
    agentId?: string;
    squadId?: string;
    setupHook?: string;
  }): Promise<ProjectBinding | null>;
  rebindProject(
    projectId: string,
    input: {
      mode: "solo" | "squad";
      agentId?: string;
      squadId?: string;
      setupHook?: string | null;
    },
  ): Promise<void>;
  startMission(projectId: string, objective: string): Promise<void>;
  approvePlan(missionId: string, note?: string): Promise<void>;
  rejectPlan(missionId: string, reason?: string): Promise<void>;
  decidePermission(
    missionId: string,
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
  ): Promise<void>;
  pauseWorkerRun(missionId: string, workerRunId: string): Promise<void>;
  cancelWorkerRun(missionId: string, workerRunId: string): Promise<void>;
  interjectWorkerRun(
    missionId: string,
    workerRunId: string,
    message: string,
  ): Promise<void>;
  loadTokenUsage(missionId: string): Promise<void>;
  loadSnapshots(missionId: string): Promise<void>;
  followUp(missionId: string, message: string): Promise<void>;
  polish(missionId: string, message: string): Promise<void>;
  accept(
    missionId: string,
    strategy: "merge" | "keep_branch" | "pr_handoff",
  ): Promise<void>;
  openExternally(
    missionId: string,
    target: "editor" | "terminal",
  ): Promise<void>;
}

export interface WorkbenchController {
  state: WorkbenchState;
  actions: WorkbenchActions;
}

/** The Dispatch Plan a Human is being asked to confirm, if any. */
export function pendingPlan(detail: MissionDetail | null): MissionPlanRecord | null {
  if (detail === null) return null;
  const latest = detail.plans[detail.plans.length - 1];
  return latest?.state === "pending" ? latest : null;
}
