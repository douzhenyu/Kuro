import { useEffect, useState } from "react";
import type {
  AgentPermissionMode,
  CreateThreadInput,
  HarnessDescriptor,
  HarnessId,
  ProjectRecord,
  WorkspaceBranchInfo,
  WorkspaceMode,
} from "@kuro/core";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { KuroApiClient } from "../../client/api";
import { FIELD_CLASS, LABEL_CLASS } from "../common/fieldStyles";
import { Segmented, type SegmentedOption } from "../common/Segmented";

/**
 * The full new-Thread form (`control-plane.md` §8.2).
 *
 * The Sidebar's `+` opens this directly, so the deliberate path is also the fast
 * one: every field is pre-filled from the Project, and Enter creates the Thread.
 * The base branch is only fetched for a worktree Thread, which is the only mode
 * that forks a checkout.
 */
export interface NewThreadDialogProps {
  open: boolean;
  project: ProjectRecord | null;
  harnesses: HarnessDescriptor[];
  api: KuroApiClient;
  onOpenChange(open: boolean): void;
  onSubmit(input: CreateThreadInput): void;
}

const WORKSPACE_MODES: SegmentedOption<WorkspaceMode>[] = [
  { value: "worktree", label: "worktree", hint: "独立 Git worktree" },
  { value: "local", label: "local", hint: "直接使用项目目录" },
];

const PERMISSION_MODES: SegmentedOption<AgentPermissionMode>[] = [
  { value: "workspace-write", label: "workspace-write" },
  { value: "read-only", label: "read-only" },
];

export function NewThreadDialog(props: NewThreadDialogProps) {
  const { open, project, harnesses, api } = props;
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>("worktree");
  const [permissionMode, setPermissionMode] =
    useState<AgentPermissionMode>("workspace-write");
  const [harnessId, setHarnessId] = useState<HarnessId | null>(null);
  const [baseBranch, setBaseBranch] = useState("");
  const [title, setTitle] = useState("");
  const [branches, setBranches] = useState<WorkspaceBranchInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  const projectId = project?.id ?? null;
  const fallbackHarness = harnesses[0]?.id ?? null;

  // Only the open/project transition resets the form: a Harness descriptor
  // arriving late must not wipe what the user has already typed.
  useEffect(() => {
    if (!open) return;
    setWorkspaceMode("worktree");
    setPermissionMode("workspace-write");
    setHarnessId(project?.defaultHarness ?? fallbackHarness);
    setTitle("");
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, projectId]);

  useEffect(() => {
    if (!open || projectId === null || workspaceMode !== "worktree") return;
    let cancelled = false;
    setBranches(null);
    void (async () => {
      try {
        const info = await api.listProjectBranches(projectId);
        if (cancelled) return;
        setBranches(info);
        setBaseBranch(info.current);
      } catch (caught) {
        if (cancelled) return;
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, api, projectId, workspaceMode]);

  const submit = () => {
    if (project === null) return;
    const trimmedTitle = title.trim();
    const trimmedBranch = baseBranch.trim();
    props.onSubmit({
      projectId: project.id,
      workspaceMode,
      permissionMode,
      ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
      ...(harnessId !== null ? { harnessId } : {}),
      ...(workspaceMode === "worktree" && trimmedBranch.length > 0
        ? { baseBranch: trimmedBranch }
        : {}),
    });
    props.onOpenChange(false);
  };

  return (
    <Dialog.Root open={open} onOpenChange={props.onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[80] bg-black/20" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed left-1/2 top-1/2 z-[90] flex max-h-[86vh] w-[440px] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-[#E1E1E5] bg-white shadow-[0_20px_60px_rgba(29,29,31,0.18)]"
        >
          <div className="flex items-center gap-2 border-b border-[#E7E7EA] px-4 py-2.5">
            <Dialog.Title className="text-[13px] font-semibold">
              New Thread
            </Dialog.Title>
            {project !== null && (
              <span className="truncate font-mono text-[10.5px] text-[#9A9AA0]">
                {project.name}
              </span>
            )}
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close new thread dialog"
                className="ml-auto flex h-6 w-6 items-center justify-center rounded-md text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]"
              >
                <X size={13} />
              </button>
            </Dialog.Close>
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
            <div>
              <span className={LABEL_CLASS}>Workspace mode</span>
              <Segmented<WorkspaceMode>
                options={WORKSPACE_MODES}
                value={workspaceMode}
                onChange={setWorkspaceMode}
              />
            </div>

            {workspaceMode === "worktree" && (
              <div>
                <span className={LABEL_CLASS}>Base branch</span>
                <select
                  value={baseBranch}
                  onChange={(event) => setBaseBranch(event.target.value)}
                  aria-label="Base branch"
                  className={FIELD_CLASS}
                >
                  {branches === null && <option value="">加载中…</option>}
                  {branches !== null &&
                    (branches.branches.length === 0 ? (
                      <option value="">{branches.current}</option>
                    ) : (
                      branches.branches.map((branch) => (
                        <option key={branch} value={branch}>
                          {branch}
                          {branch === branches.current ? " (current)" : ""}
                        </option>
                      ))
                    ))}
                </select>
              </div>
            )}

            <div>
              <span className={LABEL_CLASS}>Harness</span>
              <select
                value={harnessId ?? ""}
                onChange={(event) =>
                  setHarnessId(
                    (event.target.value.length > 0
                      ? event.target.value
                      : null) as HarnessId | null,
                  )
                }
                aria-label="Harness"
                className={FIELD_CLASS}
              >
                {harnesses.length === 0 && (
                  <option value="">Project default</option>
                )}
                {harnesses.map((descriptor) => (
                  <option key={descriptor.id} value={descriptor.id}>
                    {descriptor.name}
                    {descriptor.installed ? "" : " (unavailable)"}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <span className={LABEL_CLASS}>Permission mode</span>
              <Segmented<AgentPermissionMode>
                options={PERMISSION_MODES}
                value={permissionMode}
                onChange={setPermissionMode}
              />
            </div>

            <div>
              <span className={LABEL_CLASS}>Title (optional)</span>
              <input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") submit();
                }}
                placeholder="Refactor the auth middleware"
                aria-label="Thread title"
                className={FIELD_CLASS}
              />
            </div>

            {error !== null && (
              <p className="rounded-md bg-[#FFF7F7] px-2 py-1.5 text-[11px] text-[#8A1F1F]">
                {error}
              </p>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-[#E7E7EA] px-4 py-2.5">
            <Dialog.Close asChild>
              <button
                type="button"
                className="rounded-md px-2.5 py-1 text-[11.5px] text-[#6F6F76] hover:bg-[#F2F2F4]"
              >
                取消
              </button>
            </Dialog.Close>
            <button
              type="button"
              onClick={submit}
              disabled={project === null}
              className="rounded-md bg-[#1D1D1F] px-3 py-1 text-[11.5px] text-white hover:bg-black disabled:opacity-40"
            >
              创建 Thread
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
