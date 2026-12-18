import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  APPEARANCE_THEME_IDS,
  APPEARANCE_THEMES,
  appearanceThemeOf,
  customizedThemeParts,
  type AppearanceState,
  type AppearanceThemeId,
  type AppearanceThemeStyle,
} from "../src/appearanceThemes.ts";
import { BACKGROUND_PRESETS, DEFAULT_BACKGROUND_ID } from "../src/backgrounds.ts";
import { DEFAULT_SETTINGS } from "../src/settings.ts";
import { THEME_STYLE_CHOICES, effectiveThemeStyle, findPalette } from "../src/theme.ts";
import { SHELL_LOOKS, parseShellLook, parseUiSettings } from "../src/uiPrefs.ts";

const read = (relative: string) => readFile(new URL(relative, import.meta.url), "utf8");

const stateOf = (id: AppearanceThemeId, over: Partial<AppearanceState> = {}): AppearanceState => {
  const theme = APPEARANCE_THEMES[id];
  return {
    look: theme.look,
    style: theme.style,
    floatingColumns: theme.floatingColumns,
    columnsApply: true,
    glassEffect: theme.glassEffect,
    panelLines: theme.panelLines,
    background: theme.background,
    ...over,
  };
};

test("every theme is built from parts that exist, and reads back as itself", () => {
  assert.deepEqual(Object.keys(APPEARANCE_THEMES).sort(), [...APPEARANCE_THEME_IDS].sort());
  const presets = new Set<string>(BACKGROUND_PRESETS.map(({ id }) => id));
  for (const id of APPEARANCE_THEME_IDS) {
    const theme = APPEARANCE_THEMES[id];
    assert.ok(SHELL_LOOKS.includes(theme.look), `${id}: unknown interface style ${theme.look}`);
    assert.ok(THEME_STYLE_CHOICES.includes(theme.style), `${id}: unknown controls ${theme.style}`);
    assert.ok(presets.has(theme.background), `${id}: unknown background ${theme.background}`);
    assert.equal(appearanceThemeOf(theme.look, theme.style), id, `${id} does not read back as itself`);
    assert.deepEqual(customizedThemeParts(id, stateOf(id)), [], `${id} as designed is not customized`);
  }
  // Two themes never share the pair they are recognised by.
  const pairs = APPEARANCE_THEME_IDS.map((id) => `${APPEARANCE_THEMES[id].look}/${APPEARANCE_THEMES[id].style}`);
  assert.equal(new Set(pairs).size, pairs.length);
});

test("every stored combination of interface style and controls lands on a theme", () => {
  const nearest = (look: string, style: string) => appearanceThemeOf(look as never, style as AppearanceThemeStyle);
  for (const look of SHELL_LOOKS) {
    for (const style of THEME_STYLE_CHOICES) assert.ok(APPEARANCE_THEME_IDS.includes(nearest(look, style)), `${look}/${style}`);
  }
  // Polyth is the standard shell drawn with its own controls; any other
  // controls on the standard shell are a glass shell.
  assert.equal(nearest("standard", "fluent"), "polyth");
  for (const style of ["liquid-glass", "classic"]) assert.equal(nearest("standard", style), "glass", style);
  // Paper and Monolith are themes of their own whatever the controls.
  for (const style of THEME_STYLE_CHOICES) {
    assert.equal(nearest("paper", style), "paper", style);
    assert.equal(nearest("monolith", style), "monolith", style);
  }
});

test("a retired interface style is read as its nearest theme's", () => {
  const nearest = { air: "standard", obsidian: "standard", line: "paper", editorial: "paper", "monolith-reverse": "monolith" } as const;
  for (const [retired, look] of Object.entries(nearest)) assert.equal(parseShellLook(retired), look, retired);
  for (const look of SHELL_LOOKS) assert.equal(parseShellLook(look), look);
  for (const bogus of [undefined, "", "glass", "Paper", "constructor", "__proto__", 3]) assert.equal(parseShellLook(bogus), "standard", String(bogus));
});

