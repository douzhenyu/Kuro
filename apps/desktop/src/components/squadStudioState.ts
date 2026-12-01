import { agentArgsError } from "@kuro/core";
import type {
  AgentDefinition,
  AgentPermissionMode,
  AgentWorktreePreference,
  AgentInput,
  HarnessDescriptor,
  HarnessId,
  SkillDocument,
  SquadDefinition,
  UpdateAgentInput,
  UpdateSquadInput,
} from "@kuro/core";
import type { KuroApiClient } from "../lib/api";

/**
 * Pure form state for Squad Studio. Keeping it out of the JSX makes the
 * behaviour a deterministic Node test can exercise directly: a lossless `args`
 * list, a deleted-Agent draft prune, and the ADR-0007 worktree constraint are
 * all ordinary functions here.
 */

export interface AgentFormState {
  editingId: string | null;
  /** Revision read when the form was opened, sent as `expectedRevision`. */
  revision: string | null;
  name: string;
  role: string;
  harness: HarnessId;
  model: string;
  /**
   * One entry per CLI argument. Never joined into a string: an argument that
   * legitimately contains spaces must survive every unrelated edit.
   */
  args: string[];
  skills: string[];
  permissionMode: AgentPermissionMode;
  worktreePreference: AgentWorktreePreference;
  locked: boolean;
  instructions: string;
}

export interface SquadFormState {
  editingId: string | null;
  revision: string | null;
  name: string;
  leader: string;
  members: string[];
  description: string;
}

export const EMPTY_AGENT_FORM: AgentFormState = {
  editingId: null,
  revision: null,
  name: "",
  role: "",
  harness: "claude",
  model: "",
  args: [],
  skills: [],
  permissionMode: "read-only",
  worktreePreference: "auto",
  locked: false,
  instructions: "",
};

export const EMPTY_SQUAD_FORM: SquadFormState = {
  editingId: null,
  revision: null,
  name: "",
  leader: "",
  members: [],
  description: "",
};

/** Exactly the assets Squad Studio renders, loaded directly from their endpoints. */
export interface SquadStudioAssets {
  agents: AgentDefinition[];
  squads: SquadDefinition[];
  skills: SkillDocument[];
  harnesses: HarnessDescriptor[];
}

/**
 * Loads the four endpoints the Studio actually uses. Reading the whole Home
 * Repo snapshot instead also scanned Skills a second time, and an unrelated
 * Project-note parse error could block the Studio for no reason.
 */
export async function loadSquadStudioAssets(
  api: Pick<
    KuroApiClient,
    "listAgents" | "listSquads" | "listSkills" | "listHarnesses"
  >,
): Promise<SquadStudioAssets> {
  const [agents, squads, skillList, harnesses] = await Promise.all([
    api.listAgents(),
    api.listSquads(),
    api.listSkills(),
    api.listHarnesses(),
  ]);
  return { agents, squads, skills: skillList.skills, harnesses };
}

export const WORKTREE_PREFERENCE_OPTIONS: readonly AgentWorktreePreference[] =
  ["auto", "always", "never"];

/**
 * ADR-0007: a `workspace-write` Agent always runs inside a Daemon-managed
 * worktree, so "never" is not offered at all.
 */
export function worktreePreferenceOptions(
  permissionMode: AgentPermissionMode,
): readonly AgentWorktreePreference[] {
  return permissionMode === "workspace-write"
    ? WORKTREE_PREFERENCE_OPTIONS.filter((option) => option !== "never")
    : WORKTREE_PREFERENCE_OPTIONS;
}

/**
 * Applies a permission-mode change and coerces an impossible worktree
 * preference instead of leaving the form in a state the Daemon would reject.
 */
export function applyPermissionMode(
  form: AgentFormState,
  permissionMode: AgentPermissionMode,
): AgentFormState {
  const options = worktreePreferenceOptions(permissionMode);
  return {
    ...form,
    permissionMode,
    worktreePreference: options.includes(form.worktreePreference)
      ? form.worktreePreference
      : "auto",
  };
}

