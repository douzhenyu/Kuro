import { useEffect, useRef, useState } from "react";
import { ArrowUp, Loader2, Rocket, X } from "lucide-react";
import type { IntakeSessionV2Record, LaunchProposal, LaunchTeamMember, PatchLaunchProposalInput } from "@kuro/core";
import { cn } from "../lib/cn";
import type { HarnessId, KuroApiClient } from "../lib/api";
import { addMember, criteriaFromText, removeMember, replaceMember, textFromCriteria } from "../lib/missionState";

const HARNESSES: HarnessId[] = ["claude", "codex", "opencode", "pi"];
const PERMISSIONS = ["read-only", "docs-write", "workspace-write"] as const;

interface IntakeViewProps {
  api: KuroApiClient;
  intakeId: string | null;
  onCreated: (intake: IntakeSessionV2Record) => void;
  onLaunched: (missionId: string) => void;
}

/**
 * Stage A of the idea-first loop (`brain-v2.md` §4.2): the human talks to ONE
 * read-only Main Agent until an editable startup card exists, edits the card by
 * hand, and only then approves it. Nothing is created before that approval.
 */
export function IntakeView({ api, intakeId, onCreated, onLaunched }: IntakeViewProps) {
  const [intake, setIntake] = useState<IntakeSessionV2Record | null>(null);
  const [idea, setIdea] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (intakeId === null) return void setIntake(null);
    let live = true;
    void api.getIntake(intakeId).then((next) => { if (live) setIntake(next); }, (cause) => { if (live) setError(message(cause)); });
    return () => void (live = false);
  }, [api, intakeId]);
  useEffect(() => { scroll.current?.scrollTo({ top: scroll.current.scrollHeight }); }, [intake?.messages.length]);

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true); setError(null);
    try { await action(); } catch (cause) { setError(message(cause)); } finally { setBusy(false); }
  };
  const start = () => void run(async () => {
    const created = await api.startIntake(idea.trim());
    setIdea(""); setIntake(created); onCreated(created);
  });
  const send = () => void run(async () => {
    if (intake === null || draft.trim().length === 0) return;
    setDraft(""); setIntake(await api.sendIntakeMessage(intake.id, draft.trim()));
  });
  const patch = (next: PatchLaunchProposalInput) => void run(async () => {
    if (intake !== null) setIntake(await api.patchIntakeProposal(intake.id, next));
  });
  const launch = () => void run(async () => {
    if (intake === null) return;
    const { mission } = await api.confirmIntakeLaunch(intake.id);
    setIntake(await api.getIntake(intake.id));
    onLaunched(mission.id);
  });

  if (intake === null) {
    if (intakeId !== null) return <div className="flex h-full items-center justify-center text-[12px] text-[#9A9AA0]">{error ?? "正在加载孵化会话…"}</div>;
    return (
      <div className="flex h-full items-center justify-center px-6">
        <div className="w-full max-w-[560px]">
          <h1 className="text-[22px] font-semibold tracking-[-0.02em]">从一个想法开始</h1>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-[#6E6E73]">
            和主 Agent 聊聊你想做什么。它只会澄清需求、评估难度并给出可编辑的启动提案 —— 不会在你确认前创建任何东西。
          </p>
          <textarea
            autoFocus value={idea} rows={5} onChange={(event) => setIdea(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) start(); }}
            placeholder="例如：给 Kuro 加一个健康检查端点，并补上回归测试…"
            className="mt-4 w-full resize-none rounded-xl border border-[#E4E4E0] bg-white p-3 text-[13px] leading-relaxed outline-none placeholder-[#9A9AA0] focus:border-[#B8B8B3]"
          />
          {error !== null && <p className="mt-2 text-[11.5px] text-[#B91C1C]">{error}</p>}
          <button disabled={busy || idea.trim().length === 0} onClick={start}
            className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[#1D1D1F] px-3.5 py-2 text-[12.5px] font-medium text-white disabled:opacity-40">
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Rocket className="h-3.5 w-3.5" />}
            开始孵化（⌘↵）
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-[#EAEAE7] px-5">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold">主 Agent 孵化</span>
          <span className="rounded-full bg-[#F1F1EE] px-2 py-0.5 text-[10px] text-[#6E6E73]">阶段 1 / 2</span>
        </div>
        <span className="text-[10.5px] text-[#9A9AA0]">{STATUS[intake.status]}</span>
      </header>

      <div ref={scroll} className="flex-1 overflow-y-auto px-5 py-4">
        <div className="mx-auto max-w-[760px] space-y-3">
          {intake.messages.map((entry, index) => (
            <div key={`${entry.createdAt}-${index}`} className={cn("flex", entry.role === "user" ? "justify-end" : "justify-start")}>
              <div className={cn("max-w-[85%] whitespace-pre-wrap rounded-2xl px-3.5 py-2 text-[12.5px] leading-relaxed",
                entry.role === "user" ? "bg-[#1D1D1F] text-white" : "bg-[#F4F4F1] text-[#1D1D1F]")}>
                {entry.content}
              </div>
            </div>
          ))}
          {intake.proposal !== null && (
            <ProposalCard key={intake.id} proposal={intake.proposal} busy={busy} launched={intake.launchedMissionId !== null}
              onPatch={patch} onLaunch={launch} />
          )}
          {busy && <p className="flex items-center gap-1.5 text-[11px] text-[#86868B]"><Loader2 className="h-3 w-3 animate-spin" /> 主 Agent 思考中…</p>}
        </div>
      </div>

      <footer className="shrink-0 border-t border-[#EAEAE7] px-5 py-3">
        <div className="mx-auto max-w-[760px]">
          {error !== null && <p className="mb-1.5 text-[11.5px] text-[#B91C1C]">{error}</p>}
          <div className="flex items-end gap-2 rounded-xl border border-[#E4E4E0] bg-white p-1.5 focus-within:border-[#B8B8B3]">
            <textarea value={draft} rows={1} onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); send(); } }}
              placeholder="继续对话（可让主 Agent 调整方案），Enter 发送"
              className="max-h-40 min-h-[30px] flex-1 resize-none bg-transparent px-1.5 py-1 text-[12.5px] leading-relaxed outline-none placeholder-[#9A9AA0]" />
            <button disabled={busy || draft.trim().length === 0} onClick={send} title="发送"
              className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#1D1D1F] text-white disabled:opacity-30">
              <ArrowUp className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}

