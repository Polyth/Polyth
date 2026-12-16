// Settings → Appearance → Window (shellLayout.ts): how the side columns and
// the top bar share a wide window, one row per choice. A choice that exists
// under one top bar only (the bar's shape, where its buttons go) opens as
// dependent rows under the Top bar row, so no option is shown for a window
// that does not draw it. Search, notifications and the account can leave
// the bar for a column under both full-height top bars. The mirror applies to every window and closes the
// rows.
import type { ReactNode } from "react";
import { commandHint, listCommands } from "../../commands.ts";
import { tr } from "../../i18n/index.ts";
import { useDocumentDirection } from "../../shellDirection.ts";
import {
  UI_DEFAULTS,
  setUiSettings,
  useUiSettings,
  type ShellBarDock,
  type ShellBarStyle,
  type ShellDockSide,
  type ShellLayout,
  type ShellTitlePlacement,
  type UiSettings,
} from "../../uiPrefs.ts";
import { BellIcon, FolderIcon, GlobeIcon, HeadingIcon, InfoIcon, SearchIcon, TerminalIcon } from "../ui/icons.ts";
import { Row, Seg, Toggle } from "./parts.tsx";

type ColumnsShape = "flush" | "floating";

/** What the Window section's Reset restores. The columns are a part of the
 *  theme (appearanceThemes.ts), so they go back to the theme's shape, not to
 *  a fixed one. */
type WindowPrefs = Pick<UiSettings,
  "shellLayout" | "shellBarStyle" | "shellToolsDock" | "shellActionsDock" | "shellBarActionsDock" | "shellTitle"
  | "mirrorLayout" | "statusBar">;

const WINDOW_DEFAULTS: WindowPrefs = {
  shellLayout: UI_DEFAULTS.shellLayout,
  shellBarStyle: UI_DEFAULTS.shellBarStyle,
  shellToolsDock: UI_DEFAULTS.shellToolsDock,
  shellActionsDock: UI_DEFAULTS.shellActionsDock,
  shellBarActionsDock: UI_DEFAULTS.shellBarActionsDock,
  shellTitle: UI_DEFAULTS.shellTitle,
  mirrorLayout: UI_DEFAULTS.mirrorLayout,
  statusBar: UI_DEFAULTS.statusBar,
};

export function windowIsDefault(ui: UiSettings, themeFloatingColumns: boolean): boolean {
  return ui.floatingColumns === themeFloatingColumns
    && (Object.keys(WINDOW_DEFAULTS) as Array<keyof WindowPrefs>).every((key) => ui[key] === WINDOW_DEFAULTS[key]);
}

export function resetWindow(themeFloatingColumns: boolean): void {
  setUiSettings({ ...WINDOW_DEFAULTS, floatingColumns: themeFloatingColumns });
}

/** A row label led by the buttons it places, so "Tools" needs no sentence. */
function PlaceLabel({ icons, children }: { icons: ReactNode; children: ReactNode }) {
  return (
    <span className="shell-layout-place">
      <span className="shell-layout-place-icons" aria-hidden="true">{icons}</span>
      {children}
    </span>
  );
}

/** Every settings item these rows render, for a group that hides them. */
export const WINDOW_LAYOUT_ITEMS = [
  "appearance.floatingColumns", "appearance.windowLayout", "appearance.shellBarStyle",
  "appearance.shellToolsDock", "appearance.shellActionsDock", "appearance.shellBarActionsDock",
  "appearance.shellTitle", "appearance.mirrorLayout",
] as const;

