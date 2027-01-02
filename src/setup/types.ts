import type { Profile } from "../config.js";
import type { ListedModel, ModelListResult, ModelTestResult } from "../model-check.js";
import type { Mode } from "../state.js";
import type { Provider, ProviderId } from "../providers.js";

/** Where the key comes from. "saved" already works for the address; "env" and "other" are copied on Save. */
export type KeyChoice =
  | { from: "saved" | "env" | "other" | "none" | "login" }
  | { from: "typed"; value: string };

export type RoleChoice = { kind: "saved"; name: string } | { kind: "new"; model: ListedModel };

/** A provider with everything needed to ask it for models or to save one of them. */
export interface ProviderChoice {
  id: ProviderId;
  /** The address of a custom server. */
  baseUrl?: string;
  /** The key name a saved model of a custom server already uses. */
  tokenEnv?: string;
  key: KeyChoice;
}

export interface SetupAnswers {
  /** Absent when only saved models are used. Every new model in `roles` is this provider's. */
  provider?: ProviderChoice;
  /** Every role for a new repo; only the changed ones for a repo that had a config. */
  roles: Record<string, RoleChoice>;
  /** Absent: unchanged. */
  search?: boolean;
  mode?: Mode;
}

export interface SavedModel {
  profile: Profile;
  /** A key source works for it here. */
  usable: boolean;
  /** It is the repo's own model on an address this computer does not know: setup never contacts it. */
  unchecked?: boolean;
}

export interface SetupData {
  repoName: string;
  /** No `.harness/config.yaml` before this run. */
  newRepo: boolean;
  saved: Record<string, SavedModel>;
  /** Role to saved model name. */
  roles: Record<string, string | undefined>;
  search: boolean;
  /** The repo has an `exa` server of its own, not the one setup adds. */
  ownSearch?: boolean;
  mode: Mode;
  /** The mode chosen in a setup that stopped before it was set. */
  unfinishedMode?: Mode;
  keys: Partial<Record<ProviderId, "saved" | "env" | "other">>;
  providers: Provider[];
  warnings: string[];
}

/** What Save did; `failed` is the step that stopped it. */
export interface SaveReport {
  saved: string[];
  failed?: { what: string; message: string };
}

export type SetupEffect =
  | { type: "list"; id: number; provider: ProviderChoice }
  | { type: "test"; id: number; provider: ProviderChoice; model: ListedModel }
  | { type: "listSaved"; id: number; name: string }
  | { type: "findLocal"; id: number }
  | { type: "cancel"; id: number }
  | { type: "save"; answers: SetupAnswers }
  | { type: "quit" };

export type SetupEvent =
  | { type: "models"; id: number; result: ModelListResult }
  | { type: "tested"; id: number; result: ModelTestResult }
  | { type: "local"; id: number; addresses: string[] }
  | { type: "saved"; report: SaveReport };

export type SetupScreen = "picker" | "address" | "key" | "loading" | "page" | "models" | "forAll" | "done";