export function agentFormFromDefinition(agent: AgentDefinition): AgentFormState {
  return {
    editingId: agent.id,
    revision: agent.revision,
    name: agent.name,
    role: agent.role,
    harness: agent.harness,
    model: agent.model ?? "",
    args: [...agent.args],
    skills: [...agent.skills],
    permissionMode: agent.permissionMode,
    worktreePreference: agent.worktreePreference,
    locked: agent.locked,
    instructions: agent.instructions,
  };
}

export function squadFormFromDefinition(squad: SquadDefinition): SquadFormState {
  return {
    editingId: squad.id,
    revision: squad.revision,
    name: squad.name,
    leader: squad.leader,
    members: [...squad.members],
    description: squad.description,
  };
}

export function toggleSkill(skills: readonly string[], skillId: string): string[] {
  return skills.includes(skillId)
    ? skills.filter((id) => id !== skillId)
    : [...skills, skillId];
}

export function toggleMember(
  members: readonly string[],
  agentId: string,
): string[] {
  return members.includes(agentId)
    ? members.filter((id) => id !== agentId)
    : [...members, agentId];
}

/** True when two Agent drafts hold the same editable values (revision aside). */
function agentFieldsEqual(a: AgentFormState, b: AgentFormState): boolean {
  return (
    a.editingId === b.editingId &&
    a.name === b.name &&
    a.role === b.role &&
    a.harness === b.harness &&
    a.model === b.model &&
    a.args.length === b.args.length &&
    a.args.every((value, index) => value === b.args[index]) &&
    a.skills.length === b.skills.length &&
    a.skills.every((value, index) => value === b.skills[index]) &&
    a.permissionMode === b.permissionMode &&
    a.worktreePreference === b.worktreePreference &&
    a.locked === b.locked &&
    a.instructions === b.instructions
  );
}

/** True when two Squad drafts hold the same editable values (revision aside). */
function squadFieldsEqual(a: SquadFormState, b: SquadFormState): boolean {
  return (
    a.editingId === b.editingId &&
    a.name === b.name &&
    a.leader === b.leader &&
    a.members.length === b.members.length &&
    a.members.every((value, index) => value === b.members[index]) &&
    a.description === b.description
  );
}

/** True when the form holds unsaved edits against the loaded document. */
export function agentFormIsDirty(
  form: AgentFormState,
  agents: readonly AgentDefinition[],
): boolean {
  if (!form.editingId) return false;
  const fresh = agents.find((agent) => agent.id === form.editingId);
  if (!fresh) return false;
  return !agentFieldsEqual(form, agentFormFromDefinition(fresh));
}

/** True when the Squad form holds unsaved edits against the loaded document. */
export function squadFormIsDirty(
  form: SquadFormState,
  squads: readonly SquadDefinition[],
): boolean {
  if (!form.editingId) return false;
  const fresh = squads.find((squad) => squad.id === form.editingId);
  if (!fresh) return false;
  return !squadFieldsEqual(form, squadFormFromDefinition(fresh));
}

export interface FormRefreshResult<TForm> {
  form: TForm;
  /**
   * The server document changed while this draft had unsaved edits. The draft
   * AND its original `expectedRevision` are kept, so saving reports
   * `409 document_conflict` instead of silently clobbering the other edit.
   */
  remoteChanged: boolean;
}

/**
 * Reconciles an Agent draft with a fresh server list. A clean form adopts the
 * server's newest fields and revision. A dirty form keeps the user's edits; if
 * the server revision moved it keeps the ORIGINAL revision too.
 */
export function refreshAgentForm(
  current: AgentFormState,
  agents: readonly AgentDefinition[],
): FormRefreshResult<AgentFormState> {
  if (!current.editingId) return { form: current, remoteChanged: false };
  const fresh = agents.find((agent) => agent.id === current.editingId);
  if (!fresh) return { form: EMPTY_AGENT_FORM, remoteChanged: false };
  const baseline = agentFormFromDefinition(fresh);
  if (agentFieldsEqual(current, baseline)) {
    return { form: baseline, remoteChanged: false };
  }
  if (current.revision === fresh.revision) {
    return { form: current, remoteChanged: false };
  }
  return { form: current, remoteChanged: true };
}

