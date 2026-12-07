import { useEffect, useState } from "react";
import type {
  HarnessDescriptor,
  HarnessId,
  ProjectRecord,
  UpdateProjectInput,
} from "@kuro/core";
import * as Dialog from "@radix-ui/react-dialog";
import { FolderOpen, Trash2, X } from "lucide-react";
import { cn } from "../../lib/cn";
import { FIELD_CLASS, LABEL_CLASS } from "../common/fieldStyles";

/**
 * Project settings (`control-plane.md` §8.2).
 *
 * Registration is not a one-shot: a Project's display name, default Harness,
 * setup hook, and extra readable directories all change over a repository's
 * life. Removal is a two-click confirm because it takes every Thread with it.
 */
export interface ProjectSettingsDialogProps {
  project: ProjectRecord | null;
  harnesses: HarnessDescriptor[];
  canOpenPath: boolean;
  onOpenChange(open: boolean): void;
  onUpdate(projectId: string, input: UpdateProjectInput): void;
  onDelete(projectId: string): void;
  onOpenPath(path: string): void;
}

/** One-per-line or comma-separated, de-duplicated, blank lines dropped. */
export function parseSharedDirectories(raw: string): string[] {
  const seen = new Set<string>();
  for (const part of raw.split(/[\n,]/)) {
    const trimmed = part.trim();
    if (trimmed.length > 0) seen.add(trimmed);
  }
  return [...seen];
}

export function ProjectSettingsDialog(props: ProjectSettingsDialogProps) {
  const { project, harnesses, canOpenPath } = props;
  const [name, setName] = useState("");
  const [defaultHarness, setDefaultHarness] = useState<HarnessId | null>(null);
  const [setupHook, setSetupHook] = useState("");
  const [sharedDirectories, setSharedDirectories] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const projectId = project?.id ?? null;

  useEffect(() => {
    if (project === null) return;
    setName(project.name);
    setDefaultHarness(project.defaultHarness);
    setSetupHook(project.setupHook ?? "");
    setSharedDirectories(project.sharedDirectories.join("\n"));
    setConfirmDelete(false);
    setError(null);
  }, [projectId]);

  const save = () => {
    if (project === null) return;
    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
      setError("项目名不能为空。");
      return;
    }
    const hook = setupHook.trim();
    props.onUpdate(project.id, {
      name: trimmedName,
      ...(defaultHarness !== null ? { defaultHarness } : {}),
      setupHook: hook.length > 0 ? hook : null,
      sharedDirectories: parseSharedDirectories(sharedDirectories),
    });
    props.onOpenChange(false);
  };

  return (
    <Dialog.Root open={project !== null} onOpenChange={props.onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[80] bg-black/20" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed left-1/2 top-1/2 z-[90] flex max-h-[86vh] w-[460px] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border border-[#E1E1E5] bg-white shadow-[0_20px_60px_rgba(29,29,31,0.18)]"
        >
          <div className="flex items-center gap-2 border-b border-[#E7E7EA] px-4 py-2.5">
            <Dialog.Title className="text-[13px] font-semibold">
              Project Settings
            </Dialog.Title>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close project settings"
                className="ml-auto flex h-6 w-6 items-center justify-center rounded-md text-[#9A9AA0] hover:bg-[#F2F2F4] hover:text-[#1D1D1F]"
              >
                <X size={13} />
              </button>
            </Dialog.Close>
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
            <p className="-mt-1 truncate font-mono text-[10px] text-[#B0B0B6]">
              {project?.path ?? ""}
            </p>

            <div>
              <span className={LABEL_CLASS}>Name</span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                aria-label="Project name"
                className={FIELD_CLASS}
              />
            </div>

            <div>
              <span className={LABEL_CLASS}>Default harness</span>
              <select
                value={defaultHarness ?? ""}
                onChange={(event) =>
                  setDefaultHarness(
                    (event.target.value.length > 0
                      ? event.target.value
                      : null) as HarnessId | null,
                  )
                }
                aria-label="Default harness"
                className={FIELD_CLASS}
              >
                {harnesses.map((descriptor) => (
                  <option key={descriptor.id} value={descriptor.id}>
                    {descriptor.name}
                    {descriptor.installed ? "" : " (unavailable)"}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <span className={LABEL_CLASS}>Setup hook (optional)</span>
              <textarea
                value={setupHook}
                onChange={(event) => setSetupHook(event.target.value)}
                rows={3}
                placeholder="pnpm install"
                aria-label="Setup hook"
                className={cn(FIELD_CLASS, "resize-y font-mono text-[11px]")}
              />
            </div>

            <div>
              <span className={LABEL_CLASS}>Shared directories</span>
              <textarea
                value={sharedDirectories}
                onChange={(event) => setSharedDirectories(event.target.value)}
                rows={3}
                placeholder="/Users/me/.config/kuro"
                aria-label="Shared directories"
                className={cn(FIELD_CLASS, "resize-y font-mono text-[11px]")}
              />
              <p className="mt-1 text-[10px] text-[#9A9AA0]">
                每行一个，或用逗号分隔。
              </p>
            </div>

            {error !== null && (
              <p className="rounded-md bg-[#FFF7F7] px-2 py-1.5 text-[11px] text-[#8A1F1F]">
                {error}
              </p>
            )}
          </div>

          <div className="flex items-center gap-2 border-t border-[#E7E7EA] px-4 py-2.5">
            {canOpenPath && project !== null && (
              <button
                type="button"
                onClick={() => props.onOpenPath(project.path)}
                className="flex items-center gap-1 rounded-md border border-[#E1E1E5] px-2 py-1 text-[11px] text-[#3A3A40] hover:bg-[#F5F5F7]"
              >
                <FolderOpen size={11} /> Open Folder
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (project === null) return;
                if (!confirmDelete) {
                  setConfirmDelete(true);
                  return;
                }
                props.onDelete(project.id);
                props.onOpenChange(false);
              }}
              className={cn(
                "flex items-center gap-1 rounded-md border px-2 py-1 text-[11px]",
                confirmDelete
                  ? "border-[#B91C1C] bg-[#B91C1C] text-white hover:bg-[#931616]"
                  : "border-[#E1E1E5] text-[#B91C1C] hover:bg-[#FFF1F1]",
              )}
            >
              <Trash2 size={11} />
              {confirmDelete ? "Confirm remove" : "Remove Project"}
            </button>
            <span className="ml-auto" />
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
              onClick={save}
              className="rounded-md bg-[#1D1D1F] px-3 py-1 text-[11.5px] text-white hover:bg-black"
            >
              保存
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
