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

/**
 * The editable Agent fields. A form keeps a snapshot of exactly these values at
 * the moment the document was loaded or last adopted from the server, so
 * "dirty" is a comparison against the user's OWN baseline instead of whatever
 * the server happens to return on the next refresh.
 */
export interface AgentFormValues {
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

export interface SquadFormValues {
  name: string;
  leader: string;
  members: string[];
  description: string;
}

export interface AgentFormState extends AgentFormValues {
  editingId: string | null;
  /** Revision read when the form was opened, sent as `expectedRevision`. */
  revision: string | null;
  /** The fields exactly as loaded; `null` only for a brand-new empty form. */
  baseline: AgentFormValues | null;
}

export interface SquadFormState extends SquadFormValues {
  editingId: string | null;
  revision: string | null;
  /** The fields exactly as loaded; `null` only for a brand-new empty form. */
  baseline: SquadFormValues | null;
}

export const EMPTY_AGENT_FORM: AgentFormState = {
  editingId: null,
  revision: null,
  baseline: null,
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
  baseline: null,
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

function agentValuesFromDefinition(agent: AgentDefinition): AgentFormValues {
  return {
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

function squadValuesFromDefinition(squad: SquadDefinition): SquadFormValues {
  return {
    name: squad.name,
    leader: squad.leader,
    members: [...squad.members],
    description: squad.description,
  };
}

export function agentFormFromDefinition(agent: AgentDefinition): AgentFormState {
  return {
    editingId: agent.id,
    revision: agent.revision,
    baseline: agentValuesFromDefinition(agent),
    ...agentValuesFromDefinition(agent),
  };
}

export function squadFormFromDefinition(squad: SquadDefinition): SquadFormState {
  return {
    editingId: squad.id,
    revision: squad.revision,
    baseline: squadValuesFromDefinition(squad),
    ...squadValuesFromDefinition(squad),
  };
}

export function toggleSkill(skills: readonly string[], skillId: string): string[] {
  return skills.includes(skillId)
    ? skills.filter((id) => id !== skillId)
    : [...skills, skillId];
}

/**
 * The folder (`review/SKILL.md` → `review`) or file (`review.md` → `review`)
 * stem a legacy Agent binding may name instead of the declared Skill name. The
 * Daemon resolves Skills through exactly this same fallback (`missionContext.ts`),
 * so the Studio must show the same attachment as attached.
 */
export function skillStem(skill: Pick<SkillDocument, "id" | "relativePath">): string {
  const parts = skill.relativePath.split("/");
  const last = parts[parts.length - 1] ?? "";
  if (last === "SKILL.md") return parts[parts.length - 2] ?? skill.id;
  return last.replace(/\.md$/, "");
}

/**
 * Resolves ONE stored reference to AT MOST ONE discovered Skill, using exactly
 * the Daemon's precedence (`missionContext.ts`): the declared `name` first, then
 * the document `id`, then the legacy folder/file stem. The Studio must mark only
 * that single winner as attached, because the Daemon injects only that single
 * winner into a Mission.
 */
export function resolveSkillReference<
  TSkill extends Pick<SkillDocument, "id" | "name" | "relativePath">,
>(reference: string, discovered: readonly TSkill[]): TSkill | null {
  return (
    discovered.find((skill) => skill.name === reference) ??
    discovered.find((skill) => skill.id === reference) ??
    discovered.find((skill) => skillStem(skill) === reference) ??
    null
  );
}

/** True when the Agent draft's reference resolves to this discovered Skill. */
export function skillIsAttached(
  skills: readonly string[],
  skill: Pick<SkillDocument, "id" | "name" | "relativePath">,
  discovered: readonly Pick<SkillDocument, "id" | "name" | "relativePath">[] = [
    skill,
  ],
): boolean {
  return skills.some(
    (reference) => resolveSkillReference(reference, discovered)?.id === skill.id,
  );
}

/**
 * Toggles a discovered Skill OFF by removing only the references that actually
 * resolve to THAT Skill, so a reference claimed by another Skill's precedence
 * (for example a name that matches a different card exactly) is left untouched.
 * Attaching writes the canonical declared `name`.
 */
export function toggleDiscoveredSkill(
  skills: readonly string[],
  skill: Pick<SkillDocument, "id" | "name" | "relativePath">,
  discovered: readonly Pick<SkillDocument, "id" | "name" | "relativePath">[] = [
    skill,
  ],
): string[] {
  if (skillIsAttached(skills, skill, discovered)) {
    return skills.filter(
      (reference) =>
        resolveSkillReference(reference, discovered)?.id !== skill.id,
    );
  }
  return [...skills, skill.name];
}

/** Removes one exact reference, used by an unmatched legacy chip. */
export function removeSkillReference(
  skills: readonly string[],
  reference: string,
): string[] {
  return skills.filter((entry) => entry !== reference);
}

/**
 * References the merged Skill pool cannot resolve at all. They are rendered as
 * removable chips so a hand-edited stub can always be seen and cleaned up.
 */
export function unmatchedSkillReferences(
  skills: readonly string[],
  discovered: readonly Pick<SkillDocument, "id" | "name" | "relativePath">[],
): string[] {
  return skills.filter(
    (reference) => resolveSkillReference(reference, discovered) === null,
  );
}

export function toggleMember(
  members: readonly string[],
  agentId: string,
): string[] {
  return members.includes(agentId)
    ? members.filter((id) => id !== agentId)
    : [...members, agentId];
}

/** True when an Agent draft differs from the fields it was loaded with. */
function agentValuesEqual(
  form: AgentFormValues,
  baseline: AgentFormValues,
): boolean {
  return (
    form.name === baseline.name &&
    form.role === baseline.role &&
    form.harness === baseline.harness &&
    form.model === baseline.model &&
    form.args.length === baseline.args.length &&
    form.args.every((value, index) => value === baseline.args[index]) &&
    form.skills.length === baseline.skills.length &&
    form.skills.every((value, index) => value === baseline.skills[index]) &&
    form.permissionMode === baseline.permissionMode &&
    form.worktreePreference === baseline.worktreePreference &&
    form.locked === baseline.locked &&
    form.instructions === baseline.instructions
  );
}

/** True when a Squad draft differs from the fields it was loaded with. */
function squadValuesEqual(
  form: SquadFormValues,
  baseline: SquadFormValues,
): boolean {
  return (
    form.name === baseline.name &&
    form.leader === baseline.leader &&
    form.members.length === baseline.members.length &&
    form.members.every((value, index) => value === baseline.members[index]) &&
    form.description === baseline.description
  );
}

/** True when the Agent form holds unsaved edits against its loaded baseline. */
export function agentFormIsDirty(form: AgentFormState): boolean {
  if (!form.editingId || form.baseline === null) return false;
  return !agentValuesEqual(form, form.baseline);
}

/** True when the Squad form holds unsaved edits against its loaded baseline. */
export function squadFormIsDirty(form: SquadFormState): boolean {
  if (!form.editingId || form.baseline === null) return false;
  return !squadValuesEqual(form, form.baseline);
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
  // The dirty decision is made against the baseline the user loaded, NOT
  // against the server document just fetched. A user who touched nothing must
  // adopt a remote update silently instead of seeing a false conflict banner.
  if (!agentFormIsDirty(current)) {
    return { form: agentFormFromDefinition(fresh), remoteChanged: false };
  }
  if (current.revision === fresh.revision) {
    return { form: current, remoteChanged: false };
  }
  return { form: current, remoteChanged: true };
}

/** Squad counterpart of `refreshAgentForm`; same baseline-based rules. */
export function refreshSquadForm(
  current: SquadFormState,
  squads: readonly SquadDefinition[],
): FormRefreshResult<SquadFormState> {
  if (!current.editingId) return { form: current, remoteChanged: false };
  const fresh = squads.find((squad) => squad.id === current.editingId);
  if (!fresh) return { form: EMPTY_SQUAD_FORM, remoteChanged: false };
  if (!squadFormIsDirty(current)) {
    return { form: squadFormFromDefinition(fresh), remoteChanged: false };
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