/** Squad counterpart of `refreshAgentForm`; same conflict-safe rules. */
export function refreshSquadForm(
  current: SquadFormState,
  squads: readonly SquadDefinition[],
): FormRefreshResult<SquadFormState> {
  if (!current.editingId) return { form: current, remoteChanged: false };
  const fresh = squads.find((squad) => squad.id === current.editingId);
  if (!fresh) return { form: EMPTY_SQUAD_FORM, remoteChanged: false };
  const baseline = squadFormFromDefinition(fresh);
  if (squadFieldsEqual(current, baseline)) {
    return { form: baseline, remoteChanged: false };
  }
  if (current.revision === fresh.revision) {
    return { form: current, remoteChanged: false };
  }
  return { form: current, remoteChanged: true };
}

/**
 * Monotonic guard for in-flight refreshes. Two overlapping loads can settle out
 * of order; only the newest token may write state, so a stale response can
 * never resurrect a deleted Agent or overwrite newer state.
 */
export class StudioRefreshGuard {
  private latest = 0;

  /** Marks a new request and returns its token. */
  begin(): number {
    this.latest += 1;
    return this.latest;
  }

  /** True only for the most recently started request. */
  isCurrent(token: number): boolean {
    return token === this.latest;
  }
}

/** Appends an empty argument row; the user types its exact value next. */
export function addArgument(args: readonly string[]): string[] {
  return [...args, ""];
}

export function updateArgument(
  args: readonly string[],
  index: number,
  value: string,
): string[] {
  return args.map((argument, current) => (current === index ? value : argument));
}

export function removeArgument(
  args: readonly string[],
  index: number,
): string[] {
  return args.filter((_, current) => current !== index);
}

/**
 * The exact arguments the Daemon will receive, without join/split damage.
 *
 * Never filtered: an empty row is a draft error the API reports as a validation
 * failure, not something the UI silently drops behind the user's back. The
 * array returned here is byte-for-byte what the CLI builder sees.
 */
export function submittedArguments(args: readonly string[]): string[] {
  return [...args];
}

/** The allowlist violation in the form's `args`, or `null` when valid. */
export function agentFormArgsError(form: AgentFormState): string | null {
  return agentArgsError(form.harness, form.args);
}

export function agentInputFromForm(form: AgentFormState): UpdateAgentInput & {
  id?: string;
} {
  return {
    name: form.name.trim(),
    role: form.role.trim(),
    harness: form.harness,
    skills: [...form.skills],
    permissionMode: form.permissionMode,
    locked: form.locked,
    ...(form.model.trim() ? { model: form.model.trim() } : {}),
    args: submittedArguments(form.args),
    worktreePreference: form.worktreePreference,
    instructions: form.instructions.trim(),
    ...(form.revision ? { expectedRevision: form.revision } : {}),
  };
}

export function createAgentInputFromForm(form: AgentFormState): AgentInput {
  const { expectedRevision: _ignored, ...input } = agentInputFromForm(form);
  return input;
}

export function squadInputFromForm(form: SquadFormState): UpdateSquadInput {
  return {
    name: form.name.trim(),
    leader: form.leader,
    members: [...form.members],
    description: form.description.trim(),
    ...(form.revision ? { expectedRevision: form.revision } : {}),
  };
}

export function createSquadInputFromForm(
  form: SquadFormState,
): Omit<UpdateSquadInput, "expectedRevision"> {
  const { expectedRevision: _ignored, ...input } = squadInputFromForm(form);
  return input;
}

/**
 * Prunes every Agent id that no longer exists from a Squad draft and falls back
 * to the first available Agent when the selected Leader was deleted. A draft can
 * therefore never be saved with an invisible stale member id.
 */
export function pruneSquadDraft(
  form: SquadFormState,
  agents: readonly AgentDefinition[],
): SquadFormState {
  const available = new Set(agents.map((agent) => agent.id));
  const leader = available.has(form.leader)
    ? form.leader
    : (agents[0]?.id ?? "");
  const members = form.members.filter(
    (id) => available.has(id) && id !== leader,
  );
  const unchanged =
    leader === form.leader &&
    members.length === form.members.length &&
    members.every((id, index) => id === form.members[index]);
  return unchanged ? form : { ...form, leader, members };
}
