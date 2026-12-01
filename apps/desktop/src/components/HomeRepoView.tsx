import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Brain,
  FileText,
  FolderGit2,
  GitBranch,
  Lock,
  LockOpen,
  RefreshCw,
  Sparkles,
  Users,
} from "lucide-react";
import type {
  AgentDefinition,
  HabitDocument,
  HomeReposSnapshot,
  ProjectNoteDocument,
  SkillDocument,
  SquadDefinition,
} from "@kuro/core";
import type { KuroApiClient } from "../lib/api";
import { cn } from "../lib/cn";
import {
  describeHomeRepoError,
  frontmatterEntries,
  projectNoteSelectionId,
  splitMarkdownPreview,
  toggleHabitLock,
  toggleProjectNoteLock,
} from "./homeRepoState.ts";
import { StudioRefreshGuard } from "./squadStudioState.ts";

interface HomeRepoViewProps {
  api: KuroApiClient;
}

type Selection =
  | { kind: "habit"; id: string }
  | { kind: "skill"; id: string }
  | { kind: "agent"; id: string }
  | { kind: "squad"; id: string }
  | { kind: "note"; id: string }
  | null;

interface PreviewItem {
  title: string;
  subtitle: string;
  filePath: string;
  markdown: string;
}

export function HomeRepoView({ api }: HomeRepoViewProps) {
  const [snapshot, setSnapshot] = useState<HomeReposSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pendingHabitId, setPendingHabitId] = useState<string | null>(null);
  const [pendingNoteId, setPendingNoteId] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection>(null);
  // ADR-0010: an established OSS Markdown viewer (react-markdown + GFM), not a
  // hand-rolled <pre>. `Source` still shows the exact on-disk bytes.
  const [previewMode, setPreviewMode] = useState<"preview" | "source">("preview");
  // Only the newest in-flight refresh may write state, so a slow earlier
  // response can never replace a newer snapshot (or resurrect a deleted asset).
  const refreshGuard = useRef<StudioRefreshGuard>(new StudioRefreshGuard());

  const load = useCallback(async () => {
    const token = refreshGuard.current.begin();
    try {
      setError(null);
      const next = await api.getHomeRepo();
      if (!refreshGuard.current.isCurrent(token)) return;
      setSnapshot(next);
    } catch (cause) {
      if (!refreshGuard.current.isCurrent(token)) return;
      setError(describeHomeRepoError(cause));
    } finally {
      if (refreshGuard.current.isCurrent(token)) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleHabit = async (habit: HabitDocument) => {
    setPendingHabitId(habit.id);
    setError(null);
    try {
      await toggleHabitLock(api, habit);
      await load();
    } catch (cause) {
      setError(describeHomeRepoError(cause));
    } finally {
      setPendingHabitId(null);
    }
  };

  const toggleNote = async (note: ProjectNoteDocument) => {
    setPendingNoteId(projectNoteSelectionId(note));
    setError(null);
    try {
      await toggleProjectNoteLock(api, note);
      await load();
    } catch (cause) {
      setError(describeHomeRepoError(cause));
    } finally {
      setPendingNoteId(null);
    }
  };

  const notes = useMemo(
    () => snapshot?.projects.flatMap((project) => project.notes) ?? [],
    [snapshot],
  );

  const preview = useMemo<PreviewItem | null>(() => {
    if (!snapshot || !selection) return null;
    return resolvePreview(snapshot, notes, selection);
  }, [snapshot, notes, selection]);

  const lockedCount = snapshot?.habits.filter((habit) => habit.locked).length ?? 0;
  const homeSkillCount =
    snapshot?.skills.filter((skill) => skill.origin === "home-repo").length ?? 0;
  const overridingCount =
    snapshot?.skills.filter((skill) => skill.overridesExternal).length ?? 0;

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col bg-white">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-[#ECECE9] px-6">
        <div className="flex items-center gap-2.5">
          <Brain className="h-4 w-4 text-[#1D1D1F]" />
          <h1 className="text-[14px] font-semibold tracking-[-0.01em] text-[#1D1D1F]">
            Home Repo 资产中心
          </h1>
          <span className="inline-flex items-center gap-1 rounded-md bg-[#F4F4F2] px-2 py-0.5 font-mono text-[11px] text-[#515155]">
            <FolderGit2 className="h-3 w-3" />
            {snapshot?.homeRepoPath ?? "~/.kuro/…"}
          </span>
          <span className="inline-flex items-center gap-1 rounded-md bg-[#F4F4F2] px-2 py-0.5 font-mono text-[11px] text-[#6E6E73]">
            <GitBranch className="h-3 w-3" />
            {snapshot?.headCommit ? snapshot.headCommit.slice(0, 7) : "no commit"}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#E8E8E5] bg-[#FAFAFA] px-2.5 py-1 text-[11px] text-[#6E6E73]">
            <Lock className="h-3 w-3" />
            只读发现 {snapshot?.externalSkillCount ?? 0} 个外部 Skills
          </span>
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
          Home Repo：{error}
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-6 overflow-y-auto bg-[#FAFAFA] p-6 lg:grid-cols-12">
        <div className="space-y-6 lg:col-span-7">
          <section className="rounded-2xl border border-[#E8E8E5] bg-white p-5 shadow-2xs">
            <SectionHeader
              title="Habits（Kuro 自动维护 · 可锁定铁律）"
              subtitle="按任务上下文自动路由；锁定后的铁律永远不会被自主 RSI 合并或淘汰"
              badge={`${snapshot?.habits.length ?? 0} 条 · ${lockedCount} 锁定`}
            />
            <div className="space-y-2">
              {(snapshot?.habits ?? []).map((habit) => (
                <ListRow
                  key={habit.id}
                  selected={selection?.kind === "habit" && selection.id === habit.id}
                  onSelect={() => setSelection({ kind: "habit", id: habit.id })}
                  title={habit.title}
                  badge={
                    <span
                      className={cn(
                        "rounded px-1.5 py-0.5 text-[10px] font-medium",
                        habit.scope === "global"
                          ? "bg-[#F2F2F0] text-[#515155]"
                          : "bg-[#EEF2FF] text-[#4338CA]",
                      )}
                    >
                      {habit.scope}
                    </span>
                  }
                  meta={
                    <>
                      {habit.priority} · {habit.tags.join(", ") || "no tags"}
                    </>
                  }
                  action={
                    <button
                      type="button"
                      disabled={pendingHabitId === habit.id}
                      onClick={(event) => {
                        event.stopPropagation();
                        void toggleHabit(habit);
                      }}
                      className={cn(
                        "inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-50",
                        habit.locked
                          ? "border-[#1D1D1F] bg-[#1D1D1F] text-white"
                          : "border-[#E4E4E0] bg-white text-[#6E6E73] hover:text-[#1D1D1F]",
                      )}
                    >
                      {habit.locked ? (
                        <>
                          <Lock className="h-3 w-3" />
                          已锁定
                        </>
                      ) : (
                        <>
                          <LockOpen className="h-3 w-3" />
                          自动托管
                        </>
                      )}
                    </button>
                  }
                />
              ))}
            </div>
          </section>

          <section className="rounded-2xl border border-[#E8E8E5] bg-white p-5 shadow-2xs">
            <SectionHeader
              title="Skills 自动路由池"
              subtitle="同名时 Home Repo 优先覆盖外部只读 Skill；外部目录永不被写入"
              badge={`${homeSkillCount} Home Repo · ${snapshot?.externalSkillCount ?? 0} 外部${
                overridingCount > 0 ? ` · ${overridingCount} 覆盖` : ""
              }`}
            />
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {(snapshot?.skills ?? []).map((skill) => (
                <SkillCard
                  key={skill.id}
                  skill={skill}
                  selected={selection?.kind === "skill" && selection.id === skill.id}
                  onSelect={() => setSelection({ kind: "skill", id: skill.id })}
                />
              ))}
              {(snapshot?.skills.length ?? 0) === 0 && (
                <EmptyHint>
                  尚未发现 Skills。在 Home Repo 的 `skills/` 下放置 Skill，或用
                  `KURO_EXTERNAL_SKILLS_DIRS` 指向只读外部目录。
                </EmptyHint>
              )}
            </div>
          </section>

          <section className="rounded-2xl border border-[#E8E8E5] bg-white p-5 shadow-2xs">
            <SectionHeader
              title="Agents"
              subtitle="可复用专家人格；在 Squad Studio 中创建、复制与编辑"
              badge={`${snapshot?.agents.length ?? 0} 个`}
            />
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {(snapshot?.agents ?? []).map((agent) => (
                <button
                  key={agent.id}
                  type="button"
                  onClick={() => setSelection({ kind: "agent", id: agent.id })}
                  className={cn(
                    "flex flex-col rounded-xl border p-3 text-left transition-all",
                    selection?.kind === "agent" && selection.id === agent.id
                      ? "border-[#1D1D1F] bg-[#FBFBFB]"
                      : "border-[#ECECE9] bg-[#FCFCFB] hover:border-[#D4D4D0]",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[12.5px] font-semibold text-[#1D1D1F]">
                      {agent.name}
                    </span>
                    <span className="rounded bg-[#F2F2F0] px-1.5 py-0.5 font-mono text-[10px] text-[#515155]">
                      {agent.harness}
                    </span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-[11.5px] leading-snug text-[#6E6E73]">
                    {agent.role}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1 text-[10px] text-[#86868B]">
                    <span>{agent.permissionMode}</span>
                    <span>·</span>
                    <span>{agent.skills.length} Skills</span>
                    <span>·</span>
                    <span>{agent.worktreePreference}</span>
                    {agent.locked && (
                      <span className="rounded bg-[#F2F2F0] px-1 text-[#515155]">
                        locked
                      </span>
                    )}
                  </div>
                </button>
              ))}
            </div>
          </section>

          <section className="rounded-2xl border border-[#E8E8E5] bg-white p-5 shadow-2xs">
            <SectionHeader
              title="Squads"
              subtitle="一个 Leader + 0..N 成员的复用模板；Solo 就是零成员的 Squad"
              badge={`${snapshot?.squads.length ?? 0} 个`}
            />
            <div className="space-y-2">
              {(snapshot?.squads ?? []).map((squad) => (
                <ListRow
                  key={squad.id}
                  selected={selection?.kind === "squad" && selection.id === squad.id}
                  onSelect={() => setSelection({ kind: "squad", id: squad.id })}
                  title={squad.name}
                  badge={
                    <span className="inline-flex items-center gap-1 rounded bg-[#F2F2F0] px-1.5 py-0.5 text-[10px] text-[#515155]">
                      <Users className="h-2.5 w-2.5" />
                      {squad.members.length}
                    </span>
                  }
                  meta={`Leader ${squad.leader}${
                    squad.members.length > 0 ? ` · ${squad.members.join(", ")}` : ""
                  }`}
                />
              ))}
            </div>
          </section>

          <section className="rounded-2xl border border-[#E8E8E5] bg-white p-5 shadow-2xs">
            <SectionHeader
              title="Project Notes"
              subtitle="只存在于 Home Repo，绝不写入业务仓库"
              badge={`${notes.length} 篇`}
            />
            <div className="space-y-2">
              {(snapshot?.projects ?? []).map((project) => (
                <div
                  key={project.id}
                  className="rounded-xl border border-[#ECECE9] bg-[#FCFCFB] p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[12.5px] font-semibold text-[#1D1D1F]">
                      {project.name}
                    </span>
                    <span className="rounded bg-[#F2F2F0] px-1.5 py-0.5 text-[10px] text-[#515155]">
                      {project.mode}
                    </span>
                  </div>
                  <div className="mt-1 font-mono text-[10.5px] text-[#86868B]">
                    {project.path}
                  </div>
                  <div className="mt-2 space-y-1">
                    {project.notes.map((note) => {
                      const selectionId = projectNoteSelectionId(note);
                      const selected =
                        selection?.kind === "note" && selection.id === selectionId;
                      return (
                        <div
                          key={note.id}
                          className={cn(
                            "flex items-center gap-1 rounded-lg border px-1 transition-colors",
                            selected
                              ? "border-[#1D1D1F] bg-white"
                              : "border-transparent hover:border-[#E4E4E0] hover:bg-white",
                          )}
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setSelection({ kind: "note", id: selectionId })
                            }
                            className={cn(
                              "flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1 py-1.5 text-left text-[11.5px] transition-colors",
                              selected ? "text-[#1D1D1F]" : "text-[#515155]",
                            )}
                          >
                            <FileText className="h-3 w-3 shrink-0" />
                            <span className="truncate">{note.title}</span>
                            {note.locked && (
                              <Lock className="h-2.5 w-2.5 shrink-0 text-[#6E6E73]" />
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={pendingNoteId === selectionId}
                            onClick={(event) => {
                              event.stopPropagation();
                              void toggleNote(note);
                            }}
                            aria-label={`${note.locked ? "解锁" : "锁定"}笔记 ${note.title}`}
                            className={cn(
                              "inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition-colors disabled:opacity-50",
                              note.locked
                                ? "border-[#1D1D1F] bg-[#1D1D1F] text-white"
                                : "border-[#E4E4E0] bg-white text-[#6E6E73] hover:text-[#1D1D1F]",
                            )}
                          >
                            {note.locked ? (
                              <>
                                <Lock className="h-2.5 w-2.5" />
                                已锁定
                              </>
                            ) : (
                              <>
                                <LockOpen className="h-2.5 w-2.5" />
                                Lock
                              </>
                            )}
                          </button>
                        </div>
                      );
                    })}
                    {project.notes.length === 0 && (
                      <span className="text-[11px] text-[#9A9AA0]">
                        暂无笔记（可放在 projects/{project.id}/notes/）
                      </span>
                    )}
                  </div>
                </div>
              ))}
              {(snapshot?.projects.length ?? 0) === 0 && (
                <EmptyHint>还没有登记 Project。</EmptyHint>
              )}
            </div>
          </section>
        </div>

        <div className="lg:col-span-5">
          <section className="sticky top-0 rounded-2xl border border-[#E8E8E5] bg-white p-5 shadow-2xs">
            <div className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold text-[#1D1D1F]">
              <Sparkles className="h-3.5 w-3.5 text-[#6E6E73]" />
              <span>Markdown 源文件预览</span>
            </div>
            {preview ? (
              <MarkdownInspector
                preview={preview}
                mode={previewMode}
                onModeChange={setPreviewMode}
              />
            ) : (
              <EmptyHint>
                从左侧选择 Habit、Skill、Agent、Squad 或 Project Note 查看其真实
                Markdown 源文件。
              </EmptyHint>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}

/**
 * The inspector pane for one selected asset: frontmatter metadata summary plus
 * real rendered Markdown (GFM tables/lists/code), with a Source tab that shows
 * the exact bytes. `react-markdown` never uses `dangerouslySetInnerHTML`, so a
 * document's HTML is inert by default.
 */
export function MarkdownInspector({
  preview,
  mode,
  onModeChange,
}: {
  preview: PreviewItem;
  mode: "preview" | "source";
  onModeChange: (mode: "preview" | "source") => void;
}) {
  const parts = useMemo(
    () => splitMarkdownPreview(preview.markdown),
    [preview.markdown],
  );
  const entries = useMemo(
    () => frontmatterEntries(parts.frontmatter),
    [parts.frontmatter],
  );
  return (
    <>
      <div className="mb-1 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-[13px] font-semibold text-[#1D1D1F]">
            {preview.title}
          </div>
          <div className="truncate text-[11.5px] text-[#6E6E73]">
            {preview.subtitle}
          </div>
        </div>
        <div
          role="tablist"
          aria-label="Markdown 显示方式"
          className="flex shrink-0 rounded-lg border border-[#E4E4E0] bg-[#F5F5F3] p-0.5"
        >
          {(["preview", "source"] as const).map((option) => (
            <button
              key={option}
              type="button"
              role="tab"
              aria-selected={mode === option}
              onClick={() => onModeChange(option)}
              className={cn(
                "rounded-md px-2 py-0.5 text-[10.5px] font-medium capitalize transition-colors",
                mode === option
                  ? "bg-white text-[#1D1D1F] shadow-2xs"
                  : "text-[#6E6E73] hover:text-[#1D1D1F]",
              )}
            >
              {option === "preview" ? "Preview" : "Source"}
            </button>
          ))}
        </div>
      </div>
      <div className="mb-3 truncate rounded-lg bg-[#F5F5F3] px-2.5 py-1.5 font-mono text-[11px] text-[#515155]">
        {preview.filePath}
      </div>
      {mode === "preview" ? (
        <div
          data-markdown-preview
          className="max-h-[70vh] overflow-auto rounded-xl border border-[#ECECE9] bg-white p-3.5"
        >
          {entries.length > 0 && (
            <dl className="mb-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg border border-[#ECECE9] bg-[#FAFAFA] px-3 py-2">
              {entries.map((entry) => (
                <div key={entry.key} className="contents">
                  <dt className="font-mono text-[10.5px] text-[#86868B]">
                    {entry.key}
                  </dt>
                  <dd className="truncate font-mono text-[11px] text-[#2C2C2E]">
                    {entry.value || "—"}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={markdownComponents}
          >
            {parts.body}
          </ReactMarkdown>
        </div>
      ) : (
        <pre
          data-markdown-source
          className="max-h-[70vh] overflow-auto rounded-xl border border-[#ECECE9] bg-[#FAFAFA] p-3.5 font-mono text-[11.5px] leading-relaxed text-[#2C2C2E]"
        >
          {preview.markdown}
        </pre>
      )}
    </>
  );
}

const markdownComponents = {
  h1: (props: React.HTMLAttributes<HTMLHeadingElement>) => (
    <h1
      {...props}
      className="mt-2 mb-1.5 text-[16px] font-semibold text-[#1D1D1F]"
    />
  ),
  h2: (props: React.HTMLAttributes<HTMLHeadingElement>) => (
    <h2
      {...props}
      className="mt-3 mb-1.5 text-[14px] font-semibold text-[#1D1D1F]"
    />
  ),
  h3: (props: React.HTMLAttributes<HTMLHeadingElement>) => (
    <h3
      {...props}
      className="mt-2.5 mb-1 text-[12.5px] font-semibold text-[#1D1D1F]"
    />
  ),
  p: (props: React.HTMLAttributes<HTMLParagraphElement>) => (
    <p {...props} className="mb-2 text-[12px] leading-relaxed text-[#2C2C2E]" />
  ),
  ul: (props: React.HTMLAttributes<HTMLUListElement>) => (
    <ul
      {...props}
      className="mb-2 list-disc space-y-0.5 pl-5 text-[12px] leading-relaxed text-[#2C2C2E]"
    />
  ),
  ol: (props: React.HTMLAttributes<HTMLOListElement>) => (
    <ol
      {...props}
      className="mb-2 list-decimal space-y-0.5 pl-5 text-[12px] leading-relaxed text-[#2C2C2E]"
    />
  ),
  li: (props: React.LiHTMLAttributes<HTMLLIElement>) => (
    <li {...props} className="marker:text-[#86868B]" />
  ),
  code: (props: React.HTMLAttributes<HTMLElement>) => (
    <code
      {...props}
      className="rounded bg-[#F2F2F0] px-1 py-0.5 font-mono text-[11px] text-[#B3261E]"
    />
  ),
  pre: (props: React.HTMLAttributes<HTMLPreElement>) => (
    <pre
      {...props}
      className="mb-2 overflow-auto rounded-lg border border-[#ECECE9] bg-[#FAFAFA] p-2.5 font-mono text-[11px] leading-relaxed text-[#2C2C2E] [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-[#2C2C2E]"
    />
  ),
  blockquote: (props: React.HTMLAttributes<HTMLQuoteElement>) => (
    <blockquote
      {...props}
      className="mb-2 border-l-2 border-[#D4D4D0] pl-3 text-[12px] text-[#515155]"
    />
  ),
  table: (props: React.TableHTMLAttributes<HTMLTableElement>) => (
    <table
      {...props}
      className="mb-2 w-full border-collapse text-left text-[11.5px]"
    />
  ),
  th: (props: React.ThHTMLAttributes<HTMLTableCellElement>) => (
    <th
      {...props}
      className="border-b border-[#ECECE9] px-2 py-1 font-semibold text-[#1D1D1F]"
    />
  ),
  td: (props: React.TdHTMLAttributes<HTMLTableCellElement>) => (
    <td {...props} className="border-b border-[#F2F2F0] px-2 py-1" />
  ),
  a: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props} className="text-[#1D1D1F] underline underline-offset-2" />
  ),
};

function SectionHeader({
  title,
  subtitle,
  badge,
}: {
  title: string;
  subtitle: string;
  badge: string;
}) {
  return (
    <div className="mb-3 flex items-center justify-between gap-3">
      <div>
        <h2 className="text-[13.5px] font-semibold text-[#1D1D1F]">{title}</h2>
        <p className="text-[11.5px] text-[#86868B]">{subtitle}</p>
      </div>
      <span className="shrink-0 rounded-full bg-[#F4F4F2] px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-[#515155]">
        {badge}
      </span>
    </div>
  );
}

function ListRow({
  selected,
  onSelect,
  title,
  badge,
  meta,
  action,
}: {
  selected: boolean;
  onSelect: () => void;
  title: string;
  badge?: React.ReactNode;
  meta: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") onSelect();
      }}
      className={cn(
        "flex cursor-pointer items-center justify-between gap-3 rounded-xl border p-3 transition-all",
        selected
          ? "border-[#1D1D1F] bg-[#FBFBFB]"
          : "border-[#ECECE9] bg-white hover:border-[#D4D4D0]",
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-[13px] font-medium text-[#1D1D1F]">
            {title}
          </span>
          {badge}
        </div>
        <div className="mt-1 truncate font-mono text-[10.5px] text-[#86868B]">
          {meta}
        </div>
      </div>
      {action}
    </div>
  );
}

export function SkillCard({
  skill,
  selected,
  onSelect,
}: {
  skill: SkillDocument;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "flex flex-col justify-between rounded-xl border p-3 text-left transition-all",
        selected
          ? "border-[#1D1D1F] bg-[#FBFBFB]"
          : "border-[#ECECE9] bg-[#FCFCFB] hover:border-[#D4D4D0]",
      )}
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <span className="truncate font-mono text-[12px] font-semibold text-[#1D1D1F]">
            /{skill.name}
          </span>
          {skill.origin === "external-readonly" ? (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[#F2F2F0] px-1.5 py-0.5 text-[10px] text-[#6E6E73]">
              <Lock className="h-2.5 w-2.5" />
              只读
            </span>
          ) : (
            <span className="shrink-0 rounded bg-[#ECFDF5] px-1.5 py-0.5 text-[10px] font-medium text-[#059669]">
              Home Repo
            </span>
          )}
        </div>
        <p className="mt-1 line-clamp-2 text-[11.5px] leading-snug text-[#6E6E73]">
          {skill.description || "（无描述）"}
        </p>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1 text-[10px] text-[#86868B]">
        <span className="truncate font-mono">{skill.relativePath}</span>
        {skill.overridesExternal && (
          <span className="rounded bg-[#FEF3C7] px-1 py-0.5 font-medium text-[#92400E]">
            覆盖 {skill.overriddenExternalPaths.length} 个外部同名
          </span>
        )}
      </div>
    </button>
  );
}

function EmptyHint({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-xl border border-dashed border-[#E4E4E0] bg-[#FCFCFB] p-3 text-[11.5px] leading-relaxed text-[#86868B]">
      {children}
    </p>
  );
}

function resolvePreview(
  snapshot: HomeReposSnapshot,
  notes: ProjectNoteDocument[],
  selection: Selection,
): PreviewItem | null {
  if (!selection) return null;
  if (selection.kind === "habit") {
    const habit = snapshot.habits.find((entry) => entry.id === selection.id);
    if (!habit) return null;
    return {
      title: habit.title,
      subtitle: `${habit.scope} · ${habit.priority}${habit.locked ? " · locked" : ""}`,
      filePath: `habits/${habit.scope}/${habit.id}.md`,
      markdown: habit.rawMarkdown ?? habitMarkdown(habit),
    };
  }
  if (selection.kind === "skill") {
    const skill = snapshot.skills.find((entry) => entry.id === selection.id);
    if (!skill) return null;
    return {
      title: skill.name,
      subtitle: `${skill.origin}${skill.overridesExternal ? " · shadows external" : ""}`,
      filePath: skill.filePath,
      markdown: skill.rawMarkdown,
    };
  }
  if (selection.kind === "agent") {
    const agent = snapshot.agents.find((entry) => entry.id === selection.id);
    if (!agent) return null;
    return {
      title: agent.name,
      subtitle: `${agent.harness} · ${agent.permissionMode} · ${agent.worktreePreference}`,
      filePath: `agents/${agent.id}.md`,
      markdown: agent.rawMarkdown ?? agentMarkdown(agent),
    };
  }
  if (selection.kind === "squad") {
    const squad = snapshot.squads.find((entry) => entry.id === selection.id);
    if (!squad) return null;
    return {
      title: squad.name,
      subtitle: `Leader ${squad.leader} · ${squad.members.length} members`,
      filePath: `squads/${squad.id}.md`,
      markdown: squad.rawMarkdown ?? squadMarkdown(squad),
    };
  }
  const note = notes.find(
    (entry) => `${entry.projectId}::${entry.id}` === selection.id,
  );
  if (!note) return null;
  return {
    title: note.title,
    subtitle: `Project ${note.projectId}${note.locked ? " · locked" : ""}`,
    filePath: note.filePath,
    markdown: note.rawMarkdown,
  };
}

function habitMarkdown(habit: HabitDocument): string {
  return `---\nid: ${habit.id}\ntitle: ${habit.title}\nscope: ${habit.scope}\npriority: ${habit.priority}\nlocked: ${habit.locked}\ntags: [${habit.tags.join(", ")}]\n---\n\n${habit.body}`;
}

function agentMarkdown(agent: AgentDefinition): string {
  return `---\nid: ${agent.id}\nname: ${agent.name}\nrole: ${agent.role}\nharness: ${agent.harness}\nskills: [${agent.skills.join(", ")}]\npermissionMode: ${agent.permissionMode}\nlocked: ${agent.locked}${agent.model ? `\nmodel: ${agent.model}` : ""}\nworktreePreference: ${agent.worktreePreference}\n---\n\n${agent.instructions}`;
}

function squadMarkdown(squad: SquadDefinition): string {
  return `---\nid: ${squad.id}\nname: ${squad.name}\nleader: ${squad.leader}\nmembers: [${squad.members.join(", ")}]\ndescription: ${squad.description}\n---\n\n${squad.body}`;
}
