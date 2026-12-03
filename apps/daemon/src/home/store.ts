import { HomeStoreMutationsV2 } from "./mutations.ts";

/**
 * The Brain v2 Home Repo store (`brain-v2.md` §2.1).
 *
 * Reads live in `home/reads.ts` and every write lives in `home/mutations.ts`;
 * this class is the single public surface both halves compose into. Nothing
 * outside `apps/daemon/src/home/` may touch a Home Repo file or Git ref directly.
 */
export class HomeStoreV2 extends HomeStoreMutationsV2 {}

export { HomeContextReadError, contextDocumentKind, contentRevision } from "./reads.ts";
export type {
  HomeStoreV2Options,
  HomeAgentV2,
  HomeSquadV2,
  SaveSquadBlueprintInput,
  SavedSquadBlueprint,
  MigrateHabitsResult,
} from "./reads.ts";
export type {
  HomeProjectV2, RegisterProjectInputV2, RegisterProjectResultV2, SaveAgentInputV2,
  ApplyEvolutionWriteInput, ApplyEvolutionWriteResult, SeedRuleInput, SeedRuleResult, HomeReposSnapshotV2,
} from "./types.ts";
