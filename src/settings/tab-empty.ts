import { displayWidth } from "../text.js";
import type { Line } from "../watch-format.js";
import type { Key } from "../watch-state.js";
import type { Effect, SettingsData, Tab, TabId } from "./types.js";

/**
 * The placeholder every not-yet-built tab is made of: it lists nothing, edits nothing and says the
 * tab "coming in a later step". Later tasks replace only their own `tab-*.ts` file, exporting the
 * same name through their real implementation.
 */

export interface EmptyState {
  /** Marks the placeholder state; never changes. */
  placeholder: true;
}

export function emptyTab(id: TabId, title: string, needsRepo: boolean): Tab<EmptyState> {
  return {
    id,
    title,
    needsRepo,
    init(): EmptyState {
      return { placeholder: true };
    },
    refresh(state: EmptyState): EmptyState {
      return state;
    },
    reduce(state: EmptyState, _key: Key, _data: SettingsData): { state: EmptyState; effects: Effect[] } {
      return { state, effects: [] };
    },
    busy(): boolean {
      return false;
    },
    view(_state: EmptyState, _data: SettingsData, size: { width: number; height: number }): Line[] {
      const width = Math.max(1, Math.floor(size.width));
      const text = `${title}: coming in a later step`;
      const shown = displayWidth(text) > width ? `${title}: coming in a…` : text;
      return [[{ text: shown, style: "dim" }]];
    },
    hints(): string[] {
      return ["tab next tab  esc quit"];
    },
  };
}
