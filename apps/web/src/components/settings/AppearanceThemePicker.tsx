import { useMemo, useSyncExternalStore, type CSSProperties } from "react";
import {
  APPEARANCE_THEME_IDS,
  APPEARANCE_THEMES,
  appearanceThemeOf,
  customizedThemeParts,
  type AppearanceThemeId,
  type AppearanceThemePart,
  type AppearanceThemeStyle,
} from "../../appearanceThemes.ts";
import {
  backgroundCssImage,
  documentAppearance,
  getBackground,
  setBackground,
  subscribeAppearance,
  subscribeBackground,
} from "../../backgrounds.ts";
import { tr, type TranslationKey } from "../../i18n/index.ts";
import { updateSettings, useStore } from "../../store.ts";
import { effectiveThemeStyle, findPalette, loadCustomThemes } from "../../theme.ts";
import { setUiSettings, useUiSettings } from "../../uiPrefs.ts";
import { Button, CheckIcon } from "../ui/index.ts";
import "./AppearanceThemePicker.css";

const THEME_COPY: Record<AppearanceThemeId, readonly [TranslationKey, TranslationKey]> = {
  polyth: ["settings.pages.appearanceThemePolyth", "settings.pages.appearanceThemePolythHint"],
  glass: ["settings.pages.appearanceThemeGlass", "settings.pages.appearanceThemeGlassHint"],
  paper: ["settings.pages.appearanceThemePaper", "settings.pages.appearanceThemePaperHint"],
  monolith: ["settings.pages.appearanceThemeMonolith", "settings.pages.appearanceThemeMonolithHint"],
};

const PART_COPY: Record<AppearanceThemePart, TranslationKey> = {
  look: "settings.pages.appearanceThemePartLook",
  controls: "settings.pages.appearanceThemePartControls",
  columns: "settings.pages.appearanceThemePartColumns",
  background: "settings.pages.appearanceThemePartBackground",
  transparency: "settings.pages.appearanceThemePartTransparency",
  lines: "settings.pages.appearanceThemePartLines",
};

/** The schematic each theme's card draws (AppearanceThemePicker.css). */
const THEME_PREVIEW: Record<AppearanceThemeId, string> = {
  polyth: "polyth",
  glass: "standard",
  paper: "paper",
  monolith: "monolith",
};

/** A theme is a preset: picking one writes its parts, and each of them stays
 *  an ordinary setting below (docs/dev/styles.md, "Themes"). The colour
 *  scheme, accent, window layout and text are not parts of a theme. An image
 *  the person added themselves is theirs: a theme never replaces it. */
export function pickAppearanceTheme(id: AppearanceThemeId): void {
  const theme = APPEARANCE_THEMES[id];
  setUiSettings({
    shellLook: theme.look,
    floatingColumns: theme.floatingColumns,
    glassEffect: theme.glassEffect,
    hideBorders: theme.hideBorders,
    topRailSurface: theme.topRailSurface,
  });
  updateSettings({ themeStyle: theme.style });
  if (getBackground().id !== "custom") setBackground(theme.background);
}

/** A schematic of the shell in the theme's own planes: navigator, the
 *  conversation with one prompt and a composer, and the tools column. It uses
 *  the active scheme's tokens, so it previews the theme in light or dark. */
function ThemePreview({ id }: { id: AppearanceThemeId }) {
  return (
    <span className="shell-look-preview" data-look={THEME_PREVIEW[id]} aria-hidden="true">
      <span className="slp-nav"><i /><i /><i /><i /></span>
      <span className="slp-main">
        <span className="slp-msg" />
        <span className="slp-text" />
        <span className="slp-text slp-text--short" />
        <span className="slp-composer" />
      </span>
      <span className="slp-rail"><i /><i /><i /></span>
    </span>
  );
}

/** The controls style in use: the stored one, or the scheme's own for a
 *  profile saved before style and colours split. */
function useControlsStyle(): AppearanceThemeStyle {
  const settings = useStore((s) => s.settings);
  // Imported schemes live in this browser; reread them when the scheme
  // changes so a scheme with its own controls resolves to them.
  const customs = useMemo(() => loadCustomThemes(), [settings.theme]);
  return effectiveThemeStyle(findPalette(settings.theme, customs), settings.themeStyle);
}

/** The theme this profile is on, read back from its interface style and
 *  controls (appearanceThemes.ts). */
export function useAppearanceThemeId(): AppearanceThemeId {
  return appearanceThemeOf(useUiSettings().shellLook, useControlsStyle());
}

export function AppearanceThemePicker() {
  const ui = useUiSettings();
  const background = useSyncExternalStore(subscribeBackground, getBackground, getBackground);
  const appearance = useSyncExternalStore(subscribeAppearance, documentAppearance, documentAppearance);
  const style = useControlsStyle();
  const current = appearanceThemeOf(ui.shellLook, style);
  const customized = customizedThemeParts(current, {
    look: ui.shellLook,
    style,
    floatingColumns: ui.floatingColumns,
    columnsApply: ui.shellLayout !== "classic",
    glassEffect: ui.glassEffect,
    hideBorders: ui.hideBorders,
    background: background.id,
  });
  return (
    <>
      <div className="shell-look-grid" role="group" aria-label={tr("settings.pages.appearanceTheme")}>
        {APPEARANCE_THEME_IDS.map((id) => {
          const [name, hint] = THEME_COPY[id];
          const selected = current === id;
          // Every card stands its window on the backdrop the theme brings.
          const wall = backgroundCssImage({ id: APPEARANCE_THEMES[id].background, customImage: "" }, appearance);
          return (
            <button
              type="button"
              key={id}
              className="shell-look-option"
              data-appearance-theme-option={id}
              aria-pressed={selected}
              onClick={() => pickAppearanceTheme(id)}
            >
              <span
                className="shell-look-stage"
                data-wall={wall === "none" ? undefined : ""}
                style={wall === "none" ? undefined : { "--slp-wall": wall } as CSSProperties}
              >
                <ThemePreview id={id} />
              </span>
              {selected && <span className="shell-look-check"><CheckIcon aria-hidden="true" /></span>}
              <span className="shell-look-copy">
                <strong>{tr(name)}</strong>
                <small>{tr(hint)}</small>
              </span>
            </button>
          );
        })}
      </div>
      {customized.length > 0 && (
        <p className="appearance-theme-note ui-meta" data-appearance-theme-customized={customized.join(" ")}>
          <span>
            {tr("settings.pages.appearanceThemeCustomized", {
              parts: customized.map((part) => tr(PART_COPY[part])).join(", "),
            })}
          </span>
          <Button size="sm" variant="ghost" onClick={() => pickAppearanceTheme(current)}>
            {tr("settings.pages.appearanceThemeReset")}
          </Button>
        </p>
      )}
    </>
  );
}
