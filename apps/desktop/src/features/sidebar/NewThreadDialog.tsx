import { useEffect, useMemo, useState } from "react";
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
import { Loader2, X } from "lucide-react";
import type { KuroApiClient } from "../../client/api";
import { Segmented, type SegmentedOption } from "../common/Segmented";
import {
  harnessIsWritable,
  permissionModeForHarness,
  readOnlyOnlyReason,
} from "../thread/composer/rules";
import { NewThreadFields } from "./NewThreadFields";

/**
 * The full new-Thread form (`control-plane.md` §8.2).
 *
 * The Sidebar's `+` opens this directly, so the deliberate path is also the fast
 * one: every field is pre-filled from the Project, and Enter creates the Thread.
 * The base branch is only fetched for a worktree Thread, which is the only mode
 * that forks a checkout.
 *
 * Two invariants keep this honest: a read-only Harness (e.g. `pi`) can never be
 * paired with `workspace-write` (it is disabled AND the mode silently drops to
 * `read-only`), and the dialog only closes once the Daemon really created the
 * Thread — a failure keeps the title the human typed (B#P2-3).
 */
export interface NewThreadDialogProps {
  open: boolean;
  project: ProjectRecord | null;
  harnesses: HarnessDescriptor[];
  api: KuroApiClient;
  onOpenChange(open: boolean): void;
  /** `true` only when the Thread was created; the dialog closes on `true`. */
  onCreate(input: CreateThreadInput): Promise<boolean>;
}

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
  const [submitting, setSubmitting] = useState(false);

  const projectId = project?.id ?? null;
  const fallbackHarness = harnesses[0]?.id ?? null;

  // Only the open/project transition resets the form: a Harness descriptor
  // arriving late must not wipe what the user has already typed.
  useEffect(() => {
    if (!open) return;
    const initialHarness = project?.defaultHarness ?? fallbackHarness;
    setWorkspaceMode("worktree");
    setHarnessId(initialHarness);
    setPermissionMode(
      permissionModeForHarness(initialHarness, "workspace-write"),
    );
    // A branch name belongs to the Project it was read from.
    setBaseBranch("");
    setBranches(null);
    setTitle("");
    setError(null);
    setSubmitting(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, projectId]);

  useEffect(() => {
    if (!open || projectId === null || workspaceMode !== "worktree") return;
    let cancelled = false;
    setBranches(null);
    setBaseBranch("");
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

  const effectiveHarness = harnessId ?? project?.defaultHarness ?? null;
  const writable = effectiveHarness === null || harnessIsWritable(effectiveHarness);
  const harnessName =
    harnesses.find((descriptor) => descriptor.id === effectiveHarness)?.name ??
    effectiveHarness ??
    "This harness";

  const permissionOptions = useMemo<SegmentedOption<AgentPermissionMode>[]>(
    () => [
      {
        value: "workspace-write",
        label: "workspace-write",
        ...(writable ? {} : { hint: readOnlyOnlyReason(harnessName) }),
        disabled: !writable,
      },
      { value: "read-only", label: "read-only" },
    ],
    [writable, harnessName],
  );

  const submit = async () => {
    if (project === null || submitting) return;
    const trimmedTitle = title.trim();
    const trimmedBranch = baseBranch.trim();
    setSubmitting(true);
    setError(null);
    try {
      const created = await props.onCreate({
        projectId: project.id,
        workspaceMode,
        permissionMode: permissionModeForHarness(effectiveHarness, permissionMode),
        ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
        ...(harnessId !== null ? { harnessId } : {}),
        ...(workspaceMode === "worktree" && trimmedBranch.length > 0
          ? { baseBranch: trimmedBranch }
          : {}),
      });
      // A failed create keeps every field, including the typed title.
      if (created) props.onOpenChange(false);
      else setError("创建 Thread 失败，请检查 Daemon 状态后重试。");
    } finally {
      setSubmitting(false);
    }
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

          <NewThreadFields
            workspaceMode={workspaceMode}
            onWorkspaceModeChange={setWorkspaceMode}
            branches={branches}
            baseBranch={baseBranch}
            onBaseBranchChange={setBaseBranch}
            harnessId={harnessId}
            harnesses={harnesses}
            onHarnessChange={(next) => {
              setHarnessId(next);
              // A read-only Harness immediately drops workspace-write.
              setPermissionMode((current) => permissionModeForHarness(next, current));
            }}
            permissionMode={permissionMode}
            permissionOptions={permissionOptions}
            onPermissionModeChange={setPermissionMode}
            title={title}
            onTitleChange={setTitle}
            onSubmitTitle={() => void submit()}
            error={error}
          />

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
              onClick={() => void submit()}
              disabled={project === null || submitting}
              className="flex items-center gap-1 rounded-md bg-[#1D1D1F] px-3 py-1 text-[11.5px] text-white hover:bg-black disabled:opacity-40"
            >
              {submitting && <Loader2 size={11} className="animate-spin" />}
              创建 Thread
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
