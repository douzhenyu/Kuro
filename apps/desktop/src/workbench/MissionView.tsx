import { useCallback, useEffect, useRef, useState } from "react";
import { Bookmark, Check, ChevronDown, ChevronRight, GitBranch, GitMerge, GitPullRequest, Loader2, Send, X } from "lucide-react";
import { slugifyDocumentId, type MissionBriefV2, type MissionV2Record } from "@kuro/core";
import { cn } from "../lib/cn";
import { KuroApiError, type AcceptStrategy, type KuroApiClient, type MissionDetailView, type PermissionRequestView } from "../lib/api";
import { MISSION_STATE_LABEL, canAccept, stateDotClass } from "../lib/missionState";

interface MissionViewProps {
  api: KuroApiClient;
  missionId: string;
  onChanged: () => void;
  onUnlockControl: () => void;
}

const ACCEPT: Array<{ strategy: AcceptStrategy; label: string; icon: React.ReactNode }> = [
  { strategy: "merge", label: "合并到主分支", icon: <GitMerge className="h-3.5 w-3.5" /> },
  { strategy: "keep_branch", label: "保留分支", icon: <GitBranch className="h-3.5 w-3.5" /> },
  { strategy: "pr_handoff", label: "提 PR", icon: <GitPullRequest className="h-3.5 w-3.5" /> },
];

/**
 * Stage B of the idea-first loop (`brain-v2.md` §4.2): the human sees ONE quiet
 * conversation with the Leader (or the Solo Agent). Specialists never chat with
 * the human; their state and artifacts fold into a drawer. Authorization and the
 * delivery boundary are the only things allowed to interrupt.
 */
