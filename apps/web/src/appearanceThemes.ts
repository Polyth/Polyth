import type { BackgroundId, BackgroundPresetId } from "./backgrounds.ts";
import type { ThemeStyleChoice } from "./theme.ts";
import type { GlassEffect, ShellLook, TopRailSurface } from "./uiPrefs.ts";

/** A theme is the whole window chosen at once (Settings → Appearance →
 *  Theme): an interface style, the controls drawn with it and the parts that
 *  give it its character. It is a preset, not a mode: picking one writes the
 *  parts below, and every part stays an ordinary setting the person can
 *  change afterwards (`customizedThemeParts` names the ones that differ).
 *
 *  Nothing new is stored. The theme a profile is on is read back from its
 *  interface style and controls (`appearanceThemeOf`), so a profile saved
 *  before themes existed, or by an older client, lands on the nearest theme
 *  and keeps drawing exactly what it drew. */
export type AppearanceThemeId = "polyth" | "glass" | "paper" | "monolith";
/** Settings order: the quiet default first. */
export const APPEARANCE_THEME_IDS: readonly AppearanceThemeId[] = ["polyth", "glass", "paper", "monolith"];

/** A concrete controls style: a recipe, or `classic` (no recipe). */
export type AppearanceThemeStyle = Exclude<ThemeStyleChoice, "auto">;

export interface AppearanceTheme {
  /** The interface style in shellLooks.css. */
  readonly look: ShellLook;
  /** The controls drawn with it (`html[data-theme-style]`). */
  readonly style: AppearanceThemeStyle;
  readonly floatingColumns: boolean;
  readonly glassEffect: GlassEffect;
  readonly hideBorders: boolean;
  readonly background: BackgroundPresetId;
  /** How a top bar meets the workspace. The theme owns it: there is no row. */
  readonly topRailSurface: TopRailSurface;
}

export const APPEARANCE_THEMES: Readonly<Record<AppearanceThemeId, AppearanceTheme>> = {
  // Flat and quiet: flush columns on the scheme's own colour, no backdrop.
  polyth: { look: "standard", style: "fluent", floatingColumns: false, glassEffect: "off", hideBorders: true, background: "none", topRailSurface: "flat" },
  // Floating glass islands over a backdrop.
  glass: { look: "standard", style: "liquid-glass", floatingColumns: true, glassEffect: "matte", hideBorders: true, background: "signal-bloom", topRailSurface: "floating" },
  // One sheet: type and rules instead of panels.
  paper: { look: "paper", style: "classic", floatingColumns: false, glassEffect: "off", hideBorders: true, background: "none", topRailSurface: "flat" },
  // Deep chrome with the conversation on a raised sheet.
  monolith: { look: "monolith", style: "classic", floatingColumns: false, glassEffect: "off", hideBorders: true, background: "none", topRailSurface: "flat" },
};

/** The theme a profile is on. Total over every stored combination: an
 *  interface style or a controls style that no theme owns reads as the
 *  nearest one, with the difference reported by `customizedThemeParts`. */
export function appearanceThemeOf(look: ShellLook, style: AppearanceThemeStyle): AppearanceThemeId {
  if (look === "paper" || look === "line" || look === "editorial") return "paper";
  if (look === "monolith" || look === "monolith-reverse") return "monolith";
  // Standard, Air and Obsidian are glass shells; Polyth is the standard shell
  // drawn with its own (Fluent) controls.
  return look === "standard" && style === "fluent" ? "polyth" : "glass";
}

/** A part of a theme the person can change on its own. */
export type AppearanceThemePart = "look" | "controls" | "columns" | "transparency" | "lines" | "background";

export interface AppearanceState {
  readonly look: ShellLook;
  readonly style: AppearanceThemeStyle;
  readonly floatingColumns: boolean;
  /** False under the Classic window layout, which has no floating columns. */
  readonly columnsApply: boolean;
  readonly glassEffect: GlassEffect;
  readonly hideBorders: boolean;
  readonly background: BackgroundId;
}

/** The parts that no longer match the theme, in page order. Empty means the
 *  window is the theme as designed. */
export function customizedThemeParts(id: AppearanceThemeId, state: AppearanceState): AppearanceThemePart[] {
  const theme = APPEARANCE_THEMES[id];
  const parts: AppearanceThemePart[] = [];
  if (state.look !== theme.look) parts.push("look");
  if (state.style !== theme.style) parts.push("controls");
  if (state.columnsApply && state.floatingColumns !== theme.floatingColumns) parts.push("columns");
  if (state.background !== theme.background) parts.push("background");
  if (state.glassEffect !== theme.glassEffect) parts.push("transparency");
  if (state.hideBorders !== theme.hideBorders) parts.push("lines");
  return parts;
}