test("a changed part is named, and nothing else is", () => {
  assert.deepEqual(customizedThemeParts("glass", stateOf("glass", { look: "paper" })), ["look"]);
  assert.deepEqual(customizedThemeParts("glass", stateOf("glass", { style: "classic" })), ["controls"]);
  assert.deepEqual(customizedThemeParts("polyth", stateOf("polyth", { floatingColumns: true })), ["columns"]);
  assert.deepEqual(customizedThemeParts("polyth", stateOf("polyth", { background: "drafting-grid", glassEffect: "matte" })), ["background", "transparency"]);
  assert.deepEqual(customizedThemeParts("paper", stateOf("paper", { panelLines: "strong" })), ["lines"]);
  assert.deepEqual(customizedThemeParts("paper", stateOf("paper", { panelLines: "faint" })), ["lines"]);
  // The Classic window layout has no floating columns, so the setting is not a difference there.
  assert.deepEqual(customizedThemeParts("polyth", stateOf("polyth", { floatingColumns: true, columnsApply: false })), []);
  // An image the person added is a changed background like any other.
  assert.deepEqual(customizedThemeParts("glass", stateOf("glass", { background: "custom" })), ["background"]);
});

test("picking a theme writes its parts and never replaces the person's own image", async () => {
  const picker = await read("../src/components/settings/AppearanceThemePicker.tsx");
  const pick = picker.slice(picker.indexOf("export function pickAppearanceTheme"), picker.indexOf("\n}\n", picker.indexOf("export function pickAppearanceTheme")));
  for (const part of ["shellLook: theme.look", "floatingColumns: theme.floatingColumns", "glassEffect: theme.glassEffect", "panelLines: theme.panelLines", "topRailSurface: theme.topRailSurface"]) {
    assert.ok(pick.includes(part), `the pick does not write ${part}`);
  }
  assert.match(pick, /updateSettings\(\{ themeStyle: theme\.style \}\);/);
  assert.match(pick, /if \(getBackground\(\)\.id !== "custom"\) setBackground\(theme\.background\);/);
  // The colour scheme, accent, window layout and text are not parts of a theme.
  assert.equal(/theme:|accentColor|shellLayout|fontFamily|fontSize/.test(pick), false, "a theme pick reaches past its parts");
});

test("every theme and every part is offered in Settings with translated copy", async () => {
  const [picker, en, uk] = await Promise.all([
    read("../src/components/settings/AppearanceThemePicker.tsx"),
    read("../src/i18n/locales/en.ts"),
    read("../src/i18n/locales/uk.ts"),
  ]);
  for (const id of APPEARANCE_THEME_IDS) assert.match(picker, new RegExp(`^\\s+${id}: \\["settings\\.pages\\.appearanceTheme`, "m"), id);
  const keys = [...picker.matchAll(/"(settings\.pages\.appearanceTheme[A-Za-z]*)"/g)].map((match) => match[1]!);
  assert.ok(keys.length >= 4 * 2 + 6 + 3, "the picker names every theme, every part, its title, note and reset");
  for (const key of keys) {
    assert.ok(en.includes(`"${key}":`), `en lacks ${key}`);
    assert.ok(uk.includes(`"${key}":`), `uk lacks ${key}`);
  }
});

test("the top bar's surface belongs to the theme: Settings has no row for it", async () => {
  const [layout, registry] = await Promise.all([
    read("../src/components/settings/WindowLayoutRows.tsx"),
    read("../src/settings/registry.ts"),
  ]);
  assert.equal(layout.includes("topRailSurface"), false);
  assert.equal(registry.includes("appearance.topRailSurface"), false);
  // Controls are part of a theme too: no separate section or search entry.
  assert.equal(registry.includes('id: "appearance.style"'), false);
});

test("a fresh install is the Polyth theme as designed", () => {
  const ui = parseUiSettings(null);
  const style = effectiveThemeStyle(findPalette(DEFAULT_SETTINGS.theme), DEFAULT_SETTINGS.themeStyle);
  assert.equal(appearanceThemeOf(ui.shellLook, style), "polyth");
  assert.deepEqual(customizedThemeParts("polyth", {
    look: ui.shellLook,
    style,
    floatingColumns: ui.floatingColumns,
    columnsApply: ui.shellLayout !== "classic",
    glassEffect: ui.glassEffect,
    panelLines: ui.panelLines,
    background: DEFAULT_BACKGROUND_ID,
  }), []);
  assert.equal(ui.topRailSurface, APPEARANCE_THEMES.polyth.topRailSurface);
  // The Polyth scheme is the one made for the theme's controls.
  assert.equal(findPalette(DEFAULT_SETTINGS.theme).style, APPEARANCE_THEMES.polyth.style);
});
