import type {
  AgentPermissionMode,
  HarnessDescriptor,
  HarnessId,
  WorkspaceBranchInfo,
  WorkspaceMode,
} from "@kuro/core";
import { FIELD_CLASS, LABEL_CLASS } from "../common/fieldStyles";
import { Segmented, type SegmentedOption } from "../common/Segmented";
import { isImeComposing } from "../../lib/ime";

/**
 * The New-Thread form's field stack.
 *
 * Split out of `NewThreadDialog.tsx` so the dialog's own job stays narrow:
 * prefilling, resetting on a Project switch, and closing only after the Daemon
 * really created the Thread. Everything here is presentational.
 */
export const WORKSPACE_MODES: SegmentedOption<WorkspaceMode>[] = [
  { value: "worktree", label: "worktree", hint: "独立 Git worktree" },
  { value: "local", label: "local", hint: "直接使用项目目录" },
];

export interface NewThreadFieldsProps {
  workspaceMode: WorkspaceMode;
  onWorkspaceModeChange(next: WorkspaceMode): void;
  branches: WorkspaceBranchInfo | null;
  baseBranch: string;
  onBaseBranchChange(value: string): void;
  harnessId: HarnessId | null;
  harnesses: HarnessDescriptor[];
  onHarnessChange(next: HarnessId | null): void;
  permissionMode: AgentPermissionMode;
  permissionOptions: SegmentedOption<AgentPermissionMode>[];
  onPermissionModeChange(next: AgentPermissionMode): void;
  title: string;
  onTitleChange(value: string): void;
  onSubmitTitle(): void;
  error: string | null;
}

export function NewThreadFields(props: NewThreadFieldsProps) {
  const { branches } = props;
  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
      <div>
        <span className={LABEL_CLASS}>Workspace mode</span>
        <Segmented<WorkspaceMode>
          options={WORKSPACE_MODES}
          value={props.workspaceMode}
          onChange={props.onWorkspaceModeChange}
        />
      </div>

      {props.workspaceMode === "worktree" && (
        <div>
          <span className={LABEL_CLASS}>Base branch</span>
          <select
            value={props.baseBranch}
            onChange={(event) => props.onBaseBranchChange(event.target.value)}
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
          value={props.harnessId ?? ""}
          onChange={(event) =>
            props.onHarnessChange(
              event.target.value.length > 0
                ? (event.target.value as HarnessId)
                : null,
            )
          }
          aria-label="Harness"
          className={FIELD_CLASS}
        >
          {props.harnesses.length === 0 && <option value="">Project default</option>}
          {props.harnesses.map((descriptor) => (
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
          options={props.permissionOptions}
          value={props.permissionMode}
          onChange={props.onPermissionModeChange}
        />
      </div>

      <div>
        <span className={LABEL_CLASS}>Title (optional)</span>
        <input
          value={props.title}
          onChange={(event) => props.onTitleChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            // Confirming an IME candidate is not a submit (B#9).
            if (isImeComposing(event)) return;
            event.preventDefault();
            props.onSubmitTitle();
          }}
          placeholder="Refactor the auth middleware"
          aria-label="Thread title"
          className={FIELD_CLASS}
        />
      </div>

      {props.error !== null && (
        <p className="rounded-md bg-[#FFF7F7] px-2 py-1.5 text-[11px] text-[#8A1F1F]">
          {props.error}
        </p>
      )}
    </div>
  );
}
