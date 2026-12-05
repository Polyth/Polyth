// Appearance leads each family of sizes with one control and keeps the exact
// per-part controls one click away: a percentage over every text size, and
// three presets for the rails. Pure, so the page and its tests share it.
import { DEFAULT_SETTINGS, TEXT_SIZE_MAX, TEXT_SIZE_MIN, type PolythSettings } from "../../settings.ts";
import { scaledTextSize, unscaledTextSize } from "../../textZoom.ts";
import {
  RAIL_SIZE_MAX,
  RAIL_SIZE_MIN,
  RAIL_SIZE_STEP,
  RAIL_SPACING_MAX,
  RAIL_SPACING_MIN,
  RAIL_SPACING_STEP,
  UI_DEFAULTS,
  type UiSettings,
} from "../../uiPrefs.ts";

/** Titles keep their own wider range; every other text size shares the
 *  store's TEXT_SIZE range. */
export const HEADER_SIZE_MIN = 14;
export const HEADER_SIZE_MAX = 48;

export type TextSizes = Pick<PolythSettings, "fontSize" | "chatFontSize">
  & Pick<UiSettings, "headerFontSize" | "subheaderFontSize" | "terminalFontSize" | "editorFontSize">;
export type TextSizeKey = keyof TextSizes;

/** One text size the person can set, named after what it changes on screen.
 *  `item` is its settings search / deep-link id. */
export interface TextPart {
  key: TextSizeKey;
  item: string;
  store: "product" | "ui";
  min: number;
  max: number;
  /** Drawn in the monospace face (code, terminal). */
  mono?: boolean;
}

/** In the order the preview reads them: the navigator (project names, then
 *  its chats), the conversation, titles, then code and the terminal. */
export const TEXT_PARTS: readonly TextPart[] = [
  { key: "subheaderFontSize", item: "appearance.subheaderFontSize", store: "ui", min: TEXT_SIZE_MIN, max: TEXT_SIZE_MAX },
  { key: "fontSize", item: "appearance.fontSize", store: "product", min: TEXT_SIZE_MIN, max: TEXT_SIZE_MAX },
  { key: "chatFontSize", item: "appearance.chatFontSize", store: "product", min: TEXT_SIZE_MIN, max: TEXT_SIZE_MAX },
  { key: "headerFontSize", item: "appearance.headerFontSize", store: "ui", min: HEADER_SIZE_MIN, max: HEADER_SIZE_MAX },
  { key: "editorFontSize", item: "appearance.editorFontSize", store: "ui", min: TEXT_SIZE_MIN, max: TEXT_SIZE_MAX, mono: true },
  { key: "terminalFontSize", item: "appearance.terminalFontSize", store: "ui", min: TEXT_SIZE_MIN, max: TEXT_SIZE_MAX, mono: true },
];

export const DEFAULT_TEXT_SIZES: TextSizes = {
  fontSize: DEFAULT_SETTINGS.fontSize,
  chatFontSize: DEFAULT_SETTINGS.chatFontSize,
  headerFontSize: UI_DEFAULTS.headerFontSize,
  subheaderFontSize: UI_DEFAULTS.subheaderFontSize,
  terminalFontSize: UI_DEFAULTS.terminalFontSize,
  editorFontSize: UI_DEFAULTS.editorFontSize,
};

/** What a part's row shows: the size the window draws at this percentage. */
export function drawnTextSize(sizes: TextSizes, part: TextPart, scale: number): number {
  return scaledTextSize(sizes[part.key], scale);
}

/** The drawn sizes a part's row offers at this percentage: exactly those whose
 *  stored size (drawn ÷ percentage) stays inside the part's own range. */
export function drawnTextRange(part: TextPart, scale: number): { min: number; max: number } {
  return {
    min: Math.ceil(part.min * scale / 100 - 1e-9),
    max: Math.floor(part.max * scale / 100 + 1e-9),
  };
}

/** The stored size for a part drawn at `drawn` px: the percentage stays
 *  where it is and only this part changes. */
export function storedTextSize(part: TextPart, drawn: number, scale: number): number {
  return Math.min(part.max, Math.max(part.min, unscaledTextSize(drawn, scale)));
}

/** True when any part was set on its own, so its row opens with the sizes. */
export function textPartsCustomized(sizes: TextSizes): boolean {
  return TEXT_PARTS.some((part) => sizes[part.key] !== DEFAULT_TEXT_SIZES[part.key]);
}

type RailSizes = Pick<UiSettings, "leftRailSize" | "rightRailSize" | "topRailSize" | "railSpacing">;
export type RailPreset = "compact" | "standard" | "large";
export const RAIL_PRESETS: readonly RailPreset[] = ["compact", "standard", "large"];

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** A preset moves every rail two size steps and the icon gap one spacing step
 *  away from the defaults; "standard" is the defaults themselves. */
const PRESET_STEPS: Record<RailPreset, number> = { compact: -1, standard: 0, large: 1 };

export function railPresetSizes(preset: RailPreset): RailSizes {
  const steps = PRESET_STEPS[preset];
  const size = (value: number) => clamp(value + steps * 2 * RAIL_SIZE_STEP, RAIL_SIZE_MIN, RAIL_SIZE_MAX);
  return {
    leftRailSize: size(UI_DEFAULTS.leftRailSize),
    rightRailSize: size(UI_DEFAULTS.rightRailSize),
    topRailSize: size(UI_DEFAULTS.topRailSize),
    railSpacing: clamp(UI_DEFAULTS.railSpacing + steps * RAIL_SPACING_STEP, RAIL_SPACING_MIN, RAIL_SPACING_MAX),
  };
}

/** The preset the rails currently match, or null for hand-set sizes. */
export function railPresetOf(sizes: RailSizes): RailPreset | null {
  return RAIL_PRESETS.find((preset) => {
    const target = railPresetSizes(preset);
    return (Object.keys(target) as Array<keyof RailSizes>).every((key) => sizes[key] === target[key]);
  }) ?? null;
}
