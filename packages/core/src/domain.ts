export type HarnessId = "claude" | "codex" | "opencode" | "pi";

export interface HarnessInfo {
  id: HarnessId;
  name: string;
  shortName: string;
  version: string;
  protocol: "ACP" | "CLI";
  /** Subtle semantic accent used for badges and handoff dividers */
  accentHex: string;
  bgTintClass: string;
  textClass: string;
  dotClass: string;
  tagline: string;
}

export type HabitScope = "global" | "scoped";
export type HabitPriority = "high" | "normal";

export interface Habit {
  id: string;
  title: string;
  filePath: string;
  scope: HabitScope;
  tags: string[];
  priority: HabitPriority;
  body: string;
  tokens: number;
  /** Whether Kuro's autonomous router currently injects this Habit into active context */
  enabled: boolean;
  /** User-locked ironclad rule: autonomous RSI will never prune or overwrite it */
  locked?: boolean;
  hits7d: number;
  health: "healthy" | "unused" | "new";
  source?: string;
  lastModifiedBy?: "user" | "kuro-rsi";
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  filePath: string;
  origin: "home-repo" | "external-readonly";
  tokens: number;
  /** Automatically mounted by Kuro when relevant to the active thread */
  enabled: boolean;
  hits7d: number;
}

export interface ProjectNote {
  id: string;
  projectId: string;
  filePath: string;
  title: string;
  updatedAt: string;
  content: string;
}

export interface Pin {
  id: string;
  text: string;
  createdAt: string;
  origin: "auto" | "manual";
  locked?: boolean;
  sourceMessageId?: string;
  evolutionId?: string;
}

export interface ThreadBrief {
  goal: string;
  settledDecisions: string[];
  workspaceState: {
    branch: string;
    modifiedFiles: string[];
    statusSummary: string;
  };
}

export interface HandoffPacket {
  id: string;
  fromHarness: HarnessId;
  toHarness: HarnessId;
  createdAt: string;
  brief: ThreadBrief;
  includedPinIds: string[];
  includedHabitIds: string[];
  includedSkillIds: string[];
  recentTurnsIncluded: number;
  totalTokens: number;
}

export interface ToolChip {
  id: string;
  tool: string;
  label: string;
  status: "done" | "running";
  durationMs?: number;
}

export interface ThreadMessage {
  id: string;
  role: "user" | "assistant" | "handoff";
  harness?: HarnessId;
  timestamp: string;
  content: string;
  thinkingSteps?: string[];
  tools?: ToolChip[];
  handoff?: HandoffPacket;
  reanchoredPinsCount?: number;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  branch: string;
  tags: string[];
}

export interface Thread {
  id: string;
  projectId: string;
  title: string;
  activeHarness: HarnessId;
  updatedAt: string;
  turnCount: number;
  brief: ThreadBrief;
  pins: Pin[];
  messages: ThreadMessage[];
}

export type FrictionSignal =
  | "repeated-correction"
  | "harness-switch"
  | "mid-turn-interrupt"
  | "post-agent-edit"
  | "budget-compaction";

export type EvolutionStatus = "applied" | "reverted" | "auto-reverted";

export interface DiffLine {
  type: "ctx" | "add" | "del";
  text: string;
}

export interface Evolution {
  id: string;
  title: string;
  signal: FrictionSignal;
  signalLabel: string;
  targetPath: string;
  action: "create" | "update" | "compact" | "prune";
  rationale: string;
  commitHash: string;
  appliedAt: string;
  evidence: {
    threadTitle: string;
    harness: HarnessId;
    timestamp: string;
    quote: string;
    contextNote: string;
  };
  diffLines: DiffLine[];
  gate: {
    conflictStatus: "clean" | "warning";
    conflictDetail: string;
    tokenDelta: number;
    budgetAfterTokens: number;
    budgetCapTokens: number;
    matchedScope: string;
    occurrences: number;
  };
  frictionImpact: {
    status: "improved" | "monitoring" | "regressed";
    summary: string;
  };
  resultingHabit?: Habit;
  prunedHabit?: Habit;
  status: EvolutionStatus;
  rollbackReason?: string;
}

export interface ContextBudget {
  habitsTokens: number;
  skillsTokens: number;
  pinsTokens: number;
  briefTokens: number;
  totalTokens: number;
  capTokens: number;
  percent: number;
}