const STATUS: Record<IntakeSessionV2Record["status"], string> = {
  clarifying: "澄清需求中", proposed: "提案待确认", launched: "已启动 Mission", cancelled: "已取消",
};

/** The editable startup card: every byte here is human-owned before launch. */
function ProposalCard({ proposal, busy, launched, onPatch, onLaunch }: {
  proposal: LaunchProposal; busy: boolean; launched: boolean;
  onPatch: (patch: PatchLaunchProposalInput) => void; onLaunch: () => void;
}) {
  const squad = proposal.mode === "squad";
  const memberPatch = (members: LaunchTeamMember[]) => onPatch({ teamDraft: { members } });
  const leaderPatch = (patch: Partial<LaunchTeamMember>) => onPatch({ teamDraft: { leader: { ...proposal.teamDraft.leader, ...patch } } });

  return (
    <section className="rounded-2xl border border-[#E4E4E0] bg-white p-4 shadow-[0_1px_3px_rgba(0,0,0,0.04)]">
      <header className="flex items-center justify-between">
        <h2 className="text-[13px] font-semibold">启动提案</h2>
        <div className="flex rounded-lg border border-[#E4E4E0] p-0.5">
          {(["solo", "squad"] as const).map((mode) => (
            <button key={mode} disabled={busy || launched} onClick={() => onPatch({ mode })}
              className={cn("rounded-md px-2.5 py-1 text-[11.5px] font-medium",
                proposal.mode === mode ? "bg-[#1D1D1F] text-white" : "text-[#6E6E73] hover:bg-[#F4F4F1]")}>
              {mode === "solo" ? "Solo 单智能体" : "Squad 小队"}
            </button>
          ))}
        </div>
      </header>

      <div className="mt-3 space-y-2.5">
        <Field label="工作区路径">
          <input key={proposal.workspace} defaultValue={proposal.workspace} disabled={busy || launched}
            onBlur={(event) => { const workspace = event.target.value.trim(); if (workspace.length > 0 && workspace !== proposal.workspace) onPatch({ workspace }); }}
            className={inputClass} />
        </Field>
        <Field label="目标（冻结）">
          <textarea key={proposal.brief.goal} defaultValue={proposal.brief.goal} rows={2} disabled={busy || launched}
            onBlur={(event) => { const goal = event.target.value.trim(); if (goal.length > 0 && goal !== proposal.brief.goal) onPatch({ brief: { goal } }); }}
            className={cn(inputClass, "resize-none")} />
        </Field>
        <Field label="验收标准（每行一条，冻结）">
          <textarea key={textFromCriteria(proposal.brief.acceptanceCriteria)} defaultValue={textFromCriteria(proposal.brief.acceptanceCriteria)} rows={3} disabled={busy || launched}
            onBlur={(event) => { const criteria = criteriaFromText(event.target.value);
              if (textFromCriteria(criteria) !== textFromCriteria(proposal.brief.acceptanceCriteria)) onPatch({ brief: { acceptanceCriteria: criteria } });
            }}
            className={cn(inputClass, "resize-none")} />
        </Field>

        <div className="rounded-xl bg-[#FAFAF8] p-2.5">
          <p className="mb-1.5 text-[11px] font-medium text-[#6E6E73]">{squad ? "领队（人类唯一对话窗口 · 只读调度）" : "执行者（Solo）"}</p>
          <MemberRow member={proposal.teamDraft.leader} busy={busy || launched} onChange={leaderPatch} />
        </div>

        {squad && (
          <div className="rounded-xl bg-[#FAFAF8] p-2.5">
            <div className="mb-1.5 flex items-center justify-between">
              <p className="text-[11px] font-medium text-[#6E6E73]">成员（彼此不聊天，产出折叠在抽屉）</p>
              <button disabled={busy || launched} onClick={() => memberPatch(addMember(proposal.teamDraft.members))}
                className="rounded-md border border-[#E4E4E0] bg-white px-1.5 py-0.5 text-[10.5px] text-[#515155] hover:bg-[#F4F4F1]">
                + 添加成员
              </button>
            </div>
            <div className="space-y-1.5">
              {proposal.teamDraft.members.map((member, index) => (
                <div key={`${member.name}-${index}`} className="flex items-start gap-1.5">
                  <div className="flex-1"><MemberRow member={member} busy={busy || launched} onChange={(patch) => memberPatch(replaceMember(proposal.teamDraft.members, index, patch))} /></div>
                  <button disabled={busy || launched} title="移除成员" onClick={() => memberPatch(removeMember(proposal.teamDraft.members, index))}
                    className="mt-1.5 flex h-6 w-6 items-center justify-center rounded-md text-[#9A9AA0] hover:bg-[#FDF0F0] hover:text-[#B91C1C]">
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
              {proposal.teamDraft.members.length === 0 && <p className="px-1 text-[11px] text-[#9A9AA0]">还没有成员。</p>}
            </div>
          </div>
        )}
      </div>

      <footer className="mt-3.5 flex items-center justify-between border-t border-[#F0F0ED] pt-3">
        <span className="text-[10.5px] text-[#9A9AA0]">
          {launched ? "已创建 Mission，可在左侧继续。" : "确认后才会创建工作区 / Worktree 并冻结 MissionBrief。"}
        </span>
        <button disabled={busy || launched} onClick={onLaunch}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[#1D1D1F] px-3.5 py-1.5 text-[12px] font-medium text-white disabled:opacity-40">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Rocket className="h-3.5 w-3.5" />}
          确认创建工作区并启动
        </button>
      </footer>
    </section>
  );
}

function MemberRow({ member, busy, onChange }: {
  member: LaunchTeamMember; busy: boolean; onChange: (patch: Partial<LaunchTeamMember>) => void;
}) {
  return (
    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-[1.1fr_1.1fr_0.9fr_0.9fr_1fr]">
      <input key={member.name} defaultValue={member.name} disabled={busy} aria-label="名字" className={inputClass}
        onBlur={(event) => { const name = event.target.value.trim(); if (name.length > 0 && name !== member.name) onChange({ name }); }} />
      <input key={member.role} defaultValue={member.role} disabled={busy} aria-label="角色" placeholder="角色" className={inputClass}
        onBlur={(event) => { const role = event.target.value.trim(); if (role !== member.role) onChange({ role }); }} />
      <select value={member.harness} disabled={busy} aria-label="运行时" className={inputClass}
        onChange={(event) => onChange({ harness: event.target.value as HarnessId })}>
        {HARNESSES.map((harness) => <option key={harness} value={harness}>{harness}</option>)}
      </select>
      <input key={member.model ?? ""} defaultValue={member.model ?? ""} disabled={busy} aria-label="模型" placeholder="模型（可选）" className={inputClass}
        onBlur={(event) => { const model = event.target.value.trim(); if (model !== (member.model ?? "")) onChange(model.length > 0 ? { model } : { model: undefined }); }} />
      <select value={member.permissionMode} disabled={busy} aria-label="权限" className={inputClass}
        onChange={(event) => onChange({ permissionMode: event.target.value as LaunchTeamMember["permissionMode"] })}>
        {PERMISSIONS.map((mode) => <option key={mode} value={mode}>{mode}</option>)}
      </select>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-[11px] font-medium text-[#6E6E73]">{label}</span>
      {children}
    </label>
  );
}

const inputClass = "w-full rounded-lg border border-[#E4E4E0] bg-white px-2 py-1.5 text-[11.5px] text-[#1D1D1F] outline-none placeholder-[#9A9AA0] focus:border-[#B8B8B3] disabled:bg-[#FAFAF8]";

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
