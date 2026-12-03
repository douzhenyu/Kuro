import { useCallback, useEffect, useState } from "react";
import { Brain, Pencil, Plus, RefreshCw, Trash2, Users } from "lucide-react";
import { cn } from "../lib/cn";
import type { AgentInput, HomeAgentView, HomeSnapshotView, KuroApiClient } from "../lib/api";

const HARNESSES = ["claude", "codex", "opencode", "pi"] as const;
const PERMISSIONS = ["read-only", "workspace-write"] as const;

/**
 * `~/kuro-home` as a white-box knowledge base (`brain-v2.md` §2): saved Squad
 * blueprints, the role library (including the editable `main` Main Agent), the
 * global rules, project notes, and skills. Every edit is an atomic Git commit
 * made by the Daemon, never a direct file write from the UI.
 */
export function HomeView({ api }: { api: KuroApiClient }) {
  const [snapshot, setSnapshot] = useState<HomeSnapshotView | null>(null);
  const [editing, setEditing] = useState<HomeAgentView | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => { setSnapshot(await api.getHomeSnapshot()); }, [api]);
  useEffect(() => { void load().catch((cause) => setError(message(cause))); }, [load]);

  const act = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true); setError(null);
    try { await action(); await load(); } catch (cause) { setError(message(cause)); } finally { setBusy(false); }
  };
  const saveAgent = (target: HomeAgentView | null, input: AgentInput) => void act(async () => {
    if (target === null) await api.saveAgent(input);
    else await api.updateAgent(target.id, input);
    setEditing(null); setCreating(false);
  });

  if (snapshot === null) {
    return <div className="flex h-full items-center justify-center text-[12px] text-[#9A9AA0]">{error ?? "正在读取 ~/kuro-home…"}</div>;
  }
  const notes = Object.entries(snapshot.notesByProject);

  return (
    <div className="h-full overflow-y-auto px-6 py-5">
      <div className="mx-auto max-w-[980px]">
        <header className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h1 className="flex items-center gap-2 text-[18px] font-semibold tracking-[-0.02em]"><Brain className="h-4 w-4" />Home 知识与蓝图</h1>
            <p className="mt-1 font-mono text-[10.5px] text-[#86868B]">
              {snapshot.homeRepoPath} · {snapshot.headCommit?.slice(0, 8) ?? "尚未提交"}
            </p>
          </div>
          <button disabled={busy} onClick={() => void load()} title="刷新"
            className="flex items-center gap-1 rounded-md border border-[#E4E4E0] bg-white px-2 py-1 text-[11px] text-[#515155] hover:bg-[#F4F4F2]">
            <RefreshCw className={cn("h-3 w-3", busy && "animate-spin")} />刷新
          </button>
        </header>

        {error !== null && <p className="mt-3 rounded-lg bg-[#FDF5F5] px-2.5 py-1.5 text-[11.5px] text-[#B91C1C]">{error}</p>}

        <div className="mt-4 grid gap-3.5 lg:grid-cols-2">
          <Card title="角色库（agents/）" count={snapshot.agents.length}
            action={<button onClick={() => { setEditing(null); setCreating((open) => !open); }}
              className="flex items-center gap-1 text-[10.5px] text-[#3B82F6] hover:underline"><Plus className="h-3 w-3" />新增角色</button>}>
            {(creating || editing !== null) && (
              <AgentForm key={editing?.id ?? "new"} agent={editing} busy={busy} onCancel={() => { setCreating(false); setEditing(null); }}
                onSave={(input) => saveAgent(editing, input)} />
            )}
            {snapshot.agents.length === 0 && <Empty>还没有角色。`main` 会在首次启动时创建。</Empty>}
            <ul className="space-y-1">
              {snapshot.agents.map((agent) => (
                <li key={agent.id} className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-[#FAFAF8]">
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate text-[12px] font-medium">{agent.name}</span>
                      {agent.id === "main" && <span className="rounded bg-[#1D1D1F] px-1 py-0.5 text-[9px] text-white">主 Agent</span>}
                    </span>
                    <span className="block truncate text-[10px] text-[#9A9AA0]">{agent.role || "未设置角色"} · {agent.harness} · {agent.permissionMode}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    <IconButton title="编辑" onClick={() => { setCreating(false); setEditing(agent); }}><Pencil className="h-3 w-3" /></IconButton>
                    {agent.id !== "main" && (
                      <IconButton title="删除" danger onClick={() => void act(async () => { await api.deleteAgent(agent.id); })}><Trash2 className="h-3 w-3" /></IconButton>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </Card>

          <Card title="已保存小队蓝图（squads/）" count={snapshot.squads.length}>
            {snapshot.squads.length === 0 && <Empty>验收 Squad Mission 时可一键保存蓝图。</Empty>}
            <ul className="space-y-1">
              {snapshot.squads.map((squad) => (
                <li key={squad.id} className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-[#FAFAF8]">
                  <span className="min-w-0">
                    <span className="block truncate text-[12px] font-medium">{squad.name}</span>
                    <span className="block truncate text-[10px] text-[#9A9AA0]">
                      <Users className="mr-1 inline h-2.5 w-2.5" />领队 {squad.leader} · {squad.members.length} 名成员
                    </span>
                  </span>
                  <IconButton title="删除" danger onClick={() => void act(async () => { await api.deleteSquad(squad.id); })}><Trash2 className="h-3 w-3" /></IconButton>
                </li>
              ))}
            </ul>
          </Card>

          <Card title="全局规则（rules/）" count={snapshot.rules.length}>
            {snapshot.rules.length === 0 && <Empty>还没有全局规则。</Empty>}
            <ul className="space-y-0.5">
              {snapshot.rules.map((rule) => (
                <li key={rule.relativePath} className="flex items-center justify-between gap-2 px-2 py-1">
                  <span className="min-w-0 truncate text-[11.5px]">{rule.title}{rule.locked && <span className="ml-1.5 rounded bg-[#F1F1EE] px-1 py-0.5 text-[9px] text-[#6E6E73]">锁定</span>}</span>
                  <span className="max-w-[45%] shrink-0 truncate text-[10px] text-[#9A9AA0]">{rule.summary}</span>
                </li>
              ))}
            </ul>
          </Card>

          <Card title="项目笔记（projects/*/notes/）" count={notes.reduce((total, [, list]) => total + list.length, 0)}>
            {notes.length === 0 && <Empty>还没有登记 Project。</Empty>}
            <ul className="space-y-0.5">
              {notes.flatMap(([projectId, list]) => list.slice(0, 4).map((note) => (
                <li key={note.relativePath} className="truncate px-2 py-1 text-[11.5px]">
                  <span className="mr-1.5 text-[9.5px] text-[#9A9AA0]">{projectId}</span>{note.title}
                </li>
              )))}
            </ul>
          </Card>

          <Card title="技能（skills/）" count={snapshot.skills.length}>
            {snapshot.skills.length === 0 && <Empty>还没有技能。</Empty>}
            <ul className="space-y-0.5">
              {snapshot.skills.map((skill) => (
                <li key={skill.id} className="flex items-center justify-between gap-2 px-2 py-1">
                  <span className="min-w-0 truncate text-[11.5px]">{skill.title || skill.name}</span>
                  <span className="max-w-[55%] shrink-0 truncate text-[10px] text-[#9A9AA0]">
                    {skill.origin === "external-readonly" ? "只读 · " : ""}{skill.summary}
                  </span>
                </li>
              ))}
            </ul>
          </Card>

        </div>
      </div>
    </div>
  );
}

/** One human-owned role document: `main` and every specialist share this form. */
function AgentForm({ agent, busy, onCancel, onSave }: {
  agent: HomeAgentView | null; busy: boolean; onCancel: () => void; onSave: (input: AgentInput) => void;
}) {
  return (
    <form className="mb-2 space-y-1.5 rounded-xl bg-[#FAFAF8] p-2.5 ring-1 ring-[#EDEDEA]"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const field = (name: string): string => String(data.get(name) ?? "").trim();
        onSave({
          name: field("name"), role: field("role"), harness: field("harness") as AgentInput["harness"],
          permissionMode: field("permissionMode"), instructions: field("instructions"),
          ...(field("model").length > 0 ? { model: field("model") } : {}), locked: agent?.locked ?? false,
        });
      }}>
      <div className="grid grid-cols-2 gap-1.5">
        <input name="name" required defaultValue={agent?.name ?? ""} placeholder="名字" aria-label="名字" className={inputClass} />
        <input name="role" required defaultValue={agent?.role ?? ""} placeholder="角色" aria-label="角色" className={inputClass} />
        <select name="harness" defaultValue={agent?.harness ?? "claude"} aria-label="运行时" className={inputClass}>
          {HARNESSES.map((harness) => <option key={harness} value={harness}>{harness}</option>)}
        </select>
        <select name="permissionMode" defaultValue={agent?.permissionMode ?? "read-only"} aria-label="权限" className={inputClass}>
          {PERMISSIONS.map((mode) => <option key={mode} value={mode}>{mode}</option>)}
        </select>
        <input name="model" defaultValue={agent?.model ?? ""} placeholder="模型（可选）" aria-label="模型" className={inputClass} />
      </div>
      <textarea name="instructions" required rows={3} defaultValue={agent?.instructions ?? ""} placeholder="角色指令（静态前缀）"
        aria-label="角色指令" className={cn(inputClass, "resize-none")} />
      <div className="flex items-center justify-end gap-1.5">
        <button type="button" onClick={onCancel} className="rounded-md px-2 py-1 text-[10.5px] text-[#6E6E73] hover:underline">取消</button>
        <button type="submit" disabled={busy} className="rounded-md bg-[#1D1D1F] px-2 py-1 text-[10.5px] text-white disabled:opacity-40">
          {agent === null ? "创建角色" : "保存修改"}
        </button>
      </div>
    </form>
  );
}

function Card({ title, count, action, children }: {
  title: string; count: number; action?: React.ReactNode; children: React.ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-[#EAEAE7] bg-white p-3.5">
      <header className="flex items-center justify-between">
        <h2 className="text-[12.5px] font-semibold">{title}</h2>
        <span className="flex items-center gap-2">{action}<span className="rounded-md bg-[#F1F1EE] px-1.5 py-0.5 text-[10px] tabular-nums text-[#6E6E73]">{count}</span></span>
      </header>
      <div className="mt-2">{children}</div>
    </section>
  );
}

function IconButton({ title, danger, onClick, children }: {
  title: string; danger?: boolean; onClick: () => void; children: React.ReactNode;
}) {
  return (
    <button title={title} onClick={onClick}
      className={cn("flex h-6 w-6 items-center justify-center rounded-md text-[#9A9AA0]",
        danger ? "hover:bg-[#FDF0F0] hover:text-[#B91C1C]" : "hover:bg-[#F1F1EE] hover:text-[#1D1D1F]")}>{children}</button>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="px-2 py-1 text-[11px] leading-relaxed text-[#9A9AA0]">{children}</p>;
}

const inputClass = "w-full rounded-lg border border-[#E4E4E0] bg-white px-2 py-1.5 text-[11.5px] text-[#1D1D1F] outline-none placeholder-[#9A9AA0] focus:border-[#B8B8B3]";

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