export function MissionView({ api, missionId, onChanged, onUnlockControl }: MissionViewProps) {
  const [detail, setDetail] = useState<MissionDetailView | null>(null);
  const [permissions, setPermissions] = useState<PermissionRequestView[]>([]);
  const [drawer, setDrawer] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [squadName, setSquadName] = useState<string | null>(null);
  const scroll = useRef<HTMLDivElement>(null);

  const load = useCallback(async (): Promise<void> => {
    const [next, pending] = await Promise.all([api.getMission(missionId), api.listPendingPermissions(missionId)]);
    setDetail(next); setPermissions(pending);
  }, [api, missionId]);

  useEffect(() => {
    void load().catch((cause) => setError(message(cause)));
    let timer: ReturnType<typeof setTimeout> | null = null;
    const dispose = api.subscribeMissionEvents(missionId, {
      onEvent: () => {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => { void load().catch(() => undefined); }, 200);
      },
    });
    return () => { if (timer !== null) clearTimeout(timer); dispose(); };
  }, [api, missionId, load]);

  useEffect(() => { scroll.current?.scrollTo({ top: scroll.current.scrollHeight }); }, [detail?.messages.length]);

  const act = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true); setError(null);
    try { await action(); await load(); onChanged(); }
    catch (cause) {
      if (cause instanceof KuroApiError && cause.status === 401) onUnlockControl();
      setError(message(cause));
    } finally { setBusy(false); }
  };
  const send = () => void act(async () => {
    if (draft.trim().length === 0) return;
    const message = draft.trim();
    setDraft("");
    await api.sendMissionMessage(missionId, message);
  });
  const decide = (request: PermissionRequestView, decision: "allow" | "deny") =>
    void act(async () => { await api.decidePermission(request.id, decision); });
  const accept = (strategy: AcceptStrategy) => void act(async () => { await api.acceptMission(missionId, strategy); });
  const cancel = () => void act(async () => { await api.cancelMission(missionId); });
  const saveSquad = () => void act(async () => {
    if (squadName === null || squadName.trim().length === 0) return;
    const ids = (detail?.mission.team ?? []).map((member) => slugifyDocumentId(member.name));
    const [leader = "leader", ...members] = [...new Set(ids)];
    await api.saveSquadBlueprint({
      name: squadName.trim(), leader, members: members.filter((id) => id !== leader),
      description: detail?.brief?.goal ?? "已验收任务的可复用小队配置",
    });
    setSquadName(null);
  });

  if (detail === null) {
    return (
      <div className="flex h-full items-center justify-center text-[12px] text-[#9A9AA0]">
        {error ?? "正在加载 Mission…"}
      </div>
    );
  }
  const { mission, brief, tasks, messages } = detail;
  const live = mission.state === "running" || mission.state === "waiting";

  return (
    <div className="flex h-full flex-col">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[#EAEAE7] px-4">
        <div className="flex min-w-0 items-center gap-2">
          <span className={cn("h-2 w-2 shrink-0 rounded-full", stateDotClass(mission.state))} />
          <span className="truncate text-[13px] font-semibold">{brief?.goal ?? mission.id}</span>
          <span className="shrink-0 rounded-full bg-[#F1F1EE] px-2 py-0.5 text-[10px] text-[#6E6E73]">
            {MISSION_STATE_LABEL[mission.state]}{mission.waitingReason === "input" ? " · 待回答" : ""}
          </span>
          <span className="hidden items-center gap-1 truncate font-mono text-[10px] text-[#86868B] sm:flex">
            <GitBranch className="h-3 w-3" />{mission.branch ?? "—"}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {live && (
            <button disabled={busy} onClick={cancel}
              className="rounded-md border border-[#E4E4E0] bg-white px-2 py-1 text-[11px] text-[#B91C1C] hover:bg-[#FDF5F5]">
              取消
            </button>
          )}
          <button onClick={() => setDrawer((open) => !open)}
            className="flex items-center gap-1 rounded-md border border-[#E4E4E0] bg-white px-2 py-1 text-[11px] text-[#515155] hover:bg-[#F4F4F2]">
            成员 · {tasks.length} {drawer ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div ref={scroll} className="flex-1 overflow-y-auto px-5 py-4">
            <div className="mx-auto max-w-[760px] space-y-3">
              {messages.length === 0 && <p className="text-[12px] text-[#9A9AA0]">领队正在准备第一轮工作…</p>}
              {messages.map((entry, index) => (
                <div key={`${entry.createdAt}-${index}`} className={cn("flex", entry.role === "user" ? "justify-end" : "justify-start")}>
                  <div className={cn("max-w-[85%] whitespace-pre-wrap rounded-2xl px-3.5 py-2 text-[12.5px] leading-relaxed",
                    entry.role === "user" ? "bg-[#1D1D1F] text-white" : "bg-[#F4F4F1] text-[#1D1D1F]")}>
                    {entry.content}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="shrink-0 space-y-2 border-t border-[#EAEAE7] px-5 py-3">
            {permissions.map((request) => (
              <div key={request.id} className="mx-auto flex max-w-[760px] flex-wrap items-center gap-2 rounded-xl border border-[#F3D9D9] bg-[#FDF5F5] px-2.5 py-2">
                <span className="text-[11px] font-medium text-[#B91C1C]">{request.agentId} 请求授权 · {request.kind}</span>
                <code className="min-w-0 flex-1 truncate rounded bg-white px-1.5 py-0.5 font-mono text-[10.5px] text-[#515155]">{request.action}</code>
                <span className="text-[10.5px] text-[#A55]">{request.reason}</span>
                <button disabled={busy} onClick={() => decide(request, "allow")}
                  className="flex items-center gap-1 rounded-md bg-[#1D1D1F] px-2 py-1 text-[10.5px] text-white disabled:opacity-40">
                  <Check className="h-3 w-3" />允许
                </button>
                <button disabled={busy} onClick={() => decide(request, "deny")}
                  className="flex items-center gap-1 rounded-md border border-[#E4E4E0] bg-white px-2 py-1 text-[10.5px] text-[#515155] disabled:opacity-40">
                  <X className="h-3 w-3" />拒绝
                </button>
              </div>
            ))}

            {canAccept(mission) && (
              <div className="mx-auto max-w-[760px] rounded-xl border border-[#CFEAD8] bg-[#F4FBF6] p-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 text-[11px] font-medium text-[#0B6B3A]">交付已完成，选择落地方式：</span>
                  {ACCEPT.map((option) => (
                    <button key={option.strategy} disabled={busy} onClick={() => accept(option.strategy)}
                      className="flex items-center gap-1 rounded-md bg-[#1D1D1F] px-2 py-1 text-[10.5px] text-white disabled:opacity-40">
                      {option.icon}{option.label}
                    </button>
                  ))}
                  {mission.mode === "squad" && (
                    <button disabled={busy} onClick={() => setSquadName(brief?.goal.slice(0, 24) ?? "delivery-squad")}
                      className="ml-auto flex items-center gap-1 rounded-md border border-[#B9DFC7] bg-white px-2 py-1 text-[10.5px] text-[#0B6B3A] disabled:opacity-40">
                      <Bookmark className="h-3 w-3" />保存为小队蓝图
                    </button>
                  )}
                </div>
                {squadName !== null && (
                  <div className="mt-2 flex items-center gap-1.5">
                    <input autoFocus value={squadName} onChange={(event) => setSquadName(event.target.value)}
                      aria-label="小队名称" placeholder="小队名称"
                      className="w-56 rounded-lg border border-[#CFEAD8] bg-white px-2 py-1 text-[11.5px] outline-none" />
                    <button disabled={busy || squadName.trim().length === 0} onClick={saveSquad}
                      className="rounded-md bg-[#0B6B3A] px-2 py-1 text-[10.5px] text-white disabled:opacity-40">保存</button>
                    <button onClick={() => setSquadName(null)} className="text-[10.5px] text-[#0B6B3A] hover:underline">取消</button>
                  </div>
                )}
              </div>
            )}

            {error !== null && <p className="mx-auto max-w-[760px] text-[11.5px] text-[#B91C1C]">{error}</p>}
            <div className="mx-auto max-w-[760px]">
              <div className={cn("flex items-end gap-2 rounded-xl border border-[#E4E4E0] bg-white p-1.5 focus-within:border-[#B8B8B3]",
                !live && "opacity-60")}>
                <textarea value={draft} rows={1} disabled={!live || busy} onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); send(); } }}
                  placeholder={live ? "和领队一对一沟通（无关成员不会打扰你）" : "Mission 已结束"}
                  className="max-h-40 min-h-[30px] flex-1 resize-none bg-transparent px-1.5 py-1 text-[12.5px] leading-relaxed outline-none placeholder-[#9A9AA0]" />
                <button disabled={!live || busy || draft.trim().length === 0} onClick={send} title="发送"
                  className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#1D1D1F] text-white disabled:opacity-30">
                  {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>
          </div>
        </div>

        {drawer && <Drawer mission={mission} brief={brief} tasks={tasks} />}
      </div>
    </div>
  );
}

/** The folded member drawer: shared Brief, sub-task state, and produced files. */
function Drawer({ mission, brief, tasks }: {
  mission: MissionV2Record; brief: MissionBriefV2 | null; tasks: MissionDetailView["tasks"];
}) {
  return (
    <aside className="w-[330px] shrink-0 overflow-y-auto border-l border-[#EAEAE7] bg-[#FAFAF8] px-3 py-3">
      <h3 className="text-[11px] font-semibold text-[#6E6E73]">成员与分工</h3>
      <ul className="mt-1.5 space-y-1">
        {mission.team.map((member) => (
          <li key={member.name} className="flex items-center justify-between gap-2 rounded-lg bg-white px-2 py-1 ring-1 ring-[#EDEDEA]">
            <span className="min-w-0">
              <span className="block truncate text-[11.5px] font-medium">{member.name}</span>
              <span className="block truncate text-[10px] text-[#9A9AA0]">{member.role || "Specialist"}</span>
            </span>
            <span className="shrink-0 font-mono text-[9.5px] text-[#86868B]">{member.harness} · {member.permissionMode}</span>
          </li>
        ))}
      </ul>

      <h3 className="mt-3 text-[11px] font-semibold text-[#6E6E73]">MissionBrief</h3>
      {brief === null ? <p className="text-[11px] text-[#9A9AA0]">还没有 Brief。</p> : (
        <div className="mt-1.5 space-y-1.5 rounded-lg bg-white p-2 ring-1 ring-[#EDEDEA]">
          <BriefRow label="目标" items={[brief.goal]} />
          <BriefRow label="验收标准" items={brief.acceptanceCriteria} />
          <BriefRow label="决策" items={brief.decisions} />
          <BriefRow label="否决方案" items={brief.rejected} />
          <BriefRow label="验证" items={brief.verification === null ? [] : [brief.verification]} />
        </div>
      )}

      <h3 className="mt-3 text-[11px] font-semibold text-[#6E6E73]">子任务产出</h3>
      {tasks.length === 0 ? <p className="text-[11px] text-[#9A9AA0]">Solo 模式没有子任务。</p> : (
        <ul className="mt-1.5 space-y-1.5">
          {tasks.map((task) => (
            <li key={task.id} className="rounded-lg bg-white p-2 ring-1 ring-[#EDEDEA]">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[11px] font-medium">{task.agentId} · {task.role}</span>
                <span className={cn("shrink-0 rounded px-1 py-0.5 text-[9.5px]",
                  task.state === "done" ? "bg-[#E8F6EE] text-[#0B6B3A]" : task.state === "failed" ? "bg-[#FDECEC] text-[#B91C1C]" : "bg-[#F1F1EE] text-[#6E6E73]")}>
                  {task.state}
                </span>
              </div>
              <p className="mt-1 line-clamp-2 text-[10.5px] leading-relaxed text-[#6E6E73]">{task.outcome?.summary ?? task.objective}</p>
              {task.error !== null && <p className="mt-0.5 text-[10px] text-[#B91C1C]">{task.error}</p>}
              <ul className="mt-1 space-y-0.5">
                {(task.outcome?.artifacts ?? []).map((artifact) => (
                  <li key={artifact} className="truncate font-mono text-[9.5px] text-[#86868B]">{artifact}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

function BriefRow({ label, items }: { label: string; items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <p className="text-[9.5px] font-medium uppercase tracking-wide text-[#9A9AA0]">{label}</p>
      <ul className="mt-0.5 space-y-0.5">
        {items.map((item, index) => <li key={`${label}-${index}`} className="text-[10.5px] leading-relaxed text-[#3A3A3D]">· {item}</li>)}
      </ul>
    </div>
  );
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
