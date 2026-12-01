import { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { FolderGit2, X } from "lucide-react";
import type { AgentDefinition, ProjectBinding, SquadDefinition } from "@kuro/core";
import {
  ProjectBindingFields,
  emptyBindingDraft,
  type BindingDraft,
} from "./ProjectBindingFields";
import { PrimaryButton, SecondaryButton, SectionLabel } from "./ui";
import { useModalA11y } from "./useModalA11y";

/**
 * Registers a local Git repository as a Project. The Daemon validates that the
 * path is a real standalone repository; this dialog only collects the binding
 * (a reusable Squad, a Solo Agent, and an optional worktree setup hook).
 */
export function NewProjectDialog({
  agents,
  squads,
  pending,
  error,
  onClose,
  onSubmit,
}: {
  agents: readonly AgentDefinition[];
  squads: readonly SquadDefinition[];
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (input: {
    name: string;
    path: string;
    mode: "solo" | "squad";
    agentId?: string;
    squadId?: string;
    setupHook?: string;
  }) => Promise<ProjectBinding | null>;
}) {
  const dialogRef = useModalA11y();
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [draft, setDraft] = useState<BindingDraft>(() =>
    emptyBindingDraft(agents, squads),
  );
  const [localError, setLocalError] = useState<string | null>(null);

  // The dialog can open before the Daemon asset load settles. Adopt the first
  // real defaults once, but never overwrite a choice the user already made.
  useEffect(() => {
    if (draft.agentId !== "" || draft.squadId !== "") return;
    if (agents.length === 0 && squads.length === 0) return;
    setDraft(emptyBindingDraft(agents, squads));
  }, [agents, squads, draft.agentId, draft.squadId]);

  const submit = async (): Promise<void> => {
    if (name.trim().length === 0 || path.trim().length === 0) {
      setLocalError("请填写 Project 名称与本地仓库路径。");
      return;
    }
    const binding =
      draft.mode === "squad"
        ? { squadId: draft.squadId }
        : { agentId: draft.agentId };
    if (
      (draft.mode === "squad" && draft.squadId.length === 0) ||
      (draft.mode === "solo" && draft.agentId.length === 0)
    ) {
      setLocalError(
        draft.mode === "squad" ? "请选择一个 Squad。" : "请选择一个 Solo Agent。",
      );
      return;
    }
    setLocalError(null);
    const created = await onSubmit({
      name: name.trim(),
      path: path.trim(),
      mode: draft.mode,
      ...binding,
      ...(draft.setupHook.trim().length > 0
        ? { setupHook: draft.setupHook.trim() }
        : {}),
    });
    if (created !== null) onClose();
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Overlay className="fixed inset-0 z-50 bg-[#1D1D1F]/20" />
      <Dialog.Content
        ref={dialogRef}
        aria-modal="true"
        aria-describedby={undefined}
        data-testid="new-project-dialog"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        className="fixed top-1/2 left-1/2 z-50 max-h-[90vh] w-full max-w-[520px] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-[#ECECE9] bg-white shadow-2xl"
      >
        <header className="flex items-center justify-between border-b border-[#F0F0ED] px-4 py-3">
          <div className="flex items-center gap-2">
            <FolderGit2 className="h-4 w-4 text-[#1D1D1F]" />
            <Dialog.Title className="text-[13px] font-semibold text-[#1D1D1F]">
              登记本地 Git 仓库为 Project
            </Dialog.Title>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭新建 Project">
            <X className="h-4 w-4 text-[#86868B]" />
          </button>
        </header>

        <div className="space-y-3 px-4 py-3">
          <label className="block">
            <SectionLabel>Project 名称</SectionLabel>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              aria-label="Project 名称"
              placeholder="Kuro"
              className="mt-1 w-full rounded-lg border border-[#E4E4E0] px-2.5 py-1.5 text-[12.5px] text-[#1D1D1F] placeholder-[#9A9AA0] focus:border-[#B8B8B3] focus:outline-none"
            />
          </label>
          <label className="block">
            <SectionLabel>本地仓库路径</SectionLabel>
            <input
              value={path}
              onChange={(event) => setPath(event.target.value)}
              aria-label="本地仓库路径"
              placeholder="/Users/you/Agent/my-repo"
              className="mt-1 w-full rounded-lg border border-[#E4E4E0] px-2.5 py-1.5 font-mono text-[11.5px] text-[#1D1D1F] placeholder-[#9A9AA0] focus:border-[#B8B8B3] focus:outline-none"
            />
          </label>
          <ProjectBindingFields
            agents={agents}
            squads={squads}
            draft={draft}
            onChange={setDraft}
          />
          {(localError ?? error) !== null && (
            <p className="text-[11.5px] text-[#B91C1C]" role="alert">
              {localError ?? error}
            </p>
          )}
          <p className="text-[10.5px] leading-relaxed text-[#9A9AA0]">
            Project 之后可以随时在 Solo 与 Squad 之间切换；Mission 始终在独立的
            Integration Branch 与 worktree 中执行。
          </p>
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-[#F0F0ED] px-4 py-3">
          <SecondaryButton onClick={onClose}>取消</SecondaryButton>
          <PrimaryButton
            testId="register-project"
            disabled={pending}
            onClick={() => void submit()}
          >
            登记 Project
          </PrimaryButton>
        </footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}