export function WindowLayoutRows() {
  const ui = useUiSettings();
  // The palette's own registered hint, so a custom binding shows through.
  const paletteCommand = listCommands().find((command) => command.id === "cmd.palette");
  const paletteHint = paletteCommand ? commandHint(paletteCommand) : undefined;
  // "Left" and "right" name the columns where they are on screen: a mirrored
  // shell or a right-to-left language puts the navigator on the right.
  const navigatorOnRight = ui.mirrorLayout !== (useDocumentDirection() === "rtl");
  const startLabel = tr(navigatorOnRight ? "settings.shellLayout.rightColumn" : "settings.shellLayout.leftColumn");
  const endLabel = tr(navigatorOnRight ? "settings.shellLayout.leftColumn" : "settings.shellLayout.rightColumn");
  const sides: Array<[ShellDockSide, string]> = [
    ["start", startLabel],
    ["end", endLabel],
    ["hidden", tr("settings.shellLayout.hide")],
  ];
  // The bar between the columns can keep them, so "In the bar" replaces
  // "Hide" there.
  const barDocks: Array<[ShellBarDock, string]> = [
    ["bar", tr("settings.shellLayout.inBar")],
    ["start", startLabel],
    ["end", endLabel],
  ];
  const actionsLabel = <PlaceLabel icons={<><SearchIcon /><BellIcon /></>}>{tr("settings.shellLayout.actions")}</PlaceLabel>;
  // A bar across the window sits on top of the columns, so they cannot stand
  // off its edges (shellLayout.ts): the row shows what is drawn and waits.
  const across = ui.shellLayout === "classic";
  const columns = tr("settings.shellLayout.columnsLabel");
  const topBar = tr("settings.shellLayout.topBar");
  const somethingHidden = ui.shellToolsDock === "hidden" || ui.shellActionsDock === "hidden" || ui.shellTitle === "hidden";
  return (
    <>
      <Row
        label={columns}
        hint={tr(across ? "settings.shellLayout.columnsAcrossHint" : "settings.shellLayout.columnsHint")}
        itemId="appearance.floatingColumns"
        disabled={across}
      >
        <Seg<ColumnsShape>
          value={!across && ui.floatingColumns ? "floating" : "flush"}
          label={columns}
          disabled={across}
          options={[
            ["flush", tr("settings.shellLayout.columnsFlush")],
            ["floating", tr("settings.shellLayout.columnsFloating")],
          ]}
          onChange={(shape) => setUiSettings({ floatingColumns: shape === "floating" })}
        />
      </Row>
      <Row label={topBar} hint={tr("settings.shellLayout.topBarHint")} itemId="appearance.windowLayout">
        <Seg<ShellLayout>
          value={ui.shellLayout}
          label={topBar}
          options={[
            ["bare", tr("settings.shellLayout.topBarNone")],
            ["columns", tr("settings.shellLayout.topBarBetween")],
            ["classic", tr("settings.shellLayout.topBarAcross")],
          ]}
          onChange={(shellLayout) => setUiSettings({ shellLayout })}
        />
      </Row>
      {ui.shellLayout === "columns" && (
        <div className="settings-subrow settings-dependent-rows">
          <Row
            label={tr("settings.shellLayout.barStyle")}
            hint={tr("settings.shellLayout.barStyleHint")}
            itemId="appearance.shellBarStyle"
          >
            <Seg<ShellBarStyle>
              value={ui.shellBarStyle}
              label={tr("settings.shellLayout.barStyle")}
              options={[
                ["spread", tr("settings.shellLayout.barSpread")],
                ["island", tr("settings.shellLayout.barIsland")],
              ]}
              onChange={(shellBarStyle) => setUiSettings({ shellBarStyle })}
            />
          </Row>
          <Row
            label={actionsLabel}
            hint={tr("settings.shellLayout.actionsAccountHint")}
            itemId="appearance.shellBarActionsDock"
          >
            <Seg<ShellBarDock>
              value={ui.shellBarActionsDock}
              label={tr("settings.shellLayout.actions")}
              options={barDocks}
              onChange={(shellBarActionsDock) => setUiSettings({ shellBarActionsDock })}
            />
          </Row>
        </div>
      )}
      {ui.shellLayout === "bare" && (
        <div className="settings-subrow settings-dependent-rows">
          <Row
            label={<PlaceLabel icons={<><FolderIcon /><GlobeIcon /><TerminalIcon /></>}>{tr("settings.shellLayout.tools")}</PlaceLabel>}
            itemId="appearance.shellToolsDock"
          >
            <Seg<ShellDockSide>
              value={ui.shellToolsDock}
              label={tr("settings.shellLayout.tools")}
              options={sides}
              onChange={(shellToolsDock) => setUiSettings({ shellToolsDock })}
            />
          </Row>
          <Row
            label={actionsLabel}
            itemId="appearance.shellActionsDock"
          >
            <Seg<ShellDockSide>
              value={ui.shellActionsDock}
              label={tr("settings.shellLayout.actions")}
              options={sides}
              onChange={(shellActionsDock) => setUiSettings({ shellActionsDock })}
            />
          </Row>
          <Row
            label={<PlaceLabel icons={<HeadingIcon />}>{tr("settings.shellLayout.chatTitle")}</PlaceLabel>}
            itemId="appearance.shellTitle"
          >
            <Seg<ShellTitlePlacement>
              value={ui.shellTitle}
              label={tr("settings.shellLayout.chatTitle")}
              options={[
                ["chat", tr("settings.shellLayout.titleOverChat")],
                ["hidden", tr("settings.shellLayout.hide")],
              ]}
              onChange={(shellTitle) => setUiSettings({ shellTitle })}
            />
          </Row>
          {/* Said only when it is true: nothing hidden, nothing to find. */}
          {somethingHidden && (
            <p className="shell-layout-note ui-meta">
              <InfoIcon aria-hidden="true" />
              <span>
                {tr("settings.shellLayout.hiddenNote")}
                {paletteHint && <>{" "}<kbd>{paletteHint}</kbd></>}
              </span>
            </p>
          )}
        </div>
      )}
      <Row
        label={tr("settings.pages.mirrorLayout")}
        hint={tr("settings.pages.mirrorLayoutHint")}
        itemId="appearance.mirrorLayout"
      >
        <Toggle
          on={ui.mirrorLayout}
          onChange={(mirrorLayout) => setUiSettings({ mirrorLayout })}
          label={tr("settings.pages.mirrorLayout")}
        />
      </Row>
    </>
  );
}
