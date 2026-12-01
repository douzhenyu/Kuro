import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Copy,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  UserRound,
  Users,
  X,
} from "lucide-react";
import { harnessTuningFlags } from "@kuro/core";
import type {
  AgentDefinition,
  AgentPermissionMode,
  AgentWorktreePreference,
  HarnessDescriptor,
  HarnessId,
  SkillDocument,
  SquadDefinition,
} from "@kuro/core";
import { KuroApiError, type KuroApiClient } from "../lib/api";
import { cn } from "../lib/cn";
import {
  EMPTY_AGENT_FORM,
  EMPTY_SQUAD_FORM,
  StudioRefreshGuard,
  addArgument,
  agentFormArgsError,
  agentFormFromDefinition,
  agentInputFromForm,
  applyPermissionMode,
  createAgentInputFromForm,
  createSquadInputFromForm,
  loadSquadStudioAssets,
  pruneSquadDraft,
  refreshAgentForm,
  refreshSquadForm,
  removeArgument,
  removeSkillReference,
  skillIsAttached,
  squadFormFromDefinition,
  squadInputFromForm,
  toggleDiscoveredSkill,
  toggleMember,
  unmatchedSkillReferences,
  updateArgument,
  worktreePreferenceOptions,
  type AgentFormState,
  type SquadFormState,
} from "./squadStudioState.ts";

interface SquadStudioViewProps {
  api: KuroApiClient;
}

