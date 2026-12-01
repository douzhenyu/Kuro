import type { AgentDefinition, SquadDefinition } from "@kuro/core";
import { cn } from "../lib/cn";
import { SectionLabel } from "./ui";

export interface BindingDraft {
  mode: "solo" | "squad";
  agentId: string;
  squadId: string;
  setupHook: string;
}

/**
 * A reusable Squad is a user-authored composition. A GENERATED zero-member Squad
 * IS a Project's Solo binding (ADR-0006), so it never appears in the Squad
 * picker; choosing a Solo Agent is the honest way to bind one. A hand-authored
 * zero-member Squad is still the user's and stays selectable.
 */
export function reusableSquads(
  squads: readonly SquadDefinition[],
): SquadDefinition[] {
  return squads.filter((squad) => squad.generated !== true);
}

export function emptyBindingDraft(
  agents: readonly AgentDefinition[],
  squads: readonly SquadDefinition[],
): BindingDraft {
  const choices = reusableSquads(squads);
  const squad = choices.find((entry) => entry.members.length > 0);
  return {
    mode: squad !== undefined ? "squad" : "solo",
    agentId: squad?.leader ?? agents[0]?.id ?? "",
    squadId: squad?.id ?? "",
    setupHook: "",
  };
}

/** The reusable Squad / Solo Agent selector shared by registration and rebind. */
export function ProjectBindingFields({
  agents,
  squads,
  draft,
  onChange,
}: {
  agents: readonly AgentDefinition[];
  squads: readonly SquadDefinition[];
  draft: BindingDraft;
  onChange: (next: BindingDraft) => void;
}) {
  const squadChoices = reusableSquads(squads);
  const chooseMode = (mode: "solo" | "squad"): void => {
    if (mode === draft.mode) return;
    if (mode === "solo") {
      onChange({ ...draft, mode });
      return;
    }
    const squadId = squadChoices.some((squad) => squad.id === draft.squadId)
      ? draft.squadId
      : (squadChoices[0]?.id ?? "");
    onChange({ ...draft, mode, squadId });
  };

  return (
    <div className="space-y-2.5" data-testid="binding-fields">
      <div>
        <SectionLabel>绑定方式</SectionLabel>
        <div className="mt-1 flex items-center rounded-lg border border-[#E8E8E5] bg-[#F6F6F4] p-0.5">
          {(["solo", "squad"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => chooseMode(mode)}
              aria-pressed={draft.mode === mode}
              className={cn(
                "flex-1 rounded-md px-2.5 py-1.5 text-[12px] font-medium transition-colors",
                draft.mode === mode
                  ? "bg-white text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.06)] ring-1 ring-[#E4E4E0]"
                  : "text-[#6E6E73] hover:text-[#1D1D1F]",
              )}
            >
              {mode === "solo" ? "Solo Agent" : "Squad"}
            </button>
          ))}
        </div>
      </div>

      {draft.mode === "squad" ? (
        <label className="block">
          <SectionLabel>可复用 Squad</SectionLabel>
          <select
            value={draft.squadId}
            onChange={(event) =>
              onChange({ ...draft, squadId: event.target.value })
            }
            aria-label="选择 Squad"
            className="mt-1 w-full rounded-lg border border-[#E4E4E0] bg-white px-2.5 py-1.5 text-[12px] text-[#1D1D1F] focus:border-[#B8B8B3] focus:outline-none"
          >
            {squadChoices.length === 0 && (
              <option value="">（Home Repo 里还没有可复用的 Squad）</option>
            )}
            {squadChoices.map((squad) => (
              <option key={squad.id} value={squad.id}>
                {squad.name} · Leader {squad.leader} ·{" "}
                {squad.members.length > 0
                  ? `${squad.members.length} 名成员`
                  : "无下属成员（等同 Solo）"}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <label className="block">
          <SectionLabel>Solo Agent</SectionLabel>
          <select
            value={draft.agentId}
            onChange={(event) =>
              onChange({ ...draft, agentId: event.target.value })
            }
            aria-label="选择 Solo Agent"
            className="mt-1 w-full rounded-lg border border-[#E4E4E0] bg-white px-2.5 py-1.5 text-[12px] text-[#1D1D1F] focus:border-[#B8B8B3] focus:outline-none"
          >
            {agents.length === 0 && <option value="">（Home Repo 里还没有 Agent）</option>}
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name} · {agent.harness} ·{" "}
                {agent.permissionMode === "workspace-write" ? "可写" : "只读"}
              </option>
            ))}
          </select>
        </label>
      )}

      <label className="block">
        <SectionLabel>Worktree setup hook（可选）</SectionLabel>
        <input
          value={draft.setupHook}
          onChange={(event) =>
            onChange({ ...draft, setupHook: event.target.value })
          }
          aria-label="Worktree setup hook"
          placeholder="例如 ln -s ../.env .env"
          className="mt-1 w-full rounded-lg border border-[#E4E4E0] px-2.5 py-1.5 font-mono text-[11.5px] text-[#1D1D1F] placeholder-[#9A9AA0] focus:border-[#B8B8B3] focus:outline-none"
        />
      </label>
    </div>
  );
}