export function SquadStudioView({ api }: SquadStudioViewProps) {
  const [agents, setAgents] = useState<AgentDefinition[]>([]);
  const [squads, setSquads] = useState<SquadDefinition[]>([]);
  const [skills, setSkills] = useState<SkillDocument[]>([]);
  const [harnesses, setHarnesses] = useState<HarnessDescriptor[]>([]);
  const [agentForm, setAgentForm] = useState<AgentFormState>(EMPTY_AGENT_FORM);
  const [squadForm, setSquadForm] = useState<SquadFormState>(EMPTY_SQUAD_FORM);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Only the newest in-flight refresh may write state: an out-of-order stale
  // response must never resurrect a deleted Agent or overwrite newer state.
  const refreshGuard = useRef<StudioRefreshGuard>(new StudioRefreshGuard());
  // Monotonic form-session counters. Opening, editing, or resetting a form
  // bumps its counter, so an in-flight save can tell whether the form it
  // submitted is still the one on screen when it resolves.
  const agentFormSession = useRef(0);
  const squadFormSession = useRef(0);

  // Every USER action on a form (open, edit, reset) bumps the counter; server
  // refreshes below deliberately use the raw setter instead.
  const updateAgentForm = useCallback(
    (updater: (current: AgentFormState) => AgentFormState) => {
      agentFormSession.current += 1;
      setAgentForm(updater);
    },
    [],
  );
  const updateSquadForm = useCallback(
    (updater: (current: SquadFormState) => SquadFormState) => {
      squadFormSession.current += 1;
      setSquadForm(updater);
    },
    [],
  );

  // Squad Studio reads exactly the four assets it renders. Loading the whole
  // Home Repo snapshot here also scanned Skills twice and let an unrelated
  // Project note error block the Studio entirely.
  const load = useCallback(async () => {
    const token = refreshGuard.current.begin();
    try {
      setError(null);
      const {
        agents: agentList,
        squads: squadList,
        skills: skillList,
        harnesses: harnessList,
      } = await loadSquadStudioAssets(api);
      if (!refreshGuard.current.isCurrent(token)) return;
      setAgents(agentList);
      setSquads(squadList);
      setHarnesses(harnessList);
      setSkills(skillList);
      // A CLEAN form adopts the server's newest Squad AND revision first. Only
      // then is a deleted Agent pruned: pruning a clean draft before the
      // refresh would make it look locally dirty, so it would keep a stale
      // revision and show a false conflict banner instead of adopting the
      // server's update.
      setSquadForm((current) =>
        pruneSquadDraft(refreshSquadForm(current, squadList).form, agentList),
      );
      // A clean form adopts the server revision; a dirty one keeps both its
      // edits and its original expectedRevision so a save conflicts honestly.
      setAgentForm((current) => refreshAgentForm(current, agentList).form);
    } catch (cause) {
      if (!refreshGuard.current.isCurrent(token)) return;
      setError(describeError(cause));
    } finally {
      if (refreshGuard.current.isCurrent(token)) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const installedHarnesses = useMemo(
    () => harnesses.filter((harness) => harness.installed),
    [harnesses],
  );

  // A dirty draft whose server document moved must be surfaced: saving it will
  // return 409 document_conflict instead of silently overwriting the other edit.
  const agentRefresh = useMemo(
    () => refreshAgentForm(agentForm, agents),
    [agentForm, agents],
  );
  const squadRefresh = useMemo(
    () => refreshSquadForm(squadForm, squads),
    [squadForm, squads],
  );

  const reloadAgent = () => {
    const fresh = agents.find((agent) => agent.id === agentForm.editingId);
    if (fresh) updateAgentForm(() => agentFormFromDefinition(fresh));
  };

  const reloadSquad = () => {
    const fresh = squads.find((squad) => squad.id === squadForm.editingId);
    if (fresh) updateSquadForm(() => squadFormFromDefinition(fresh));
  };

  const showNotice = (text: string) => {
    setNotice(text);
    window.setTimeout(() => setNotice((current) => (current === text ? null : current)), 3200);
  };

  const saveAgent = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    const input = agentInputFromForm(agentForm);
    const submittedSession = agentFormSession.current;
    try {
      if (agentForm.editingId) {
        await api.updateAgent(agentForm.editingId, input);
        showNotice(`已更新 Agent「${input.name}」并提交 Home Repo`);
      } else {
        const agent = await api.createAgent(createAgentInputFromForm(agentForm));
        showNotice(`已创建 Agent「${agent.name}」并提交 Home Repo`);
      }
      // The user may have opened or edited ANOTHER Agent while this save was in
      // flight. Only the exact form session that was submitted may be reset;
      // otherwise that newer draft would be wiped.
      if (agentFormSession.current === submittedSession) {
        agentFormSession.current += 1;
        setAgentForm(EMPTY_AGENT_FORM);
      }
      await load();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setSaving(false);
    }
  };

  const editAgent = (agent: AgentDefinition) => {
    updateAgentForm(() => agentFormFromDefinition(agent));
  };

  const duplicateAgent = async (agent: AgentDefinition) => {
    setError(null);
    try {
      const copy = await api.duplicateAgent(agent.id);
      showNotice(`已复制为「${copy.name}」`);
      await load();
    } catch (cause) {
      setError(describeError(cause));
    }
  };

  const deleteAgent = async (agent: AgentDefinition) => {
    setError(null);
    try {
      await api.deleteAgent(agent.id, agent.revision ?? undefined);
      // Functional update: by the time the delete resolves the user may have
      // opened ANOTHER Agent. Inspecting the CURRENT form (not the one captured
      // when the request started) keeps that newer draft intact.
      setAgentForm((current) => {
        if (current.editingId !== agent.id) return current;
        agentFormSession.current += 1;
        return EMPTY_AGENT_FORM;
      });
      showNotice(`已删除 Agent「${agent.name}」`);
      await load();
    } catch (cause) {
      setError(describeError(cause));
    }
  };

  const saveSquad = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    const input = squadInputFromForm(squadForm);
    const submittedSession = squadFormSession.current;
    try {
      if (squadForm.editingId) {
        await api.updateSquad(squadForm.editingId, input);
        showNotice(`已更新 Squad「${input.name}」并提交 Home Repo`);
      } else {
        const squad = await api.createSquad(createSquadInputFromForm(squadForm));
        showNotice(`已创建 Squad「${squad.name}」并提交 Home Repo`);
      }
      // Same guard as Agent saves: never wipe a Squad the user opened while
      // this save was still in flight.
      if (squadFormSession.current === submittedSession) {
        squadFormSession.current += 1;
        setSquadForm({
          ...EMPTY_SQUAD_FORM,
          leader: agents[0]?.id ?? "",
        });
      }
      await load();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setSaving(false);
    }
  };

  const editSquad = (squad: SquadDefinition) => {
    updateSquadForm(() => squadFormFromDefinition(squad));
  };

  const deleteSquad = async (squad: SquadDefinition) => {
    setError(null);
    try {
      await api.deleteSquad(squad.id, squad.revision ?? undefined);
      // Same guard as Agent deletion: never wipe a Squad draft opened while the
      // delete was in flight.
      setSquadForm((current) => {
        if (current.editingId !== squad.id) return current;
        squadFormSession.current += 1;
        return { ...EMPTY_SQUAD_FORM, leader: agents[0]?.id ?? "" };
      });
      showNotice(`已删除 Squad「${squad.name}」`);
      await load();
    } catch (cause) {
      setError(describeError(cause));
    }
  };

  const toggleAgentSkill = (skill: SkillDocument) => {
    updateAgentForm((current) => ({
      ...current,
      skills: toggleDiscoveredSkill(current.skills, skill, skills),
    }));
  };

  const removeAgentSkillReference = (reference: string) => {
    updateAgentForm((current) => ({
      ...current,
      skills: removeSkillReference(current.skills, reference),
    }));
  };

  const toggleSquadMember = (agentId: string) => {
    updateSquadForm((current) => ({
      ...current,
      members: toggleMember(current.members, agentId),
    }));
  };

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col bg-white">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-[#ECECE9] px-6">
        <div className="flex items-center gap-2.5">
          <Users className="h-4 w-4 text-[#1D1D1F]" />
          <h1 className="text-[14px] font-semibold tracking-[-0.01em] text-[#1D1D1F]">
            Squad Studio
          </h1>
          <span className="rounded-md bg-[#F4F4F2] px-2 py-0.5 text-[11px] text-[#515155]">
            {agents.length} Agents · {squads.length} Squads
          </span>
          <span className="rounded-md bg-[#F4F4F2] px-2 py-0.5 text-[11px] text-[#6E6E73]">
            {installedHarnesses.length} Harnesses 已安装
          </span>
        </div>
        <div className="flex items-center gap-2">
          {notice && (
            <span className="rounded-full bg-[#ECFDF5] px-2.5 py-1 text-[11px] text-[#059669]">
              {notice}
            </span>
          )}
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex items-center gap-1 rounded-lg border border-[#E4E4E0] bg-white px-2.5 py-1 text-[11px] font-medium text-[#515155] transition-colors hover:text-[#1D1D1F]"
          >
            <RefreshCw className={cn("h-3 w-3", loading && "animate-spin")} />
            刷新
          </button>
        </div>
      </header>

      {error && (
        <div className="border-b border-[#F5D4D4] bg-[#FEF4F4] px-6 py-2 text-[12px] text-[#B3261E]">
          {error}
        </div>
      )}

      {(agentRefresh.remoteChanged || squadRefresh.remoteChanged) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#FDE68A] bg-[#FFFBEB] px-6 py-2 text-[12px] text-[#92400E]">
          <span>
            远端文档已在你编辑期间被修改。你的草稿与原始 revision 都会保留；保存会得到
            409 document_conflict，而不是覆盖对方的修改。
          </span>
          <button
            type="button"
            onClick={agentRefresh.remoteChanged ? reloadAgent : reloadSquad}
            className="rounded-lg border border-[#92400E] bg-white px-2.5 py-1 text-[11px] font-medium text-[#92400E]"
          >
            载入最新版本
          </button>
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-6 overflow-y-auto bg-[#FAFAFA] p-6 lg:grid-cols-12">
        <div className="space-y-6 lg:col-span-7">
          <section className="rounded-2xl border border-[#E8E8E5] bg-white p-5 shadow-2xs">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2 className="text-[13.5px] font-semibold text-[#1D1D1F]">
                  Reusable Agents
                </h2>
                <p className="text-[11.5px] text-[#86868B]">
                  Leader 与成员都是可复用 Agent；每次保存写入 agents/&lt;id&gt;.md
                  并生成一次原子提交
                </p>
              </div>
              <button
                type="button"
                onClick={() => updateAgentForm(() => EMPTY_AGENT_FORM)}
                className="inline-flex items-center gap-1 rounded-lg border border-[#1D1D1F] bg-[#1D1D1F] px-2.5 py-1 text-[11px] font-medium text-white"
              >
                <Plus className="h-3 w-3" />
                新建 Agent
              </button>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {agents.map((agent) => (
                <div
                  key={agent.id}
                  data-agent-id={agent.id}
                  className={cn(
                    "flex flex-col rounded-xl border p-3 transition-all",
                    agentForm.editingId === agent.id
                      ? "border-[#1D1D1F] bg-[#FBFBFB]"
                      : "border-[#ECECE9] bg-[#FCFCFB]",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[12.5px] font-semibold text-[#1D1D1F]">
                      {agent.name}
                    </span>
                    <span className="shrink-0 rounded bg-[#F2F2F0] px-1.5 py-0.5 font-mono text-[10px] text-[#515155]">
                      {agent.harness}
                    </span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-[11.5px] leading-snug text-[#6E6E73]">
                    {agent.role}
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-[#86868B]">
                    <span>{agent.permissionMode}</span>
                    <span>·</span>
                    <span>{agent.worktreePreference}</span>
                    {agent.model && (
                      <>
                        <span>·</span>
                        <span className="font-mono">{agent.model}</span>
                      </>
                    )}
                    {agent.locked && (
                      <span className="inline-flex items-center gap-0.5 rounded bg-[#F2F2F0] px-1 text-[#515155]">
                        <Lock className="h-2.5 w-2.5" />
                        locked
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-[10px] text-[#9A9AA0]">
                    {agent.skills.length} Skills · {agent.id}
                  </div>
                  <div className="mt-2 flex items-center gap-1">
                    <CardButton onClick={() => editAgent(agent)} icon={<Pencil className="h-3 w-3" />}>
                      编辑
                    </CardButton>
                    <CardButton
                      onClick={() => void duplicateAgent(agent)}
                      icon={<Copy className="h-3 w-3" />}
                    >
                      复制
                    </CardButton>
                    <CardButton
                      onClick={() => void deleteAgent(agent)}
                      icon={<Trash2 className="h-3 w-3" />}
                      danger
                    >
                      删除
                    </CardButton>
                  </div>
                </div>
              ))}
            </div>

            <AgentForm
              form={agentForm}
              setForm={updateAgentForm}
              skills={skills}
              harnesses={harnesses}
              saving={saving}
              onSubmit={saveAgent}
              onToggleSkill={toggleAgentSkill}
              onRemoveSkillReference={removeAgentSkillReference}
            />
          </section>
        </div>

        <div className="space-y-6 lg:col-span-5">
          <section className="rounded-2xl border border-[#E8E8E5] bg-white p-5 shadow-2xs">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2 className="text-[13.5px] font-semibold text-[#1D1D1F]">
                  Reusable Squads
                </h2>
                <p className="text-[11.5px] text-[#86868B]">
                  1 个 Leader + 0..N 成员；零成员即 Solo Squad
                </p>
              </div>
              <button
                type="button"
                onClick={() =>
                  updateSquadForm(() => ({
                    ...EMPTY_SQUAD_FORM,
                    leader: agents[0]?.id ?? "",
                  }))
                }
                className="inline-flex items-center gap-1 rounded-lg border border-[#1D1D1F] bg-[#1D1D1F] px-2.5 py-1 text-[11px] font-medium text-white"
              >
                <Plus className="h-3 w-3" />
                新建 Squad
              </button>
            </div>

            <div className="space-y-2">
              {squads.map((squad) => (
                <div
                  key={squad.id}
                  data-squad-id={squad.id}
                  className={cn(
                    "rounded-xl border p-3 transition-all",
                    squadForm.editingId === squad.id
                      ? "border-[#1D1D1F] bg-[#FBFBFB]"
                      : "border-[#ECECE9] bg-[#FCFCFB]",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[12.5px] font-semibold text-[#1D1D1F]">
                      {squad.name}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded bg-[#F2F2F0] px-1.5 py-0.5 text-[10px] text-[#515155]">
                      <Users className="h-2.5 w-2.5" />
                      {squad.members.length}
                    </span>
                  </div>
                  <div className="mt-1 truncate text-[11px] text-[#6E6E73]">
                    Leader {agentName(agents, squad.leader)}
                    {squad.members.length > 0
                      ? ` · ${squad.members.map((id) => agentName(agents, id)).join(", ")}`
                      : " · Solo"}
                  </div>
                  <div className="mt-2 flex items-center gap-1">
                    <CardButton onClick={() => editSquad(squad)} icon={<Pencil className="h-3 w-3" />}>
                      编辑
                    </CardButton>
                    <CardButton
                      onClick={() => void deleteSquad(squad)}
                      icon={<Trash2 className="h-3 w-3" />}
                      danger
                    >
                      删除
                    </CardButton>
                  </div>
                </div>
              ))}
              {squads.length === 0 && (
                <p className="rounded-xl border border-dashed border-[#E4E4E0] p-3 text-[11.5px] text-[#86868B]">
                  还没有 Squad。
                </p>
              )}
            </div>

            <SquadForm
              form={squadForm}
              setForm={updateSquadForm}
              agents={agents}
              saving={saving}
              onSubmit={saveSquad}
              onToggleMember={toggleSquadMember}
            />
          </section>
        </div>
      </div>
    </main>
  );
}

export function AgentForm({
  form,
  setForm,
  skills,
  harnesses,
  saving,
  onSubmit,
  onToggleSkill,
  onRemoveSkillReference = () => {},
}: {
  form: AgentFormState;
  setForm: (updater: (current: AgentFormState) => AgentFormState) => void;
  skills: SkillDocument[];
  harnesses: HarnessDescriptor[];
  saving: boolean;
  onSubmit: (event: React.FormEvent) => void;
  onToggleSkill: (skill: SkillDocument) => void;
  onRemoveSkillReference?: (reference: string) => void;
}) {
  const argsError = agentFormArgsError(form);
  return (
    <form
      onSubmit={onSubmit}
      data-agent-form
      className="mt-4 space-y-3 border-t border-[#ECECE9] pt-4"
    >
      <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[#1D1D1F]">
        <UserRound className="h-3.5 w-3.5" />
        {form.editingId ? `编辑 Agent · ${form.editingId}` : "创建 Agent"}
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Field label="Name">
          <input
            required
            value={form.name}
            onChange={(event) =>
              setForm((current) => ({ ...current, name: event.target.value }))
            }
            className={inputClass}
            placeholder="Review Agent"
          />
        </Field>
        <Field label="Role">
          <input
            required
            value={form.role}
            onChange={(event) =>
              setForm((current) => ({ ...current, role: event.target.value }))
            }
            className={inputClass}
            placeholder="Reviews diffs for correctness"
          />
        </Field>
        <Field label="Harness">
          <select
            value={form.harness}
            onChange={(event) =>
              setForm((current) => ({
                ...current,
                harness: event.target.value as HarnessId,
              }))
            }
            className={inputClass}
          >
            {harnesses.map((harness) => (
              <option key={harness.id} value={harness.id}>
                {harness.name}
                {harness.installed ? "" : " (未安装)"}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Model（可选）">
          <input
            value={form.model}
            onChange={(event) =>
              setForm((current) => ({ ...current, model: event.target.value }))
            }
            className={inputClass}
            placeholder="claude-sonnet"
          />
        </Field>
        <ArgumentEditor
          args={form.args}
          onChange={(args) => setForm((current) => ({ ...current, args }))}
        />
        <div className="sm:col-span-2 space-y-1">
          <span className="block text-[10.5px] leading-snug text-[#86868B]">
            {form.harness} 允许的调优参数：
            {harnessTuningFlags(form.harness).length > 0
              ? harnessTuningFlags(form.harness).join("、")
              : "（无，任何参数都会被拒绝）"}
            。其它任何 flag（沙箱、权限、MCP、hooks、扩展、位置参数）都会被拒绝。
          </span>
          {argsError && (
            <span
              role="alert"
              className="block text-[10.5px] font-medium text-[#B3261E]"
            >
              参数不合法：{argsError}（保存时 Daemon 会以 400 拒绝，绝不会静默丢弃）
            </span>
          )}
        </div>
        <Field label="Permission Mode">
          <select
            value={form.permissionMode}
            onChange={(event) =>
              setForm((current) =>
                applyPermissionMode(
                  current,
                  event.target.value as AgentPermissionMode,
                ),
              )
            }
            className={inputClass}
          >
            <option value="read-only">read-only</option>
            <option value="workspace-write">workspace-write</option>
          </select>
        </Field>
        <Field label="Worktree Preference">
          <select
            value={form.worktreePreference}
            onChange={(event) =>
              setForm((current) => ({
                ...current,
                worktreePreference: event.target.value as AgentWorktreePreference,
              }))
            }
            className={inputClass}
          >
            {worktreePreferenceOptions(form.permissionMode).map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
          <span className="block pt-1 text-[10.5px] leading-snug text-[#86868B]">
            {form.permissionMode === "workspace-write"
              ? "workspace-write Agent 只能在 Daemon 托管的 worktree 内写入（ADR-0007），因此不提供 never。"
              : "read-only Agent 可选 always，让 Daemon 也为它准备隔离 worktree。"}
          </span>
        </Field>
        <Field label="Locked">
          <label className="flex h-8 items-center gap-2 text-[12px] text-[#515155]">
            <input
              type="checkbox"
              checked={form.locked}
              onChange={(event) =>
                setForm((current) => ({ ...current, locked: event.target.checked }))
              }
            />
            锁为铁律（自主 RSI 不修改）
          </label>
        </Field>
      </div>

      <Field label="Attached Skills">
        <div className="flex flex-wrap gap-1.5">
          {skills.map((skill) => {
            // Legacy bindings may name the Skill by document id or by the
            // folder/file stem instead of its declared name; all three resolve
            // to the same Skill in the Daemon, so all three show as attached.
            const selected = skillIsAttached(form.skills, skill, skills);
            return (
              <button
                key={skill.id}
                type="button"
                aria-pressed={selected}
                title={`${skill.origin}${skill.overridesExternal ? ` · 覆盖 ${skill.overriddenExternalPaths.length} 个外部同名` : ""}`}
                onClick={() => onToggleSkill(skill)}
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] transition-colors",
                  selected
                    ? "border-[#1D1D1F] bg-[#1D1D1F] text-white"
                    : "border-[#E4E4E0] bg-white text-[#515155] hover:text-[#1D1D1F]",
                )}
              >
                <span className="font-mono">/{skill.name}</span>
                {skill.origin === "external-readonly" && (
                  <Lock className="h-2.5 w-2.5 opacity-70" />
                )}
                {skill.overridesExternal && (
                  <span
                    className={cn(
                      "rounded px-1 text-[9px]",
                      selected ? "bg-white/20" : "bg-[#FEF3C7] text-[#92400E]",
                    )}
                  >
                    override
                  </span>
                )}
              </button>
            );
          })}
          {skills.length === 0 && (
            <span className="text-[11px] text-[#9A9AA0]">尚未发现 Skills</span>
          )}
          {unmatchedSkillReferences(form.skills, skills).map((reference) => (
            <span
              key={`unmatched-${reference}`}
              className="inline-flex items-center gap-1 rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-2 py-0.5 font-mono text-[10.5px] text-[#92400E]"
              title="这个引用没有匹配到任何已发现的 Skill（可能是手工写入的旧引用）"
            >
              {reference}
              <button
                type="button"
                aria-label={`移除未匹配的 Skill 引用 ${reference}`}
                onClick={() => onRemoveSkillReference(reference)}
                className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full hover:bg-[#FDE68A]"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          ))}
        </div>
      </Field>

      <Field label="Instructions（Markdown）">
        <textarea
          required
          rows={5}
          value={form.instructions}
          onChange={(event) =>
            setForm((current) => ({ ...current, instructions: event.target.value }))
          }
          className={cn(inputClass, "h-auto resize-y font-mono text-[11.5px]")}
          placeholder="You review code against the objective…"
        />
      </Field>

      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => setForm(() => EMPTY_AGENT_FORM)}
          className="rounded-lg border border-[#E4E4E0] bg-white px-3 py-1 text-[11.5px] font-medium text-[#515155]"
        >
          重置
        </button>
        <button
          type="submit"
          disabled={saving}
          className="rounded-lg border border-[#1D1D1F] bg-[#1D1D1F] px-3 py-1 text-[11.5px] font-medium text-white disabled:opacity-50"
        >
          {saving ? "保存中…" : form.editingId ? "保存修改" : "创建 Agent"}
        </button>
      </div>
    </form>
  );
}

export function SquadForm({
  form,
  setForm,
  agents,
  saving,
  onSubmit,
  onToggleMember,
}: {
  form: SquadFormState;
  setForm: (updater: (current: SquadFormState) => SquadFormState) => void;
  agents: AgentDefinition[];
  saving: boolean;
  onSubmit: (event: React.FormEvent) => void;
  onToggleMember: (agentId: string) => void;
}) {
  const memberCandidates = agents.filter((agent) => agent.id !== form.leader);
  return (
    <form
      onSubmit={onSubmit}
      data-squad-form
      className="mt-4 space-y-3 border-t border-[#ECECE9] pt-4"
    >
      <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[#1D1D1F]">
        <Users className="h-3.5 w-3.5" />
        {form.editingId ? `编辑 Squad · ${form.editingId}` : "创建 Squad"}
      </div>

      <Field label="Name">
        <input
          required
          value={form.name}
          onChange={(event) =>
            setForm((current) => ({ ...current, name: event.target.value }))
          }
          className={inputClass}
          placeholder="Review Squad"
        />
      </Field>

      <Field label="Leader">
        <select
          required
          value={form.leader}
          onChange={(event) =>
            setForm((current) => ({
              ...current,
              leader: event.target.value,
              members: current.members.filter((id) => id !== event.target.value),
            }))
          }
          className={inputClass}
        >
          <option value="" disabled>
            选择 Leader
          </option>
          {agents.map((agent) => (
            <option key={agent.id} value={agent.id}>
              {agent.name} ({agent.id})
            </option>
          ))}
        </select>
      </Field>

      <Field label="Subordinate Members（0..N）">
        <div className="flex flex-wrap gap-1.5">
          {memberCandidates.map((agent) => {
            const selected = form.members.includes(agent.id);
            return (
              <button
                key={agent.id}
                type="button"
                aria-pressed={selected}
                onClick={() => onToggleMember(agent.id)}
                className={cn(
                  "rounded-full border px-2 py-0.5 text-[10.5px] transition-colors",
                  selected
                    ? "border-[#1D1D1F] bg-[#1D1D1F] text-white"
                    : "border-[#E4E4E0] bg-white text-[#515155] hover:text-[#1D1D1F]",
                )}
              >
                {agent.name}
              </button>
            );
          })}
          {memberCandidates.length === 0 && (
            <span className="text-[11px] text-[#9A9AA0]">
              没有可选成员：零成员即为 Solo Squad
            </span>
          )}
        </div>
      </Field>

      <Field label="Description">
        <textarea
          rows={3}
          value={form.description}
          onChange={(event) =>
            setForm((current) => ({ ...current, description: event.target.value }))
          }
          className={cn(inputClass, "h-auto resize-y")}
          placeholder="A review-focused Squad."
        />
      </Field>

      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={() =>
            setForm(() => ({ ...EMPTY_SQUAD_FORM, leader: agents[0]?.id ?? "" }))
          }
          className="rounded-lg border border-[#E4E4E0] bg-white px-3 py-1 text-[11.5px] font-medium text-[#515155]"
        >
          重置
        </button>
        <button
          type="submit"
          disabled={saving}
          className="rounded-lg border border-[#1D1D1F] bg-[#1D1D1F] px-3 py-1 text-[11.5px] font-medium text-white disabled:opacity-50"
        >
          {saving ? "保存中…" : form.editingId ? "保存修改" : "创建 Squad"}
        </button>
      </div>
    </form>
  );
}

/**
 * One input per argument. A single argument may contain spaces (for example a
 * prompt fragment), and unrelated edits can never re-split or re-join another
 * row's value.
 */
export function ArgumentEditor({
  args,
  onChange,
}: {
  args: string[];
  onChange: (args: string[]) => void;
}) {
  return (
    <div className="sm:col-span-2">
      <div className="block space-y-1">
        <span className="text-[10.5px] font-medium tracking-wide text-[#86868B] uppercase">
          Args（逐条编辑，保留参数内空格）
        </span>
        <div className="space-y-1.5">
          {args.map((argument, index) => (
            <div key={index} className="flex items-center gap-1.5">
              <input
                value={argument}
                onChange={(event) =>
                  onChange(updateArgument(args, index, event.target.value))
                }
                className={cn(inputClass, "font-mono")}
                placeholder={index === 0 ? "--fast" : "--flag value"}
                aria-label={`Argument ${index + 1}`}
              />
              <button
                type="button"
                onClick={() => onChange(removeArgument(args, index))}
                aria-label={`Remove argument ${index + 1}`}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#E4E4E0] bg-white text-[#86868B] transition-colors hover:text-[#B3261E]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => onChange(addArgument(args))}
            className="inline-flex items-center gap-1 rounded-lg border border-[#E4E4E0] bg-white px-2 py-1 text-[11px] font-medium text-[#515155]"
          >
            <Plus className="h-3 w-3" />
            添加参数
          </button>
          {args.length === 0 && (
            <span className="pl-1 text-[10.5px] text-[#9A9AA0]">
              当前没有额外参数；每个参数单独一行，空格原样保留。
            </span>
          )}
          {args.some((argument) => argument.trim().length === 0) && (
            <span className="block pl-1 text-[10.5px] text-[#B3261E]">
              存在空参数：它不会被悄悄丢弃；请填写完整或删除该行，否则保存会被 Daemon 拒绝。
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

const inputClass =
  "h-8 w-full rounded-lg border border-[#E4E4E0] bg-white px-2.5 text-[12px] text-[#1D1D1F] outline-none focus:border-[#1D1D1F]";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-[10.5px] font-medium tracking-wide text-[#86868B] uppercase">
        {label}
      </span>
      {children}
    </label>
  );
}

function CardButton({
  onClick,
  icon,
  children,
  danger,
}: {
  onClick: () => void;
  icon: React.ReactNode;
  children: React.ReactNode;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium transition-colors",
        danger
          ? "border-[#F5D4D4] bg-white text-[#B3261E] hover:bg-[#FEF4F4]"
          : "border-[#E4E4E0] bg-white text-[#515155] hover:text-[#1D1D1F]",
      )}
    >
      {icon}
      {children}
    </button>
  );
}

function agentName(agents: AgentDefinition[], agentId: string): string {
  return agents.find((agent) => agent.id === agentId)?.name ?? agentId;
}

export function describeError(cause: unknown): string {
  if (cause instanceof KuroApiError) {
    if (cause.code === "document_conflict") {
      return "该文档在你读取之后已被修改（revision 过期）。请刷新后重新编辑，未发送任何写入。";
    }
    if (cause.code === "document_dirty") {
      return "该文档在磁盘上有未提交的修改（或尚未提交到 Git）；请先提交或撤销这些修改，再重试。";
    }
    const issues = cause.issues
      .map((issue) => `${issue.path}: ${issue.message}`)
      .join("; ");
    return `${cause.code} (${cause.status}): ${cause.message}${issues ? ` — ${issues}` : ""}`;
  }
  return cause instanceof Error ? cause.message : String(cause);
}
