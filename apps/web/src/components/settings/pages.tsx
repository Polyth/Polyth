// The simpler settings pages: General, Appearance, Chat, Notifications,
// Behavior, Projects, Agents, MCP, and About.
import { rootProjects } from "@polyth/contracts";
import { rootProjectId } from "../../privateRoom.ts";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type CSSProperties, type ReactNode } from "react";
import {
  openSettingsPage,
  setUiError,
  updateSettings,
  useStore,
} from "../../store.ts";
import { useOrderedProjects } from "../../projectRecency.ts";
import { deviceLooksWeak, setDeviceEffects, useDeviceEffects, type DeviceEffects } from "../../deviceTier.ts";
import { RAIL_SIZE_MAX, RAIL_SIZE_MIN, RAIL_SIZE_STEP, RAIL_SPACING_MAX, RAIL_SPACING_MIN, RAIL_SPACING_STEP, UI_DEFAULTS, setUiSettings, useUiSettings, type GlassEffect, type PanelLines, type StatusBarMode, type SwipeNavigationMode } from "../../uiPrefs.ts";
import { ROW_SWIPE_ACTION_IDS, ROW_SWIPE_MAX_ACTIONS, type RowSwipeActionId } from "../mobile/sessionRowSwipe.ts";
import { isAppearanceSyncEnabled, setAppearanceSyncEnabled, subscribeAppearanceSync } from "../../settingsSync.ts";
import { projectIsolatesByDefault, projectIsolationLevel } from "@polyth/contracts";
import { DEFAULT_SETTINGS, friendlyError, INTERFACE_FONTS, interfaceFontLabel } from "../../settings.ts";
import { TEXT_SCALE_DEFAULT, TEXT_SCALE_MAX, TEXT_SCALE_MIN, TEXT_SCALE_STEP } from "../../textZoom.ts";
import { requestNotifyPermission } from "../../notify.ts";
import { getHapticsMode, hapticsReach, setHapticsMode, subscribeHapticsMode, tapFeedback, type HapticsMode } from "../../haptics.ts";
import { DEFAULT_NOTIFY_TEMPLATE, renderTemplate } from "../../notifications.ts";
import {
  describePushTest, disablePush, enablePush, reconcilePushSubscription, pushUnsupportedReason, sendTestPush,
} from "../../push.ts";
import { api } from "@polyth/session/web-api";
import { desktopBridge, onServerHostSurface } from "../../desktopBridge.ts";
import { confirmAlert } from "../../alerts.ts";
import { CheckGroup, defineSettingsDocument, EmptyState, ErrorState, PageHead, ResetLink, Row, Section, Seg, SettingsConflictNote, SizeStepper, Toggle, useSettingsDocument } from "./parts.tsx";
import CompactShortcutsEditor, { CompactShortcutsReset } from "./CompactShortcutsEditor.tsx";
import { VoiceCuesSection } from "./VoiceCuesSection.tsx";
import AccentColorPicker from "./AccentColorPicker.tsx";
import { WindowLayoutRows, WINDOW_LAYOUT_ITEMS, resetWindow, windowIsDefault } from "./WindowLayoutRows.tsx";
import { blocksOnDevice, OtherDevicesSection, useSettingsDevice, type DeviceBlock } from "./OtherDevicesSection.tsx";
import {
  DEFAULT_TEXT_SIZES, RAIL_PRESETS, TEXT_PARTS, drawnTextRange, drawnTextSize, railPresetOf, railPresetSizes,
  storedTextSize, textPartsCustomized, type RailPreset, type TextPart, type TextSizes,
} from "./appearanceSizes.ts";
import { TextSizePreview } from "./TextSizePreview.tsx";
import { COMPACT_SHORTCUTS_SETTINGS_ITEM } from "../../compactHeaderFit.ts";
import { removeProject, saveProjectDefaultsOptimistic } from "../../init.ts";
import ProjectCleanupSections from "./ProjectCleanupSections.tsx";
import ProjectFolderDialog from "../ProjectFolderDialog.tsx";
import { parseMcpServersJson, type McpImportResult } from "../../mcpImport.ts";
import {
  ACCENT_SWATCHES, FEATURED_SCHEME_IDS, PRESET_THEMES, accentRoles, addCustomTheme, applyTheme, effectiveThemeStyle, exportThemeJson,
  findPalette, loadCustomThemes, parseThemeJson, termAnsiPalette, themeContrastIssues, reapplyTheme, removeCustomTheme, resolveTheme,
  type AccentSwatchId, type AppearanceMode, type ThemeLook, type ThemeSpec, type ThemeTokens,
} from "../../theme.ts";
import type {
  HarnessSelection,
  HarnessSnapshot,
  McpServerDto,
  McpTransport,
  ModelRef,
  Project,
  ProjectDefaults,
  ReleaseDownloadsDto,
  ServerAutoUpdateDto,
  SystemInfoDto,
} from "@polyth/contracts";
import type { SettingsNavigationTarget } from "@polyth/web-sdk";
import ModelPicker from "@polyth/models/model-picker";
import { modelSupportsTextWorkflow } from "../../composer/discovery.ts";
import { getLocale, getLocalePreference, LOCALES, LOCALE_NAMES, setLocale, systemLocale, tr, type LocalePreference, type TranslationKey } from "../../i18n/index.ts";
import {
  projectRemembersModelSelection,
  resolveSessionDefaultModel,
  useSessionDefaults,
} from "../../sessionDefaults.ts";
import { Badge, Button, IconButton, Popover, ProjectPicker, Select, TextInput, Textarea } from "../ui/index.ts";
import { useShellMode } from "../../responsiveShell.ts";
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, DeleteIcon, EditIcon, PlusIcon, SearchIcon } from "../ui/icons.ts";
import { BackgroundPicker } from "../BackgroundPicker.tsx";
import { ViewTabsSettingsButton } from "../HeaderViewTabs.tsx";
import { APP_ICON_CHOICES, appIconSurface, getAppIcon, setAppIcon, subscribeAppIcon, type AppIconChoice } from "../../appIcon.ts";
import { AppearanceThemePicker, useAppearanceThemeId } from "./AppearanceThemePicker.tsx";
import { APPEARANCE_THEMES } from "../../appearanceThemes.ts";
import ProjectAppearanceDialogCore from "../ProjectAppearanceDialogCore.tsx";
import ProjectAppearanceDialog from "../ProjectAppearanceDialog.tsx";
import { listProjectSettings, subscribeProjectSettings } from "../../projectSettings.ts";
import { SHARED_PRESENTATION_SCOPE, useProjectInterfaceMode, type ProjectInterfaceMode } from "../../projectInterfaceScope.ts";
import { chooseProjectInterface, copyProjectPresentationToShared } from "../../projectPresentationSync.ts";
import { mobileRailScopeKey, mobileRailSpaceId, parseMobileRail, readMobileRail, writeMobileRail } from "../../composer/mobileRail.ts";
import { useSpaces } from "../../spaces.ts";
import { isPackageEnabled, subscribePackages } from "../../packages/registry.ts";
import {
  setWorkspaceCanvasEnabledForProject,
  subscribeWorkspaceCanvasEnabled,
  workspaceCanvasEnabledForProject,
} from "../../widgets/workspaceMode.ts";
import {
  setWorkbenchProfileOfferedForProject,
  subscribeWorkbenchProfileOffers,
  useOptionalWorkbenchProfiles,
  workbenchProfileOfferedForProject,
} from "../../workbench/profileNavigation.ts";
import {
  disableNativePushForCurrentAccount,
  enableNativePushForCurrentAccount,
  nativePushSettingsAvailable,
  nativePushSettingsStatus,
} from "../../nativePush.ts";

const SKIN_FILE_MAX_BYTES = 256 * 1024;
const ANSI_NAMES = [
  "settings.pages.ansiBlack", "settings.pages.ansiRed", "settings.pages.ansiGreen", "settings.pages.ansiYellow",
  "settings.pages.ansiBlue", "settings.pages.ansiMagenta", "settings.pages.ansiCyan", "settings.pages.ansiWhite",
] as const;
/** Localised accessible name of ANSI slot 0-15 (8-15 are the bright set). */
export function ansiSlotName(index: number): string {
  const base = tr(ANSI_NAMES[index % 8]!);
  return index < 8 ? base : tr("settings.pages.ansiBright", { name: base });
}
/** Advisory contrast summary for a skin, e.g. "text/bg 2.1:1 < 4.5:1". */
function contrastSummary(theme: ThemeSpec): string {
  const issues = themeContrastIssues(theme);
  return issues.length
    ? tr("settings.pages.themeContrastWarning", { issues: issues.map((i) => `${i.pair} ${i.ratio}:1 < ${i.min}:1`).join(", ") })
    : "";
}

/** The 16-slot terminal palette of a skin draft. Editing a slot writes an
 *  explicit `ansi` list into the draft JSON; reset removes it so the palette
 *  derives from the skin tokens again. */
function TerminalPaletteEditor({ theme, onChange }: { theme: ThemeSpec; onChange: (ansi: string[] | undefined) => void }) {
  const palette = termAnsiPalette(theme);
  const hintId = "theme-ansi-hint";
  return (
    <fieldset className="theme-ansi" aria-describedby={hintId}>
      <legend>{tr("settings.pages.terminalPalette")}</legend>
      <p className="theme-ansi-hint" id={hintId}>{tr("settings.pages.terminalPaletteHint")}</p>
      <div className="theme-ansi-grid">
        {palette.map((color, index) => (
          <label key={index} className="theme-ansi-swatch" style={{ "--theme-ansi": color } as CSSProperties} title={`${ansiSlotName(index)} · ${color}`}>
            <input
              type="color"
              value={color.toLowerCase()}
              aria-label={`${ansiSlotName(index)} (${index})`}
              onChange={(event) => onChange(palette.map((value, slot) => slot === index ? event.target.value : value))}
            />
            <span aria-hidden="true">{index}</span>
          </label>
        ))}
      </div>
      <Button size="sm" variant="ghost" disabled={!theme.ansi} onClick={() => onChange(undefined)}>{tr("settings.pages.useDerivedPalette")}</Button>
    </fieldset>
  );
}

function ThemeSwatches({ theme }: { theme: ThemeSpec }) {
  return (
    <span className="theme-swatches" aria-hidden="true">
      <i style={{ background: theme.tokens.bg }} />
      <i style={{ background: theme.tokens.panel }} />
      <i style={{ background: theme.tokens.accent }} />
      <i style={{ background: theme.tokens.text }} />
    </span>
  );
}

/** A scheme in miniature: its panel beside its page, two lines of its text
 *  and its accent. Painted with the scheme's own colours, never the page's,
 *  so a row of them compares the schemes and nothing else. */
function SchemeChip({ tokens }: { tokens: ThemeTokens }) {
  return (
    <span
      className="scheme-chip"
      aria-hidden="true"
      style={{
        "--scheme-bg": tokens.bg,
        "--scheme-panel": tokens.panel,
        "--scheme-text": tokens.text,
        "--scheme-muted": tokens.muted,
        "--scheme-accent": tokens.accent,
        "--scheme-border": tokens.border,
      } as CSSProperties}
    >
      <i className="scheme-chip-panel" />
      <span className="scheme-chip-page"><i /><i /><b /></span>
    </span>
  );
}

export function GeneralPage({ settingsTarget }: { settingsTarget?: SettingsNavigationTarget } = {}) {
  const settings = useStore((s) => s.settings);
  const ui = useUiSettings();
  const device = useSettingsDevice();
  const languageOptions: { value: LocalePreference; label: string }[] = [
    { value: "system", label: tr("settings.pages.languageSystem", { language: LOCALE_NAMES[systemLocale()] }) },
    ...LOCALES.map((locale) => ({ value: locale, label: LOCALE_NAMES[locale] })),
  ];
  const languagePreference = getLocalePreference();
  const gesturesGroup = tr("settings.pages.gesturesGroup");
  // How the touch shells answer a swipe: behaviour, not appearance. Screen
  // swipes work in the phone and tablet shells (shellSwipe.ts); chat-row
  // swipes belong to the phone Navigator (Navigation.tsx, MobileNavigator).
  const gestures: DeviceBlock[] = [
    {
      devices: ["phone", "tablet"],
      labels: [tr("settings.pages.swipeNavigation")],
      items: ["general.swipeNavigation"],
      render: () => (
        <Row label={tr("settings.pages.swipeNavigation")} hint={tr("settings.pages.swipeNavigationHint")} itemId="general.swipeNavigation">
          <Seg<SwipeNavigationMode>
            label={tr("settings.pages.swipeNavigation")}
            value={ui.swipeNavigation}
            options={[
              ["surface", tr("settings.pages.swipeNavigationSurface")],
              ["edge", tr("settings.pages.swipeNavigationEdge")],
              ["off", tr("settings.pages.swipeNavigationOff")],
            ]}
            onChange={(swipeNavigation) => setUiSettings({ swipeNavigation })}
          />
        </Row>
      ),
    },
    {
      devices: ["phone"],
      labels: [tr("settings.devices.rowSwipes")],
      items: ["general.rowSwipeLeading", "general.rowSwipeTrailing", "general.rowSwipeFull"],
      render: () => (
        <>
          {/* Quick actions of the Navigator's chat rows. Order is kept: the first is the full-swipe action. */}
          {(["Leading", "Trailing"] as const).map((side) => {
            const key = side === "Leading" ? "rowSwipeLeading" : "rowSwipeTrailing";
            const otherKey = side === "Leading" ? "rowSwipeTrailing" : "rowSwipeLeading";
            const label = side === "Leading" ? tr("settings.pages.rowSwipeLeading") : tr("settings.pages.rowSwipeTrailing");
            const current = ui[key];
            return (
              <Row key={side} label={label} hint={tr("settings.pages.rowSwipeHint")} itemId={`general.rowSwipe${side}`}>
                <CheckGroup<RowSwipeActionId>
                  label={label}
                  value={current}
                  columns={2}
                  options={ROW_SWIPE_ACTION_IDS.map((id) => ({ id, label: rowSwipeActionLabel(id) }))}
                  onChange={(next) => {
                    const kept = current.filter((id) => next.includes(id));
                    const added = next.filter((id) => !current.includes(id));
                    const chosen = [...kept, ...added].slice(0, ROW_SWIPE_MAX_ACTIONS);
                    // One action lives on one side.
                    setUiSettings({ [key]: chosen, [otherKey]: ui[otherKey].filter((id) => !chosen.includes(id)) });
                  }}
                />
              </Row>
            );
          })}
          <Row label={tr("settings.pages.rowSwipeFull")} hint={tr("settings.pages.rowSwipeFullHint")} itemId="general.rowSwipeFull">
            <Toggle on={ui.rowSwipeFull} onChange={(rowSwipeFull) => setUiSettings({ rowSwipeFull })} label={tr("settings.pages.rowSwipeFull")} />
          </Row>
        </>
      ),
    },
  ];
  const gesturesHere = blocksOnDevice(gestures, device);
  return (
    <>
      <PageHead title={tr("settings.pages.general")} blurb={tr("settings.pages.applicationBasicsAndBrowserLocalBehavior")} />
      <Section title={tr("settings.pages.interfaceGroup")}>
        <Row label={tr("common.language")} hint={tr("settings.pages.languageReloadHint")} itemId="general.language">
          <Select
            label={languageOptions.find((option) => option.value === languagePreference)?.label ?? LOCALE_NAMES[getLocale()]}
            value={languagePreference}
            ariaLabel={tr("common.language")}
            options={languageOptions}
            onChange={(preference) => {
              // Persist happens after the catalog chunk loads; reload only once
              // the new locale is durable, else the reload races the write.
              void setLocale(preference as LocalePreference).then(() => window.location.reload());
            }}
          />
        </Row>
        <Row label={tr("settings.pages.productName")} hint={tr("settings.pages.productNameHint")} itemId="general.productName">
          <TextInput
            uiSize="sm"
            value={settings.productName}
            placeholder="Polyth"
            aria-label={tr("settings.pages.productName")}
            onChange={(e) => updateSettings({ productName: e.target.value })}
            onBlur={() => { if (!settings.productName.trim()) updateSettings({ productName: "Polyth" }); }}
          />
        </Row>
        <Row label={tr("settings.pages.relativeTimestamps")} hint={tr("settings.pages.showSessionActivityAs2mAgoInstead")} itemId="general.relativeTime">
          <Toggle on={settings.relativeTime} onChange={(relativeTime) => updateSettings({ relativeTime })} label={tr("settings.pages.relativeTimestamps")} />
        </Row>
      </Section>
      {gesturesHere.length > 0 && <Section title={gesturesGroup}>{gesturesHere}</Section>}
      <OtherDevicesSection device={device} blocks={gestures} target={settingsTarget?.itemId} />
    </>
  );
}

function rowSwipeActionLabel(id: RowSwipeActionId): string {
  if (id === "pin") return tr("sidebar.sessionlist.pinToTop");
  if (id === "archive") return tr("common.archive");
  if (id === "mute") return tr("sidebar.sessionlist.muteConversation");
  return tr("common.delete");
}

const ACCENT_NAMES = {
  blue: "settings.pages.accentBlue",
  purple: "settings.pages.accentPurple",
  pink: "settings.pages.accentPink",
  red: "settings.pages.accentRed",
  orange: "settings.pages.accentOrange",
  yellow: "settings.pages.accentYellow",
  green: "settings.pages.accentGreen",
  graphite: "settings.pages.accentGraphite",
  teal: "settings.pages.accentTeal",
} as const satisfies Record<AccentSwatchId, string>;

// Colour mode, colour scheme and accent are independent of the theme and of
// each other: any scheme is drawn in any theme, and the accent recolours
// whichever scheme is chosen. Hovering a scheme or an accent applies it live;
// leaving re-applies the saved pick.
function ThemeSection() {
  const settings = useStore((s) => s.settings);
  const [customs, setCustoms] = useState<ThemeSpec[]>(() => loadCustomThemes());
  const [json, setJson] = useState("");
  const [jsonError, setJsonError] = useState("");
  const [jsonWarning, setJsonWarning] = useState("");
  const [jsonPreviewing, setJsonPreviewing] = useState(false);
  const skinFileRef = useRef<HTMLInputElement>(null);
  const accentTriggerRef = useRef<HTMLButtonElement>(null);
  const [accentPickerOpen, setAccentPickerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [ownOpen, setOwnOpen] = useState(false);
  const ownId = useId();
  const phone = useShellMode() === "phone";
  const themeTriggerRef = useRef<HTMLButtonElement>(null);
  // Each apply repaints ~35 CSS variables and notifies canvas consumers, so
  // hover preview is debounced on one shared timer: sweeping across the list
  // coalesces to a single apply per pause and a single restore on exit,
  // instead of an apply + restore per crossed row.
  const previewTimer = useRef<number | null>(null);
  const previewApplied = useRef(false);
  const systemDark = typeof matchMedia === "function"
    ? matchMedia("(prefers-color-scheme: dark)").matches
    : true;
  const currentPalette = findPalette(settings.theme, customs);
  const currentStyle = effectiveThemeStyle(currentPalette, settings.themeStyle);
  // A record from before style and colours split draws each palette in its
  // own style. The first choice made here pins the style it shows, so a
  // colour scheme never brings a different style along.
  const pinnedStyle = settings.themeStyle === "auto" ? { themeStyle: currentStyle } : {};
  const resolveWith = (theme: ThemeSpec, look: ThemeLook = {}) => resolveTheme(theme.id, settings.appearanceMode, {
    custom: customs,
    systemDark,
    style: currentStyle,
    accent: settings.accentColor,
    ...look,
  });
  const effective = (theme: ThemeSpec) => resolveWith(theme);
  // Swatches show a palette's own colours, not the accent laid over it.
  const paletteView = (theme: ThemeSpec) => resolveWith(theme, { accent: "" });
  // An unsaved draft is not in `customs` yet, so resolving it by id alone
  // would fall back to the default theme. It previews as an import lands: in
  // its own style when it names one, with its own accent.
  const effectiveDraft = (theme: ThemeSpec) => resolveTheme(theme.id, settings.appearanceMode, {
    custom: [theme, ...customs],
    systemDark,
    style: theme.style ?? currentStyle,
  });
  const schedulePreview = (action: () => void) => {
    if (previewTimer.current !== null) window.clearTimeout(previewTimer.current);
    previewTimer.current = window.setTimeout(() => {
      previewTimer.current = null;
      action();
    }, 90);
  };
  const preview = (theme: ThemeSpec) => schedulePreview(() => {
    previewApplied.current = true;
    applyTheme(effective(theme));
  });
  const previewAccent = (accent: string) => schedulePreview(() => {
    previewApplied.current = true;
    applyTheme(resolveWith(currentPalette, { accent }));
  });
  const endPreview = () => {
    if (!previewApplied.current) {
      if (previewTimer.current !== null) {
        window.clearTimeout(previewTimer.current);
        previewTimer.current = null;
      }
      return;
    }
    schedulePreview(() => {
      previewApplied.current = false;
      reapplyTheme();
    });
  };
  useEffect(() => () => {
    if (previewTimer.current !== null) window.clearTimeout(previewTimer.current);
    if (previewApplied.current) reapplyTheme();
  }, []);
  // A parsed draft drives the palette editor; the textarea stays the source.
  const draft = useMemo(() => {
    if (!json.trim()) return null;
    const res = parseThemeJson(json);
    return res.ok ? res.theme : null;
  }, [json]);
  const endJsonPreview = () => {
    if (!jsonPreviewing) return;
    setJsonPreviewing(false);
    previewApplied.current = false;
    reapplyTheme();
  };
  // A draft's preview has its switch inside the fold, so it ends with it.
  const toggleOwn = () => {
    if (ownOpen) endJsonPreview();
    setOwnOpen(!ownOpen);
  };
  const editJson = (next: string) => {
    endJsonPreview();
    setJson(next); setJsonError(""); setJsonWarning("");
  };
  const importJson = () => {
    const res = parseThemeJson(json);
    if (!res.ok) { setJsonError(res.error); return; }
    // Import is never blocked by contrast; the warning stays visible after it.
    setJsonWarning(contrastSummary(res.theme));
    setJsonPreviewing(false);
    previewApplied.current = false;
    setCustoms(addCustomTheme(res.theme));
    setJson("");
    setJsonError("");
    // A skin is a whole scheme: it brings its own accent, and its style when
    // it names one; a palette-only skin keeps the current style.
    updateSettings({ theme: res.theme.id, themeStyle: res.theme.style ?? currentStyle, accentColor: "" });
  };
  // Live preview of the draft before it is saved; a second press, an edit,
  // an import, or leaving the page restores the saved theme.
  const toggleJsonPreview = () => {
    if (jsonPreviewing) { endJsonPreview(); return; }
    const res = parseThemeJson(json);
    if (!res.ok) { setJsonError(res.error); return; }
    setJsonError("");
    setJsonWarning(contrastSummary(res.theme));
    previewApplied.current = true;
    setJsonPreviewing(true);
    applyTheme(effectiveDraft(res.theme));
  };
  const loadSkinFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > SKIN_FILE_MAX_BYTES) {
      setJsonError(tr("settings.pages.skinFileTooLarge", { name: file.name }));
      return;
    }
    void file.text().then((text) => {
      editJson(text);
      const res = parseThemeJson(text);
      if (!res.ok) setJsonError(res.error);
      else setJsonWarning(contrastSummary(res.theme));
    }, (cause: unknown) => setJsonError(cause instanceof Error ? cause.message : String(cause)));
  };
  const setDraftPalette = (ansi: string[] | undefined) => {
    let raw: Record<string, unknown>;
    try { raw = JSON.parse(json) as Record<string, unknown>; } catch { return; }
    if (ansi) raw.ansi = ansi; else delete raw.ansi;
    const next = JSON.stringify(raw, null, 2);
    setJson(next);
    const res = parseThemeJson(next);
    if (res.ok && jsonPreviewing) applyTheme(effectiveDraft(res.theme));
  };
  // The exported skin is what is on screen: the scheme in the current style,
  // with the accent laid over both appearances.
  const currentSkin = () => exportThemeJson(effective(currentPalette), { id: "my-theme", name: tr("settings.pages.myTheme") });
  const downloadCurrent = () => {
    const blob = new Blob([currentSkin()], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${currentPalette.id}.polyth-skin.json`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const copyCurrent = () => {
    void navigator.clipboard?.writeText(currentSkin());
  };
  const removeCustom = (id: string) => {
    setCustoms(removeCustomTheme(id));
    if (settings.theme === id) updateSettings({ theme: DEFAULT_SETTINGS.theme });
  };
  // The row offers the schemes checked in every theme, light and dark
  // (FEATURED_SCHEME_IDS); the list behind "All schemes" holds every bundled
  // one and the person's own.
  const featuredGroup = tr("settings.pages.featuredSchemes");
  const moreGroup = tr("settings.pages.moreSchemes");
  const customGroup = tr("settings.pages.custom");
  const isFeatured = (theme: ThemeSpec) => FEATURED_SCHEME_IDS.includes(theme.id);
  const featured = FEATURED_SCHEME_IDS
    .map((id) => PRESET_THEMES.find((theme) => theme.id === id))
    .filter((theme): theme is ThemeSpec => !!theme);
  const choices = [
    ...featured.map((theme) => ({ group: featuredGroup, theme })),
    ...PRESET_THEMES.filter((theme) => !isFeatured(theme)).map((theme) => ({ group: moreGroup, theme })),
    ...customs.map((theme) => ({ group: customGroup, theme })),
  ];
  const normalizedQuery = query.trim().toLowerCase();
  const filtered = normalizedQuery
    ? choices.filter(({ group, theme }) =>
        `${theme.name} ${theme.id} ${group}`.toLowerCase().includes(normalizedQuery))
    : choices;
  const current = choices.find(({ theme }) => theme.id === settings.theme) ?? choices[0]!;
  const currentEffective = effective(current.theme);
  // The scheme in use always has a tile, so the row never shows nothing
  // chosen. One from the full list takes the last place: the row keeps its
  // length (one line on a desktop) and no other tile moves.
  const rowSchemes = isFeatured(current.theme) ? featured : [...featured.slice(0, -1), current.theme];
  const pick = (id: string) => {
    updateSettings({ theme: id, ...pinnedStyle });
    setQuery("");
    setPickerOpen(false);
    endPreview();
  };
  const pickAccent = (accentColor: string) => {
    updateSettings({ accentColor, ...pinnedStyle });
    endPreview();
  };
  const closeThemePicker = () => {
    setPickerOpen(false);
    endPreview();
  };
  // The custom colour previews while it is edited and is saved only by the
  // picker's Select button; closing the picker any other way restores the
  // saved accent.
  const closeAccentPicker = () => {
    setAccentPickerOpen(false);
    endPreview();
  };
  const selectCustomAccent = (accentColor: string) => {
    setAccentPickerOpen(false);
    pickAccent(accentColor);
  };
  const swatches = ACCENT_SWATCHES[currentStyle];
  const shownAccent = (source: string) => accentRoles(source, currentEffective.appearance, currentStyle).accent;
  const customAccent = settings.accentColor && !swatches.some((swatch) => swatch.source === settings.accentColor)
    ? settings.accentColor
    : "";
  return (
    <>
      <Row
        label={tr("settings.pages.colorMode")}
        hint={tr("settings.pages.systemFollowsYourOperatingSystemEveryPalette")}
        itemId="appearance.mode"
      >
        <Seg<AppearanceMode>
          value={settings.appearanceMode}
          options={[
            ["system", tr("settingsview.system")],
            ["dark", tr("settings.pages.dark")],
            ["light", tr("settings.pages.light")],
          ]}
          onChange={(appearanceMode) => updateSettings({ appearanceMode })}
        />
      </Row>
      <Row label={tr("settings.pages.colorScheme")} hint={tr("settings.pages.colorSchemeHint")} itemId="appearance.theme" layout="stacked">
        <div className="scheme-picker">
          <div className="scheme-row" role="group" aria-label={tr("settings.pages.colorScheme")}>
            {rowSchemes.map((theme) => (
              <button
                key={theme.id}
                type="button"
                className="scheme-tile"
                data-scheme={theme.id}
                aria-pressed={settings.theme === theme.id}
                onClick={() => pick(theme.id)}
                onMouseEnter={() => preview(theme)}
                onMouseLeave={endPreview}
                onFocus={() => preview(theme)}
                onBlur={endPreview}
              >
                <SchemeChip tokens={paletteView(theme).tokens} />
                <span className="scheme-tile-name">{theme.name}</span>
              </button>
            ))}
          </div>
          <Button
            ref={themeTriggerRef}
            variant="ghost"
            size="sm"
            className="settings-disclosure-toggle scheme-all"
            iconEnd={ChevronDownIcon}
            aria-expanded={pickerOpen}
            aria-controls="theme-picker-list"
            aria-haspopup="listbox"
            onClick={() => setPickerOpen((open) => !open)}
          >
            {tr("settings.pages.allSchemes", { count: choices.length })}
          </Button>
          {pickerOpen && (
            <Popover
              open
              onClose={closeThemePicker}
              anchorRef={themeTriggerRef}
              side="down"
              compact={phone}
              ariaLabel={tr("settings.pages.colorScheme")}
              className="theme-picker-pop"
              restoreFocusRef={themeTriggerRef}
            >
              <div className="picker-search">
                <span className="picker-search-icon" aria-hidden="true"><SearchIcon /></span>
                {/* A plain input, as in Picker: platform styles paint .ui-input as
                    a field, which would nest a second field in the filter well. */}
                <input
                  type="text"
                  autoFocus={!phone}
                  role="combobox"
                  aria-expanded="true"
                  aria-controls="theme-picker-list"
                  aria-label={tr("settings.pages.searchThemes")}
                  value={query}
                  placeholder={tr("settings.pages.searchValueThemes", { length: choices.length })}
                  onChange={(event) => setQuery(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
              <div className="theme-picker-list" id="theme-picker-list" role="listbox">
                {[featuredGroup, moreGroup, customGroup].map((group) => {
                  const groupChoices = filtered.filter((choice) => choice.group === group);
                  if (groupChoices.length === 0) return null;
                  return (
                    <section key={group}>
                      <div className="theme-picker-group ui-meta">{group}</div>
                      {groupChoices.map(({ theme }) => (
                        <button
                          key={`${group}:${theme.id}`}
                          type="button"
                          role="option"
                          aria-selected={settings.theme === theme.id}
                          className={settings.theme === theme.id ? "active" : ""}
                          onClick={() => pick(theme.id)}
                          onMouseEnter={() => preview(theme)}
                          onMouseLeave={endPreview}
                          onFocus={() => preview(theme)}
                          onBlur={endPreview}
                        >
                          <ThemeSwatches theme={paletteView(theme)} />
                          <span><strong>{theme.name}</strong></span>
                          <b aria-hidden="true">{settings.theme === theme.id && <CheckIcon />}</b>
                        </button>
                      ))}
                    </section>
                  );
                })}
                {filtered.length === 0 && <div className="theme-picker-empty">{tr("settings.pages.noMatchingThemes")}</div>}
              </div>
            </Popover>
          )}
        </div>
      </Row>
      <Row label={tr("settings.pages.accentColor")} hint={tr("settings.pages.accentColorHint")} itemId="appearance.accent">
        <div className="theme-accent-swatches" role="group" aria-label={tr("settings.pages.accentColor")}>
          <button
            type="button"
            className="theme-accent-swatch is-scheme"
            aria-pressed={!settings.accentColor}
            aria-label={tr("settings.pages.accentFromScheme")}
            title={tr("settings.pages.accentFromScheme")}
            style={{ "--theme-accent-swatch": paletteView(currentPalette).tokens.accent } as CSSProperties}
            onClick={() => pickAccent("")}
            onMouseEnter={() => previewAccent("")}
            onMouseLeave={endPreview}
          />
          {swatches.map((swatch) => (
            <button
              key={swatch.id}
              type="button"
              className="theme-accent-swatch"
              aria-pressed={settings.accentColor === swatch.source}
              aria-label={tr(ACCENT_NAMES[swatch.id])}
              title={tr(ACCENT_NAMES[swatch.id])}
              style={{ "--theme-accent-swatch": shownAccent(swatch.source) } as CSSProperties}
              onClick={() => pickAccent(swatch.source)}
              onMouseEnter={() => previewAccent(swatch.source)}
              onMouseLeave={endPreview}
            />
          ))}
          <button
            ref={accentTriggerRef}
            type="button"
            className={`theme-accent-swatch is-custom${customAccent ? " is-set" : ""}`}
            aria-label={tr("settings.pages.accentCustom")}
            title={tr("settings.pages.accentCustom")}
            aria-haspopup="dialog"
            aria-expanded={accentPickerOpen}
            style={customAccent ? { "--theme-accent-swatch": shownAccent(customAccent) } as CSSProperties : undefined}
            onClick={() => (accentPickerOpen ? closeAccentPicker() : setAccentPickerOpen(true))}
          />
        </div>
        {accentPickerOpen && (
          <Popover
            open
            onClose={closeAccentPicker}
            anchorRef={accentTriggerRef}
            side="down"
            align="end"
            compact={phone}
            ariaLabel={tr("settings.pages.accentCustom")}
            className="accent-picker-pop"
            initialFocus=".accent-picker-field"
          >
            <AccentColorPicker
              initial={customAccent || currentEffective.tokens.accent}
              onPreview={previewAccent}
              onSelect={selectCustomAccent}
              rolesFor={(hex) => accentRoles(hex, currentEffective.appearance, currentStyle)}
            />
          </Popover>
        )}
      </Row>
      <Row label={tr("settings.pages.ownTheme")} hint={tr("settings.pages.ownThemeHint")} itemId="appearance.ownTheme">
        <Button
          variant="ghost"
          size="sm"
          className="settings-disclosure-toggle"
          iconEnd={ownOpen ? ChevronUpIcon : ChevronDownIcon}
          aria-expanded={ownOpen}
          {...(ownOpen ? { "aria-controls": ownId } : {})}
          onClick={toggleOwn}
        >
          {tr("settings.pages.ownThemeOpen")}
        </Button>
      </Row>
      {ownOpen && (
        <div id={ownId} className="settings-subrow theme-own">
          {customs.length > 0 && (
            <div className="theme-custom-list">
              {customs.map((t) => (
                <div key={t.id} className="theme-custom-row">
                  <ThemeSwatches theme={paletteView(t)} />
                  <span>{t.name}</span>
                  <span className="mono muted">{t.id}</span>
                  <span className="header-spacer" />
                  <Button size="sm" variant="danger" onClick={() => removeCustom(t.id)}>{tr("common.delete")}</Button>
                </div>
              ))}
            </div>
          )}
          <div className="theme-import">
            <Textarea
              className="theme-import-input"
              dir="ltr"
              rows={4}
              placeholder={tr("settings.pages.pasteThemeJsonExample")}
              value={json}
              onChange={(e) => editJson(e.target.value)}
              aria-label={tr("settings.pages.customThemeJson")}
              invalid={!!jsonError}
            />
            <input
              ref={skinFileRef}
              className="sr-only"
              type="file"
              accept=".json,application/json"
              tabIndex={-1}
              aria-label={tr("settings.pages.loadSkinFile")}
              onChange={loadSkinFile}
            />
            <div className="theme-import-actions">
              <Button size="sm" onClick={() => skinFileRef.current?.click()}>{tr("settings.pages.loadSkinFile")}</Button>
              <Button size="sm" disabled={!json.trim()} aria-pressed={jsonPreviewing} onClick={toggleJsonPreview}>
                {jsonPreviewing ? tr("settings.pages.endPreview") : tr("settings.pages.previewTheme")}
              </Button>
              <Button size="sm" variant="primary" disabled={!json.trim()} onClick={importJson}>{tr("settings.pages.importTheme")}</Button>
            </div>
            {jsonError && <div className="form-error" role="alert">{jsonError}</div>}
            {jsonWarning && <div className="form-warning" role="status">{jsonWarning}</div>}
            {draft && <TerminalPaletteEditor theme={draft} onChange={setDraftPalette} />}
            <div className="theme-import-actions theme-export-actions">
              <Button size="sm" variant="ghost" onClick={copyCurrent} title={tr("settings.pages.copyTheActiveThemeAsJsonTo")}>{tr("settings.pages.copyCurrentAsJson")}</Button>
              <Button size="sm" variant="ghost" onClick={downloadCurrent}>{tr("settings.pages.downloadSkinFile")}</Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function RailSizeRange({
  value,
  label,
  onChange,
}: {
  value: number;
  label: string;
  onChange: (value: number) => void;
}) {
  return (
    <SizeStepper
      value={value}
      min={RAIL_SIZE_MIN}
      max={RAIL_SIZE_MAX}
      step={RAIL_SIZE_STEP}
      label={label}
      unit="%"
      onChange={onChange}
    />
  );
}

/** Rows that sit behind a disclosure. A search hit or deep link on one of them
 *  arrives as the page's target and opens its group, since a collapsed row is
 *  not rendered and cannot be scrolled to. */
const TEXT_SIZE_ITEMS = new Set([
  "appearance.chatFontSize", "appearance.fontSize", "appearance.headerFontSize",
  "appearance.subheaderFontSize", "appearance.terminalFontSize", "appearance.editorFontSize",
]);
const RAIL_SIZE_ITEMS = new Set([
  "appearance.leftRailSize", "appearance.rightRailSize", "appearance.topRailSize", "appearance.railSpacing",
]);
const RAIL_PRESET_NAMES = {
  compact: "settings.pages.railSizeCompact",
  standard: "settings.pages.railSizeStandard",
  large: "settings.pages.railSizeLarge",
} as const satisfies Record<RailPreset, string>;

/** A family's per-part controls, one click under its leading control. While
 *  closed, `summary` names what the group holds, so a part is found without
 *  opening it to look. */
function SizeDetails({ open, onToggle, label, summary, children }: {
  open: boolean;
  onToggle: () => void;
  label: string;
  summary?: readonly string[];
  children: ReactNode;
}) {
  const bodyId = useId();
  return (
    <div className="settings-subrow settings-size-details">
      <Button
        variant="ghost"
        size="sm"
        className="settings-disclosure-toggle"
        iconEnd={open ? ChevronUpIcon : ChevronDownIcon}
        aria-expanded={open}
        {...(open ? { "aria-controls": bodyId } : {})}
        onClick={onToggle}
      >
        {label}
      </Button>
      {!open && summary && summary.length > 0 && (
        <p className="settings-size-details-summary">
          {summary.flatMap((name, index) => [index > 0 ? " " : null, <span key={name}>{name}</span>])}
        </p>
      )}
      {open && <div id={bodyId} className="settings-size-details-body">{children}</div>}
    </div>
  );
}

/** Each text size's row: its name says what it changes on screen. */
const TEXT_PART_NAMES = {
  subheaderFontSize: ["settings.pages.subheaderSize", "settings.pages.subheaderSizeHint"],
  fontSize: ["settings.pages.menuTextSize", "settings.pages.menuTextSizeHint"],
  chatFontSize: ["settings.pages.chatTextSize", "settings.pages.chatTextSizeHint"],
  headerFontSize: ["settings.pages.headerSize", "settings.pages.headerSizeHint"],
  editorFontSize: ["settings.pages.editorFontSize", "settings.pages.editorFontSizeHint"],
  terminalFontSize: ["settings.pages.terminalFontSize", "settings.pages.terminalFontSizeHint"],
} as const satisfies Record<keyof TextSizes, readonly [TranslationKey, TranslationKey]>;

/** The part a pointer or focus is on inside the per-size rows, so the
 *  preview can light the text that row changes. */
function textPartAt(target: EventTarget | null): string | null {
  const row = (target as Partial<Element> | null)?.closest?.("[data-settings-item]") as HTMLElement | null | undefined;
  const item = row?.dataset.settingsItem ?? null;
  return item && TEXT_SIZE_ITEMS.has(item) ? item : null;
}

/** Opens a disclosure when the page is routed to one of the rows inside it. */
function useOpenForTarget(items: ReadonlySet<string>, target: string | undefined, initial = false) {
  const [open, setOpen] = useState(() => initial || (!!target && items.has(target)));
  useEffect(() => {
    if (target && items.has(target)) setOpen(true);
  }, [items, target]);
  return [open, setOpen] as const;
}

const APP_ICON_LABELS: Record<AppIconChoice, () => string> = {
  original: () => tr("settings.pages.appIconOriginal"),
  flat: () => tr("settings.pages.appIconFlat"),
  mono: () => tr("settings.pages.appIconMono"),
};

/** Original, flat or single-colour mark: the desktop app's window and tray, the
 *  phone's home screen or a browser tab, whichever this page runs in. */
function AppIconRow() {
  const icon = useSyncExternalStore(subscribeAppIcon, getAppIcon);
  const surface = appIconSurface();
  const hint = tr(surface === "desktop" ? "settings.pages.appIconHintDesktop"
    : surface === "mobile" ? "settings.pages.appIconHintMobile" : "settings.pages.appIconHintBrowser");
  return (
    <Row label={tr("settings.pages.appIconStyle")} hint={hint} itemId="appearance.appIcon.choice">
      <Seg<AppIconChoice>
        value={icon}
        label={tr("settings.pages.appIconStyle")}
        options={APP_ICON_CHOICES.map((id) => [id, APP_ICON_LABELS[id]()] as [AppIconChoice, string])}
        onChange={setAppIcon}
      />
    </Row>
  );
}

export function AppearancePage({ settingsTarget }: { settingsTarget?: SettingsNavigationTarget } = {}) {
  const ui = useUiSettings();
  const deviceEffects = useDeviceEffects();
  const settings = useStore((s) => s.settings);
  const device = useSettingsDevice();
  const target = settingsTarget?.itemId;
  const railPreset = railPresetOf(ui);
  const textSizes: TextSizes = {
    fontSize: settings.fontSize,
    chatFontSize: settings.chatFontSize,
    headerFontSize: ui.headerFontSize,
    subheaderFontSize: ui.subheaderFontSize,
    terminalFontSize: ui.terminalFontSize,
    editorFontSize: ui.editorFontSize,
  };
  // Sizes set one by one open with their rows, so the numbers stay in view,
  // as hand-set rails do.
  const [textOpen, setTextOpen] = useOpenForTarget(TEXT_SIZE_ITEMS, target, textPartsCustomized(textSizes));
  const [railOpen, setRailOpen] = useOpenForTarget(RAIL_SIZE_ITEMS, target, railPreset === null);
  // The text a per-size row changes, lit in the preview while that row is
  // pointed at or focused.
  const [litTextPart, setLitTextPart] = useState<string | null>(null);
  const textPartName = (part: TextPart) => tr(TEXT_PART_NAMES[part.key][0]);
  const textPartNames = Object.fromEntries(TEXT_PARTS.map((part) => [part.item, textPartName(part)]));
  // A click on a preview sample opens the per-size rows and puts focus on
  // that sample's own slider, so the text a person sees is the text they set.
  const [pickedTextPart, setPickedTextPart] = useState<string | null>(null);
  const pickTextPart = (item: string) => {
    setTextOpen(true);
    setPickedTextPart(item);
  };
  useEffect(() => {
    if (!pickedTextPart) return;
    const row = document.querySelector<HTMLElement>(`[data-settings-item="${pickedTextPart}"]`);
    row?.scrollIntoView({ block: "nearest" });
    // A size row's one input is its stepper's slider.
    row?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
    setPickedTextPart(null);
  }, [pickedTextPart]);
  // The percentage multiplies every size; a row sets its own part to the
  // size it shows, at the percentage in force.
  const textScale = settings.textScale;
  const setTextPart = (part: TextPart, drawn: number) => {
    const stored = storedTextSize(part, drawn, textScale);
    if (part.store === "product") updateSettings({ [part.key]: stored });
    else setUiSettings({ [part.key]: stored });
  };
  const resetFontSizes = () => {
    updateSettings({
      fontSize: DEFAULT_TEXT_SIZES.fontSize,
      chatFontSize: DEFAULT_TEXT_SIZES.chatFontSize,
      textScale: TEXT_SCALE_DEFAULT,
    });
    setUiSettings({
      fontSize: UI_DEFAULTS.fontSize,
      headerFontSize: DEFAULT_TEXT_SIZES.headerFontSize,
      subheaderFontSize: DEFAULT_TEXT_SIZES.subheaderFontSize,
      terminalFontSize: DEFAULT_TEXT_SIZES.terminalFontSize,
      editorFontSize: DEFAULT_TEXT_SIZES.editorFontSize,
    });
  };
  const fontSizesAreDefault = textScale === TEXT_SCALE_DEFAULT && !textPartsCustomized(textSizes);
  const textSize = tr("settings.pages.textSize");
  const railSize = tr("settings.pages.railSizes");
  const leftRailSize = tr("settings.pages.leftRailSize");
  const rightRailSize = tr("settings.pages.rightRailSize");
  const topRailSize = tr("settings.pages.topRailSize");
  const railSpacing = tr("settings.pages.railSpacing");
  const appearanceSyncOn = useSyncExternalStore(subscribeAppearanceSync, isAppearanceSyncEnabled);
  // The server and this window are one app on this computer's own server, so
  // "keep this device's look apart from the account's" has no second side to
  // sync with. Only a client of another Polyth shows the choice.
  const showAppearanceSync = !onServerHostSurface();
  const statusBar = tr("settings.pages.statusBar");
  const windowGroup = tr("settings.pages.windowGroup");
  // The columns are a part of the theme, so the Window reset returns them to
  // the shape the theme in use draws.
  const themeColumns = APPEARANCE_THEMES[useAppearanceThemeId()].floatingColumns;
  // Settings of one kind of screen, each a block of loose rows: in its section
  // on a device it works on, in the closing group of the others elsewhere.
  // The window's columns, top bar and mirror apply to the wide shell only
  // (shellLayout.ts, App.tsx); the status bar and the rails to every shell
  // with a Sidebar (Navigation.tsx, App.tsx); the tablet toolbar to the
  // compact header (compactHeaderFit.ts).
  const windowLayoutBlock: DeviceBlock = {
    devices: ["desktop"],
    labels: [windowGroup],
    items: WINDOW_LAYOUT_ITEMS,
    render: () => <WindowLayoutRows />,
  };
  const statusBarBlock: DeviceBlock = {
    devices: ["desktop", "tablet"],
    labels: [statusBar],
    items: ["appearance.statusBar"],
    render: () => (
      <Row label={statusBar} hint={tr("settings.pages.statusBarHint")} itemId="appearance.statusBar">
        <Seg<StatusBarMode>
          label={statusBar}
          value={ui.statusBar}
          options={[
            ["off", tr("settings.pages.statusBarOff")],
            ["workflows", tr("settings.pages.statusBarWorkflows")],
            ["always", tr("settings.pages.statusBarAlways")],
          ]}
          onChange={(statusBar) => setUiSettings({ statusBar })}
        />
      </Row>
    ),
  };
  const railsBlock: DeviceBlock = {
    devices: ["desktop", "tablet"],
    labels: [railSize],
    items: ["appearance.railSizes", ...RAIL_SIZE_ITEMS],
    render: () => (
      <>
        <Row label={railSize} hint={tr("settings.pages.railSizeHint")} itemId="appearance.railSizes">
          {/* Hand-set rails match no preset, so no segment is pressed. */}
          <Seg<RailPreset | "custom">
            value={railPreset ?? "custom"}
            label={railSize}
            options={RAIL_PRESETS.map((preset) => [preset, tr(RAIL_PRESET_NAMES[preset])])}
            onChange={(preset) => { if (preset !== "custom") setUiSettings(railPresetSizes(preset)); }}
          />
        </Row>
        <SizeDetails open={railOpen} onToggle={() => setRailOpen(!railOpen)} label={tr("settings.pages.railSizesEach")}>
          <Row label={leftRailSize} hint={tr("settings.pages.leftRailSizeHint")} itemId="appearance.leftRailSize">
            <RailSizeRange value={ui.leftRailSize} label={leftRailSize} onChange={(leftRailSize) => setUiSettings({ leftRailSize })} />
          </Row>
          <Row label={rightRailSize} hint={tr("settings.pages.rightRailSizeHint")} itemId="appearance.rightRailSize">
            <RailSizeRange value={ui.rightRailSize} label={rightRailSize} onChange={(rightRailSize) => setUiSettings({ rightRailSize })} />
          </Row>
          <Row label={topRailSize} hint={tr("settings.pages.topRailSizeHint")} itemId="appearance.topRailSize">
            <RailSizeRange value={ui.topRailSize} label={topRailSize} onChange={(topRailSize) => setUiSettings({ topRailSize })} />
          </Row>
          <Row label={railSpacing} hint={tr("settings.pages.railSpacingHint")} itemId="appearance.railSpacing">
            <SizeStepper
              value={ui.railSpacing}
              min={RAIL_SPACING_MIN}
              max={RAIL_SPACING_MAX}
              step={RAIL_SPACING_STEP}
              label={railSpacing}
              unit="px"
              onChange={(railSpacing) => setUiSettings({ railSpacing })}
            />
          </Row>
        </SizeDetails>
      </>
    ),
  };
  const tabletBlock: DeviceBlock = {
    devices: ["tablet"],
    labels: [tr("settings.pages.compactShortcuts")],
    items: [COMPACT_SHORTCUTS_SETTINGS_ITEM],
    ownSection: true,
    render: () => (
      <Section
        title={tr("settings.pages.compactShortcuts")}
        hint={tr("settings.pages.compactShortcutsHint")}
        itemId={COMPACT_SHORTCUTS_SETTINGS_ITEM}
        action={<CompactShortcutsReset />}
      >
        <CompactShortcutsEditor />
      </Section>
    ),
  };
  return (
    <>
      <PageHead title={tr("settings.pages.appearance")} blurb={tr("settings.pages.visualPreferencesSavedInThisBrowserAnd")} />
      <Section
        title={tr("settings.pages.appearanceTheme")}
        hint={tr("settings.pages.appearanceThemeHint")}
        itemId="appearance.shellLook"
      >
        <AppearanceThemePicker />
      </Section>
      <Section title={tr("settings.pages.colorGroup")}>
        <ThemeSection />
      </Section>
      <Section title={tr("settings.pages.appIcon")} itemId="appearance.appIcon">
        <AppIconRow />
      </Section>
      {/* A phone has no columns, top bar or status bar: its group of these
          rows waits with the other devices' settings at the end of the page. */}
      {device !== "phone" && (
        <Section
          title={windowGroup}
          {...(device === "desktop"
            ? { action: <ResetLink disabled={windowIsDefault(ui, themeColumns)} onClick={() => resetWindow(themeColumns)} /> }
            : {})}
        >
          {blocksOnDevice([windowLayoutBlock, statusBarBlock], device)}
        </Section>
      )}
      <Section
        title={tr("settings.pages.backgroundSurfaces")}
        hint={tr("settings.pages.workspaceBackgroundHint")}
        itemId="appearance.background"
      >
        <div className="background-settings">
          <BackgroundPicker />
        </div>
        <Row label={tr("settings.pages.glassSurfaces")} hint={tr("settings.pages.glassSurfacesHint")} itemId="appearance.glass">
          <Seg<GlassEffect>
            value={ui.glassEffect}
            options={[
              ["off", tr("settings.pages.glassOff")],
              ["matte", tr("settings.pages.glassMatte")],
              ["clear", tr("settings.pages.glassClear")],
            ]}
            onChange={(glassEffect) => setUiSettings({ glassEffect })}
          />
        </Row>
        {/* Per device, never synced (deviceTier.ts). The desktop app has its
            own low-resource switch. */}
        {document.documentElement.dataset.desktopApp === undefined && (
          <Row
            label={tr("settings.pages.deviceEffects")}
            hint={deviceEffects === "auto" && deviceLooksWeak()
              ? tr("settings.pages.deviceEffectsAutoLite")
              : tr("settings.pages.deviceEffectsHint")}
            itemId="appearance.deviceEffects"
          >
            <Seg<DeviceEffects>
              value={deviceEffects}
              options={[
                ["auto", tr("settings.pages.deviceEffectsAuto")],
                ["full", tr("settings.pages.deviceEffectsFull")],
                ["lite", tr("settings.pages.deviceEffectsLite")],
              ]}
              onChange={setDeviceEffects}
            />
          </Row>
        )}
        {/* Three strengths; setUiSettings keeps the older `hideBorders`
            switch in step. The item id predates them. */}
        <Row
          label={tr("settings.pages.panelLines")}
          hint={tr("settings.pages.panelLinesHint")}
          itemId="appearance.hideBorders"
        >
          <Seg<PanelLines>
            value={ui.panelLines}
            options={[
              ["strong", tr("settings.pages.panelLinesStrong")],
              ["medium", tr("settings.pages.panelLinesMedium")],
              ["faint", tr("settings.pages.panelLinesFaint")],
            ]}
            onChange={(panelLines) => setUiSettings({ panelLines })}
            label={tr("settings.pages.panelLines")}
          />
        </Row>
        <Row label={tr("settings.pages.cornerRounding")} hint={tr("settings.pages.cornerRoundingHint")} itemId="appearance.rounding">
          <SizeStepper
            value={ui.cornerRounding}
            min={0}
            max={10}
            label={tr("settings.pages.cornerRounding")}
            unit=""
            onChange={(cornerRounding) => setUiSettings({ cornerRounding })}
          />
        </Row>
      </Section>
      <Section
        title={tr("settings.pages.textGroup")}
        action={<ResetLink disabled={fontSizesAreDefault} onClick={resetFontSizes} />}
      >
        <Row label={tr("settings.pages.interfaceFont")} hint={tr("settings.pages.chooseFromCleanUiFaces")} itemId="appearance.fontFamily">
          <Select
            label={interfaceFontLabel(settings.fontFamily)}
            ariaLabel={tr("settings.pages.interfaceFont")}
            value={settings.fontFamily}
            options={INTERFACE_FONTS.map((font) => ({
              value: font.id,
              label: interfaceFontLabel(font.id),
              group: font.mono
                ? tr("settings.pages.programmerMonospaceLigaturesOff")
                : font.id === "serif"
                  ? tr("settings.pages.serif")
                  : tr("settings.pages.uiSansSerif"),
            }))}
            onChange={(fontFamily) => updateSettings({ fontFamily: fontFamily as typeof settings.fontFamily })}
          />
        </Row>
        <Row label={textSize} hint={tr("settings.pages.textSizeHint")} itemId="appearance.textSize">
          <SizeStepper
            value={textScale}
            min={TEXT_SCALE_MIN}
            max={TEXT_SCALE_MAX}
            step={TEXT_SCALE_STEP}
            label={textSize}
            unit="%"
            onChange={(next) => updateSettings({ textScale: next })}
          />
        </Row>
        <TextSizePreview lit={litTextPart} parts={textPartNames} onLight={setLitTextPart} onPick={pickTextPart} />
        <SizeDetails
          open={textOpen}
          onToggle={() => setTextOpen(!textOpen)}
          label={tr("settings.pages.textSizesEach")}
          summary={TEXT_PARTS.map(textPartName)}
        >
          <div
            className="settings-text-parts"
            onPointerOver={(event) => setLitTextPart(textPartAt(event.target))}
            onPointerLeave={() => setLitTextPart(null)}
            onFocus={(event) => setLitTextPart(textPartAt(event.target))}
            onBlur={() => setLitTextPart(null)}
          >
            {TEXT_PARTS.map((part) => {
              const name = textPartName(part);
              const range = drawnTextRange(part, textScale);
              return (
                <Row key={part.key} label={name} hint={tr(TEXT_PART_NAMES[part.key][1])} itemId={part.item}>
                  <SizeStepper
                    value={drawnTextSize(textSizes, part, textScale)}
                    min={range.min}
                    max={range.max}
                    label={name}
                    unit={tr("settings.pages.px")}
                    specimen={{ text: "Ag", ...(part.mono ? { mono: true } : {}) }}
                    onChange={(drawn) => setTextPart(part, drawn)}
                  />
                </Row>
              );
            })}
          </div>
        </SizeDetails>
      </Section>
      {/* Rails exist where there is a Sidebar, so a phone's section is the density alone. */}
      <Section title={tr(device === "phone" ? "settings.pages.density" : "settings.pages.densityRailsGroup")}>
        <Row label={tr("settings.pages.density")} hint={tr("settings.pages.chooseAiryBalancedOrCompactSpacingAcross")} itemId="appearance.density">
          <Seg value={ui.density} options={[
            ["comfortable", tr("settings.pages.comfortable")],
            ["balanced", tr("settings.pages.balanced")],
            ["compact", tr("settings.pages.compact")],
          ]} onChange={(density) => { setUiSettings({ density }); updateSettings({ density }); }} />
        </Row>
        {blocksOnDevice([railsBlock], device)}
        {/* The header's own pencil disappears with its last hidden tab and on
            touch; this row is the way back to the same editor. */}
        {device !== "phone" && (
          <Row label={tr("raileditor.zoneViewTabs")} hint={tr("settings.pages.viewTabsHint")} itemId="appearance.viewTabs">
            <ViewTabsSettingsButton label={tr("settings.pages.viewTabsCustomize")} />
          </Row>
        )}
      </Section>
      {blocksOnDevice([tabletBlock], device)}
      {showAppearanceSync && (
        <Section title={tr("settings.account.thisDevice")}>
          <Row label={tr("settings.pages.syncAppearance")} hint={tr("settings.pages.syncAppearanceHint")} itemId="appearance.sync">
            <Toggle on={appearanceSyncOn} onChange={setAppearanceSyncEnabled} label={tr("settings.pages.syncAppearance")} />
          </Row>
        </Section>
      )}
      <OtherDevicesSection device={device} blocks={[windowLayoutBlock, statusBarBlock, railsBlock, tabletBlock]} target={target} />
    </>
  );
}

type NotifyKindId = "completed" | "failed" | "question" | "permission" | "subagent" | "mention" | "message" | "reminder";

// Resolved per render: a module-level tr() would freeze the labels in the
// locale that happened to be loaded when this module was first imported.
const notifyKindLabels = (): Array<[kind: NotifyKindId, label: string]> => [
  ["completed", tr("settings.pages.turnCompleted")],
  ["failed", tr("settings.pages.turnFailed")],
  ["question", tr("settings.pages.agentQuestion")],
  ["permission", tr("settings.pages.permissionRequest")],
  ["subagent", tr("settings.pages.delegatedAgentFinished")],
  ["mention", tr("settings.pages.mention")],
  ["message", tr("settings.pages.personMessage")],
  ["reminder", tr("settings.pages.voiceReminder")],
];

export function NotificationsPage() {
  const ui = useUiSettings();
  const [permission, setPermission] = useState(() =>
    typeof Notification === "undefined" ? "unsupported" : Notification.permission);
  const granted = permission === "granted";
  const denied = permission === "denied";
  const refreshPermission = () => {
    if (typeof Notification !== "undefined") setPermission(Notification.permission);
  };
  // The browser answers the permission prompt asynchronously; follow the
  // permission itself so the row's hint and Allow button stay truthful.
  useEffect(() => {
    let status: PermissionStatus | null = null;
    let disposed = false;
    void navigator.permissions?.query({ name: "notifications" as PermissionName })
      .then((next) => {
        if (disposed) return;
        status = next;
        status.onchange = refreshPermission;
      })
      .catch(() => undefined);
    window.addEventListener("focus", refreshPermission);
    return () => {
      disposed = true;
      if (status) status.onchange = null;
      window.removeEventListener("focus", refreshPermission);
    };
  }, []);
  const askPermission = () => requestNotifyPermission();
  const toggleKind = (kind: NotifyKindId, on: boolean) => {
    const next = ui.notifyKinds.filter((k) => k !== kind);
    if (on) next.push(kind);
    setUiSettings({ notifyKinds: next });
  };
  // Vibration is this device's own choice (localStorage), not a synced setting.
  const hapticsMode = useSyncExternalStore(subscribeHapticsMode, getHapticsMode, getHapticsMode);
  const vibration = useMemo(() => hapticsReach(), []);
  const canVibrate = vibration !== "none";
  const eventVibration = vibration === "all" && hapticsMode === "all";
  const desktopOn = ui.notifyOnComplete;
  const anyLocalAlert = desktopOn || ui.notifySound || eventVibration;
  const desktopHint = denied
    ? tr("settings.pages.notificationsAreBlockedForThisSiteIn")
    : desktopOn && !granted
      ? tr("settings.pages.desktopNotificationNeedsPermission")
      : tr("settings.pages.desktopNotificationPlainHint");
  const templatePreview = renderTemplate(ui.notifyTemplate, {
    project: tr("settings.pages.templateSampleProject"),
    session: tr("settings.pages.templateSampleSession"),
    status: tr("settings.pages.turnCompleted"),
    preview: tr("settings.pages.templateSamplePreview"),
  });
  return (
    <>
      <PageHead title={tr("settings.pages.notifications")} blurb={tr("settings.pages.getToldWhenASessionNeedsYou")} />
      <Section title={tr("settings.pages.alertsGroup")}>
        <Row label={tr("settings.pages.desktopNotification")} hint={desktopHint} itemId="notifications.desktop">
          <div className="settings-inline-controls">
            {desktopOn && !granted && !denied && permission !== "unsupported" && (
              <Button size="sm" onClick={askPermission}>{tr("settings.pages.allowInBrowser")}</Button>
            )}
            <Toggle
              on={desktopOn}
              onChange={(v) => { setUiSettings({ notifyOnComplete: v }); if (v) askPermission(); }}
              label={tr("settings.pages.desktopNotification")}
            />
          </div>
        </Row>
        <Row label={tr("settings.pages.completionSound")} hint={tr("settings.pages.completionSoundPlainHint")} itemId="notifications.sound">
          <Toggle on={ui.notifySound} onChange={(v) => setUiSettings({ notifySound: v })} label={tr("settings.pages.completionSound")} />
        </Row>
        <Row
          label={tr("settings.pages.vibration")}
          hint={tr(vibration === "all" ? "settings.pages.vibrationHint" : vibration === "taps" ? "settings.pages.vibrationTapsHint" : "settings.pages.vibrationUnsupported")}
          itemId="notifications.haptics"
          disabled={!canVibrate}
        >
          <Seg<HapticsMode>
            label={tr("settings.pages.vibration")}
            value={vibration === "taps" && hapticsMode === "all" ? "touch" : hapticsMode}
            disabled={!canVibrate}
            options={[
              // Nothing but a tap can vibrate there, so events are not offered.
              ...(vibration === "taps" ? [] : [["all", tr("settings.pages.vibrationAll")] as [HapticsMode, string]]),
              ["touch", tr("settings.pages.vibrationTouch")],
              ["off", tr("settings.pages.vibrationOff")],
            ]}
            onChange={(next) => { setHapticsMode(next); tapFeedback(); /* a sample of the choice */ }}
          />
        </Row>
        {/* Browser Web Push can never work inside the native app's WebView
            (no service-worker push); the native row owns delivery there. */}
        {nativePushSettingsAvailable() ? <NativePushRow /> : <PushRow />}
        <PhonePushDeliveryRow />
      </Section>
      <Section
        title={tr("settings.pages.triggersGroup")}
        hint={vibration === "all"
          ? anyLocalAlert ? tr("settings.pages.triggersGroupHintHaptics") : tr("settings.pages.triggersGroupOffHintHaptics")
          : anyLocalAlert ? tr("settings.pages.triggersGroupHint") : tr("settings.pages.triggersGroupOffHint")}
      >
        <Row
          label={tr("settings.pages.notifyAbout")}
          layout="stacked"
          disabled={!anyLocalAlert}
          itemId="notifications.kinds"
        >
          <CheckGroup<NotifyKindId>
            label={tr("settings.pages.notifyAbout")}
            value={ui.notifyKinds.filter((kind): kind is NotifyKindId => notifyKindLabels().some(([id]) => id === kind))}
            options={notifyKindLabels().map(([id, label]) => ({ id, label }))}
            columns={2}
            disabled={!anyLocalAlert}
            onChange={(next) => {
              const id = notifyKindLabels().map(([kind]) => kind).find((kind) => ui.notifyKinds.includes(kind) !== next.includes(kind));
              if (id) toggleKind(id, next.includes(id));
            }}
          />
        </Row>
        <Row
          label={tr("settings.pages.onlyInBackground")}
          hint={tr("settings.pages.onlyInBackgroundHint")}
          itemId="notifications.onlyHidden"
          disabled={!desktopOn}
        >
          <Toggle
            on={ui.notifyOnlyWhenHidden}
            disabled={!desktopOn}
            onChange={(v) => setUiSettings({ notifyOnlyWhenHidden: v })}
            label={tr("settings.pages.onlyInBackground")}
          />
        </Row>
      </Section>
      <VoiceCuesSection />
      <Section title={tr("settings.pages.notificationTextGroup")}>
        <Row
          label={tr("settings.pages.notificationTitle")}
          hint={tr("settings.pages.notificationTitleHint")}
          itemId="notifications.template"
          disabled={!desktopOn}
        >
          <div className="notification-template">
            <div className="notification-template-input">
              <TextInput
                uiSize="sm"
                className="notification-preview"
                value={ui.notifyTemplate}
                disabled={!desktopOn}
                onChange={(e) => setUiSettings({ notifyTemplate: e.target.value.slice(0, 200) })}
                aria-label={tr("settings.pages.notificationTemplate")}
                aria-describedby="notification-template-sample"
              />
              <Button
                size="sm"
                variant="ghost"
                disabled={!desktopOn || ui.notifyTemplate === DEFAULT_NOTIFY_TEMPLATE}
                onClick={() => setUiSettings({ notifyTemplate: DEFAULT_NOTIFY_TEMPLATE })}
              >{tr("settings.parts.reset")}</Button>
            </div>
            <div className="notification-template-sample" id="notification-template-sample">
              <span>{tr("settings.pages.templateExample")}</span> {templatePreview}
            </div>
          </div>
        </Row>
        <Row
          label={tr("settings.pages.keepReadNotifications")}
          hint={tr("settings.pages.keepReadNotificationsHint")}
          itemId="notifications.centreHistory"
        >
          <Toggle
            on={ui.notificationCentreHistory}
            onChange={(v) => setUiSettings({ notificationCentreHistory: v })}
            label={tr("settings.pages.keepReadNotifications")}
          />
        </Row>
      </Section>
    </>
  );
}

/** Capacitor-native delivery is separate from browser Web Push. It is shown
 * only inside the actual native client; the app turns it on by itself after
 * connecting (autoEnableNativePush), and this row turns it off or back on. */
function NativePushRow() {
  const available = nativePushSettingsAvailable();
  const [status, setStatus] = useState<"loading" | "unavailable" | "disabled" | "enabling" | "enabled" | "denied" | "failed">("loading");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!available) return;
    void nativePushSettingsStatus().then((next) => setStatus(next.state)).catch(() => setStatus("failed"));
  }, [available]);
  if (!available) return null;
  const enabled = status === "enabled";
  const hint = status === "denied"
    ? tr("settings.pages.nativePushDenied")
    : status === "unavailable"
      ? tr("settings.pages.nativePushUnavailable")
      : tr("settings.pages.nativePushHint");
  const toggle = (next: boolean) => {
    if (busy) return;
    setBusy(true); setError("");
    void (next ? enableNativePushForCurrentAccount() : disableNativePushForCurrentAccount())
      .then((result) => setStatus(result.state))
      .catch((cause) => { setStatus("disabled"); setError(cause instanceof Error ? cause.message : tr("settings.pages.nativePushUpdateFailed")); })
      .finally(() => setBusy(false));
  };
  return (
    <>
      <Row label={tr("settings.pages.mobilePushNotifications")} hint={hint} itemId="notifications.mobilePush">
        {status === "unavailable" || status === "denied"
          ? <span className="tag">{tr("settings.pages.unavailable")}</span>
          : <Button size="sm" busy={busy} onClick={() => toggle(!enabled)}>{enabled ? tr("settings.pages.disable") : tr("settings.pages.enable")}</Button>}
      </Row>
      {error && <div className="form-error settings-row-error" role="alert">{error}</div>}
    </>
  );
}

type PhonePushDelivery = Awaited<ReturnType<typeof api.nativePushDelivery>>;
const PHONE_PUSH_PROBLEM: Record<NonNullable<PhonePushDelivery["problem"]>, TranslationKey> = {
  unreachable: "settings.pages.phonePushUnreachable",
  "rate-limited": "settings.pages.phonePushRateLimited",
  "no-credential": "settings.pages.phonePushNoCredential",
  "credential-rejected": "settings.pages.phonePushCredentialRejected",
  error: "settings.pages.phonePushError",
};

/** Whether this person's phones actually get pushes. A registered phone looks
 *  "on" even when the push service is unreachable or holds no APNs key, so
 *  the server's observed delivery is shown here, on the computer as well as
 *  on the phone. Hidden until a phone is registered. */
function PhonePushDeliveryRow() {
  const [delivery, setDelivery] = useState<PhonePushDelivery | undefined>();
  useEffect(() => {
    let live = true;
    void api.nativePushDelivery().then((next) => { if (live) setDelivery(next); }).catch(() => undefined);
    return () => { live = false; };
  }, []);
  if (!delivery || delivery.phones === 0) return null;
  const failing = delivery.state === "failing";
  const reason = delivery.route === "none"
    ? tr("settings.pages.phonePushOff")
    : failing ? tr(PHONE_PUSH_PROBLEM[delivery.problem ?? "error"]) : tr("settings.pages.phonePushOkHint");
  const hint = failing && delivery.pending > 0 ? `${reason} ${tr("settings.pages.phonePushPending", { count: delivery.pending })}` : reason;
  return (
    <Row label={tr("settings.pages.phonePushDelivery")} hint={hint} itemId="notifications.phoneDelivery">
      {failing
        ? <Badge tone="warning" dot>{tr("settings.pages.phonePushNotDelivering")}</Badge>
        : delivery.state === "ok"
          ? <Badge tone="success" dot>{tr("settings.pages.phonePushDelivering")}</Badge>
          : <Badge>{tr("settings.pages.phonePushUnknown")}</Badge>}
    </Row>
  );
}

/** Web push toggle — notifications keep arriving after the tab closes.
 *  Subscription state lives in the browser's push manager, not localStorage. */
function PushRow() {
  const unsupported = pushUnsupportedReason();
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [tested, setTested] = useState("");
  useEffect(() => {
    if (unsupported) return;
    void reconcilePushSubscription()
      .then(setOn)
      .catch((cause) => {
        setOn(false);
        setErr(cause instanceof Error ? cause.message : String(cause));
      });
  }, [unsupported]);

  const toggle = (v: boolean) => {
    if (busy) return;
    setBusy(true);
    setErr("");
    void (v ? enablePush() : disablePush())
      .then(() => setOn(v))
      .catch((e) => setErr(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };

  return (
    <>
      <Row
        label={tr("settings.pages.pushNotifications")}
        hint={unsupported ?? tr("settings.pages.pushDeliveryHint")}
        itemId="notifications.push"
      >
        {unsupported
          ? <span className="tag">{tr("settings.pages.unavailable")}</span>
          : <Toggle on={on} onChange={toggle} label={tr("settings.pages.pushNotifications")} />}
      </Row>
      {on && !unsupported && (
        <Row label={tr("settings.pages.testPush")} hint={tr("settings.pages.sendsATestNotificationThroughThePush")}>
          <Button
            size="sm"
            busy={busy}
            onClick={() => {
              setTested("");
              setErr("");
              void sendTestPush().then((r) => setTested(describePushTest(r)))
                .catch((e) => setErr(e instanceof Error ? e.message : String(e)));
            }}
          >{tr("settings.pages.sendTest")}</Button>
          {tested && <span className="muted">{tested}</span>}
        </Row>
      )}
      {err && <div className="muted" role="alert">{err}</div>}
    </>
  );
}

interface BehaviorInstructionsRecord {
  text: string;
  /** Read-only: where the server keeps the file (shown in the hint). */
  pathLabel: string;
}

// Instance-wide instructions file, revisioned by the server: saved when the
// person leaves the field (or the page/window) — never mid-sentence, since
// every save re-provisions running harnesses. Changed on another device
// meanwhile → the person chooses which text to keep (never merged silently).
const behaviorInstructionsSpec = defineSettingsDocument<BehaviorInstructionsRecord>({
  id: "core.behavior-instructions",
  load: async () => {
    const r = await api.behaviorGet();
    return { value: { text: r.text, pathLabel: r.pathLabel }, revision: r.revision };
  },
  save: async (value, expectedRevision) => {
    const r = await api.behaviorPut(value.text, String(expectedRevision ?? ""));
    return { value: { text: r.text, pathLabel: r.pathLabel }, revision: r.revision };
  },
  longText: ["text"],
  labels: () => ({ text: tr("settings.pages.globalInstructions") }),
  textCommit: "blur",
});

function BehaviorInstructionsEditor() {
  const doc = useSettingsDocument(behaviorInstructionsSpec);
  if (doc.phase === "error") {
    return (
      <div className="behavior-editor" data-settings-item="behavior.instructions">
        <ErrorState compact error={doc.loadFailure} onRetry={doc.reload} />
      </div>
    );
  }
  return (
    <div className="behavior-editor" data-settings-item="behavior.instructions">
      <Row
        layout="stacked"
        label={tr("settings.pages.globalInstructions")}
        hint={tr("settings.pages.instructionsHint", { path: doc.value?.pathLabel || "…" })}
      >
        <Textarea
          rows={7}
          {...doc.text("text")}
          placeholder={tr("settings.pages.instructionsAppliedToEveryAgentTurnE")}
          disabled={doc.phase !== "ready"}
          aria-label={tr("settings.pages.globalBehaviorInstructions")}
        />
      </Row>
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
    </div>
  );
}

export function BehaviorPage({ settingsTarget }: { settingsTarget?: SettingsNavigationTarget } = {}) {
  const ui = useUiSettings();
  const device = useSettingsDevice();
  const commandsEnabled = useSyncExternalStore(subscribePackages, () => isPackageEnabled("commands"));
  const [favoriteSubagents, setFavoriteSubagents] = useState(true);
  const [savingFavoriteSubagents, setSavingFavoriteSubagents] = useState(false);
  const [workspaceInstructions, setWorkspaceInstructions] = useState(false);
  const [savingWorkspaceInstructions, setSavingWorkspaceInstructions] = useState(false);
  useEffect(() => {
    void api.subagentPolicyGet()
      .then((policy) => setFavoriteSubagents(policy.enabled))
      .catch((error) => setUiError(friendlyError(tr("settings.pages.loadSubagentPolicyFailed"), error)));
  }, []);
  useEffect(() => {
    void api.workspaceInstructionsPolicyGet()
      .then((policy) => setWorkspaceInstructions(policy.enabled))
      .catch((error) => setUiError(friendlyError(tr("settings.pages.loadWorkspaceInstructionsFailed"), error)));
  }, []);
  // Policy toggles flip at once; a rejection restores the previous value.
  const changeFavoriteSubagents = async (enabled: boolean) => {
    if (savingFavoriteSubagents) return;
    setSavingFavoriteSubagents(true);
    setFavoriteSubagents(enabled);
    try {
      const policy = await api.subagentPolicyPut(enabled);
      setFavoriteSubagents(policy.enabled);
    } catch (error) {
      setFavoriteSubagents(!enabled);
      setUiError(friendlyError(tr("settings.pages.saveSubagentPolicyFailed"), error));
    } finally {
      setSavingFavoriteSubagents(false);
    }
  };
  const changeWorkspaceInstructions = async (enabled: boolean) => {
    if (savingWorkspaceInstructions) return;
    setSavingWorkspaceInstructions(true);
    setWorkspaceInstructions(enabled);
    try {
      const policy = await api.workspaceInstructionsPolicyPut(enabled);
      setWorkspaceInstructions(policy.enabled);
    } catch (error) {
      setWorkspaceInstructions(!enabled);
      setUiError(friendlyError(tr("settings.pages.saveWorkspaceInstructionsFailed"), error));
    } finally {
      setSavingWorkspaceInstructions(false);
    }
  };
  // Only a wide window pins a package window: the tablet and phone shells open
  // them as sheets with no pin (ContextRail.tsx `compact`).
  const pinnedWindowBlock: DeviceBlock = {
    devices: ["desktop"],
    labels: [tr("settings.pages.sharedPinnedWindow")],
    items: ["behavior.sharedPinnedWindow"],
    ownSection: true,
    render: () => (
      <Section title={tr("settings.pages.sectionPackageWindows")}>
        <Row label={tr("settings.pages.sharedPinnedWindow")} hint={tr("settings.pages.sharedPinnedWindowHint")} itemId="behavior.sharedPinnedWindow">
          <Toggle on={ui.sharedPinnedWindow} onChange={(v) => setUiSettings({ sharedPinnedWindow: v })} label={tr("settings.pages.sharedPinnedWindow")} />
        </Row>
      </Section>
    ),
  };
  return (
    <>
      <PageHead title={tr("settings.pages.behavior")} blurb={tr("settings.pages.workspaceSafetyFlowAndGlobalAgentInstructions")} />
      <Section title={tr("settings.pages.sectionSessions")}>
        <Row label={tr("settings.pages.confirmBeforeArchivingSessions")} hint={tr("settings.pages.askBeforeASessionIsMovedTo")} itemId="behavior.confirmArchive">
          <Toggle on={ui.confirmSessionArchive} onChange={(v) => setUiSettings({ confirmSessionArchive: v })} label={tr("settings.pages.confirmArchive")} />
        </Row>
      </Section>
      <Section title={tr("settings.pages.sectionAgents")}>
        <Row label={tr("settings.pages.favoriteSubagents")} hint={tr("settings.pages.favoriteSubagentsHint")} itemId="behavior.favoriteSubagents">
          <Toggle
            on={favoriteSubagents}
            disabled={savingFavoriteSubagents}
            onChange={(value) => void changeFavoriteSubagents(value)}
            label={tr("settings.pages.favoriteSubagents")}
          />
        </Row>
        <Row
          label={tr("settings.pages.workspaceInstructions")}
          hint={tr("settings.pages.workspaceInstructionsHint")}
          itemId="behavior.workspaceInstructions"
        >
          <Toggle
            on={workspaceInstructions}
            disabled={savingWorkspaceInstructions}
            onChange={(value) => void changeWorkspaceInstructions(value)}
            label={tr("settings.pages.workspaceInstructions")}
          />
        </Row>
        {commandsEnabled && (
          <Row label={tr("settings.pages.slashCommandsSnippets")} hint={tr("settings.pages.commandsHint")}>
            <Button size="sm" variant="quiet" onClick={() => openSettingsPage("commands")}>{tr("settings.pages.openCommands")}</Button>
          </Row>
        )}
      </Section>
      <Section title={tr("settings.pages.sectionInstructions")}>
        <BehaviorInstructionsEditor />
      </Section>
      <Section title={tr("settings.pages.sectionEditor")}>
        <Row label={tr("settings.pages.editorAutosave")} hint={tr("settings.pages.savesEditsAfterAShortPauseRevision")} itemId="behavior.autosave">
          <Toggle on={ui.editorAutosave} onChange={(v) => setUiSettings({ editorAutosave: v })} label={tr("settings.pages.editorAutosave")} />
        </Row>
      </Section>
      {blocksOnDevice([pinnedWindowBlock], device)}
      <OtherDevicesSection device={device} blocks={[pinnedWindowBlock]} target={settingsTarget?.itemId} />
    </>
  );
}

/** Canvas is a per-project opt-in, so this reads the selected project rather
 * than whichever project is currently open. */
function ProjectCanvasToggle({ projectId }: { projectId: string }) {
  const enabled = useSyncExternalStore(
    subscribeWorkspaceCanvasEnabled,
    () => workspaceCanvasEnabledForProject(projectId),
  );
  const label = tr("settings.pages.projectCanvasHint");
  return (
    <Toggle
      on={enabled}
      onChange={(next) => setWorkspaceCanvasEnabledForProject(projectId, next)}
      label={label}
    />
  );
}

/** Optional package views (the Tasks tab) are per-project opt-ins too. */
function ProjectProfileToggle({ projectId, profileId, label }: { projectId: string; profileId: string; label: string }) {
  const enabled = useSyncExternalStore(
    subscribeWorkbenchProfileOffers,
    () => workbenchProfileOfferedForProject(profileId, projectId),
  );
  return (
    <Toggle
      on={enabled}
      onChange={(next) => setWorkbenchProfileOfferedForProject(profileId, projectId, next)}
      label={tr("settings.pages.projectProfileTabHint", { label })}
    />
  );
}

function ProjectProfileRows({ projectId }: { projectId: string }) {
  const optional = useOptionalWorkbenchProfiles();
  return (
    <>
      {optional.map(({ profile }) => (
        <Row
          key={profile.id}
          label={tr("settings.pages.projectProfileTab", { label: profile.label })}
          hint={tr("settings.pages.projectProfileTabHint", { label: profile.label })}
          itemId={`projects.profile.${profile.id}`}
        >
          <ProjectProfileToggle projectId={projectId} profileId={profile.id} label={profile.label} />
        </Row>
      ))}
    </>
  );
}

/** One interface for every project, or one per project. Personal: it picks
 * which arrangement this account sees and never rewrites a project's record. */
function ProjectInterfaceSection({ activeProject }: { activeProject: Project | undefined }) {
  const mode = useProjectInterfaceMode();
  const spaceId = mobileRailSpaceId(activeProject, useSpaces().activeSpaceId);
  const activeId = activeProject?.id ?? null;
  // Phone composer buttons live in their own map (mobileRail), not in the
  // presentation records, so they are carried across here.
  const copyRail = (projectId: string, onlyIfEmpty: boolean) => {
    const source = readMobileRail(mobileRailScopeKey(spaceId, projectId));
    const target = mobileRailScopeKey(spaceId, SHARED_PRESENTATION_SCOPE);
    if (source === null || (onlyIfEmpty && readMobileRail(target) !== null)) return;
    writeMobileRail(target, parseMobileRail(source));
  };
  const choose = (next: ProjectInterfaceMode) => {
    if (next === "shared" && activeId !== null) copyRail(activeId, true);
    chooseProjectInterface(next, activeId);
  };
  const copyCurrent = () => {
    if (activeId === null) return;
    copyRail(activeId, false);
    copyProjectPresentationToShared(activeId);
  };
  return (
    <Section title={tr("projectcomposition.interfaceTitle")} hint={tr("projectcomposition.interfaceHint")} itemId="projects.interface">
      <Row
        label={tr("projectcomposition.interfaceMode")}
        hint={mode === "shared" ? tr("projectcomposition.interfaceSharedHint") : tr("projectcomposition.interfacePerProjectHint")}
      >
        <Seg
          label={tr("projectcomposition.interfaceMode")}
          value={mode}
          options={[
            ["shared", tr("projectcomposition.interfaceShared")],
            ["per-project", tr("projectcomposition.interfacePerProject")],
          ]}
          onChange={choose}
        />
      </Row>
      {mode === "shared" && activeProject && (
        <Row
          label={tr("projectcomposition.interfaceCopyCurrent", { project: activeProject.name || activeProject.path })}
          hint={tr("projectcomposition.interfaceCopyCurrentHint")}
        >
          <Button size="sm" variant="quiet" onClick={copyCurrent}>{tr("common.apply")}</Button>
        </Row>
      )}
    </Section>
  );
}

export function ProjectsPage() {
  const registryProjects = useStore((s) => s.projectRegistry.projects);
  const sessions = useStore((s) => s.sessions);
  // The picker is a project list like any other: it follows the same stored sort
  // and manual order as the sidebar, or a project sits in one place here and
  // another there and the saved order looks lost.
  const latestProjectActivity = useCallback((projectId: string) => sessions.reduce(
    (value, session) => session.projectId === projectId
      ? Math.max(value, session.lastTurnAt ?? session.createdAt)
      : value,
    0,
  ), [sessions]);
  const projects = useOrderedProjects(rootProjects(registryProjects) as typeof registryProjects, latestProjectActivity);
  // A private room follows its project, so this page edits the project.
  const activeProjectId = useStore((s) => rootProjectId(s.projectRegistry.projects, s.activeProjectId));
  const interfaceMode = useProjectInterfaceMode();
  const models = useStore((s) => s.models).filter(modelSupportsTextWorkflow);
  const sessionDefaults = useSessionDefaults();
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [harnesses, setHarnesses] = useState<HarnessSnapshot[]>([]);
  const [picking, setPicking] = useState(false);
  const selectedProject = projects.find((project) => project.id === selectedProjectId)
    ?? projects.find((project) => project.id === activeProjectId)
    ?? projects[0];
  const selectedHarnessId = selectedProject?.defaults?.harness?.mode === "pinned"
    ? selectedProject.defaults.harness.harnessId
    : undefined;
  const remembersSelectedModel = projectRemembersModelSelection(selectedProject?.defaults);
  const selectedProjectModel = remembersSelectedModel && selectedProject?.defaults?.model
    ? {
        ...selectedProject.defaults.model,
        ...(selectedHarnessId ? { harnessId: selectedHarnessId } : {}),
      }
    : undefined;
  const globalModel = resolveSessionDefaultModel(null, sessionDefaults.defaultModel, models[0]);
  const globalModelName = globalModel
    ? models.find((model) =>
        model.providerID === globalModel.providerID && model.modelID === globalModel.modelID
        && (!globalModel.harnessId || model.harnessId === globalModel.harnessId))?.name
      ?? globalModel.modelID
    : tr("settings.pages.noModelAvailable");

  useEffect(() => {
    let cancelled = false;
    setHarnesses([]);
    if (!selectedProject) return;
    void api.harnessSnapshots(selectedProject.id)
      .then((snapshots) => { if (!cancelled) setHarnesses(snapshots); })
      .catch((error) => {
        if (!cancelled) setUiError(friendlyError(tr("settings.pages.loadHarnessesFailed"), error));
      });
    return () => { cancelled = true; };
  }, [selectedProject?.id]);

  // Project defaults are optimistic: the control moves at once and a
  // rejection restores it with the usual notice (saveProjectDefaultsOptimistic).
  const saveDefaults = async (projectId: string, defaults: ProjectDefaults, failure: string) => {
    try {
      await saveProjectDefaultsOptimistic(projectId, defaults);
    } catch (error) {
      setUiError(friendlyError(failure, error));
    }
  };
  const saveHarness = (projectId: string, harness: HarnessSelection | null) =>
    saveDefaults(projectId, { harness }, tr("settings.pages.saveHarnessFailed"));
  const saveModel = async (projectId: string, model?: ModelRef & { harnessId?: string }) => {
    if (!model) return;
    await saveDefaults(projectId, {
      rememberModelSelection: true,
      model: { providerID: model.providerID, modelID: model.modelID },
      ...(model.harnessId ? { harness: { mode: "pinned", harnessId: model.harnessId } as const } : {}),
    }, tr("settings.pages.saveModelFailed"));
  };
  const saveIsolation = (projectId: string, defaults: Pick<ProjectDefaults, "isolation" | "isolateByDefault">) =>
    saveDefaults(projectId, defaults, tr("settings.pages.saveIsolationFailed"));
  const setModelMemory = (projectId: string, enabled: boolean) => {
    const project = projects.find((candidate) => candidate.id === projectId);
    return saveDefaults(projectId, enabled
      ? { rememberModelSelection: true, model: project?.defaults?.model ?? globalModel ?? null }
      : { rememberModelSelection: false }, tr("settings.pages.modelMemoryFailed"));
  };

  return (
    <div className="projects-settings-page">
      <ProjectInterfaceSection activeProject={projects.find((project) => project.id === activeProjectId)} />
      <div className="projects-settings-picker">
        {selectedProject && (
          <ProjectPicker
            className="project-selector"
            label={tr("settings.pages.projects")}
            ariaLabel={`${tr("settings.pages.projects")}: ${selectedProject.name || selectedProject.path}`}
            projects={projects}
            value={selectedProject.id}
            itemDetail={(project) => project.id === activeProjectId
              ? `${project.path} · ${tr("settings.pages.active")}`
              : project.path}
            onPick={setSelectedProjectId}
          />
        )}
        {/* The path belongs to the picked project: right under the picker on a
            phone, not under the Add button the picker wraps above. */}
        {selectedProject && (
          <p className="projects-settings-path ui-meta ui-ellipsis" title={selectedProject.path}>
            <bdi className="mono">{selectedProject.path}</bdi>
          </p>
        )}
        <Button size="sm" variant="quiet" iconStart={PlusIcon} onClick={() => setPicking(true)}>{tr("settings.pages.addProject")}</Button>
      </div>
      {selectedProject ? (
        <>
          <Section title={tr("projectappearancedialog.projectAppearance")} itemId="projects.appearance">
            <ProjectAppearanceDialogCore key={selectedProject.id} project={selectedProject} inline />
          </Section>

          {/* Canvas ships off. A project turns it on here or from the header
              menu; nothing enables it implicitly. */}
          <Section
            title={tr("settings.pages.sectionWorkspace")}
            {...(interfaceMode === "shared" ? { hint: tr("projectcomposition.interfaceSharedNote") } : {})}
          >
            <Row label={tr("settings.pages.projectCanvas")} hint={tr("settings.pages.projectCanvasHint")} itemId="projects.canvas">
              <ProjectCanvasToggle projectId={selectedProject.id} />
            </Row>
            <ProjectProfileRows projectId={selectedProject.id} />
          </Section>

          <ProjectSettingsPagesSection project={selectedProject} />

          <Section title={tr("settings.pages.newSession")}>
            <Row label={tr("settings.pages.defaultHarness")} hint={tr("settings.pages.overridesTheGlobalDefaultForNewSessions")} itemId="projects.executionHarness">
              <Select
                label={tr("settings.pages.defaultHarness")}
                ariaLabel={tr("settings.pages.defaultHarnessFor", { project: selectedProject.name || selectedProject.path })}
                value={selectedProject.defaults?.harness === null || selectedProject.defaults?.harness === undefined
                  ? "inherit"
                  : selectedProject.defaults.harness.mode === "auto" ? "auto" : selectedProject.defaults.harness.harnessId}
                options={[
                  { value: "inherit", label: tr("settings.pages.inheritGlobalDefault") },
                  { value: "auto", label: tr("settings.pages.auto") },
                  ...harnesses.map((snapshot) => ({
                    value: snapshot.identity.id,
                    label: snapshot.identity.name,
                    detail: snapshot.availability.state === "ready" ? tr("settings.pages.ready") : tr("settings.pages.setupMayBeRequired"),
                  })),
                ]}
                onChange={(value) => void saveHarness(
                  selectedProject.id,
                  value === "inherit" ? null : value === "auto" ? { mode: "auto" } : { mode: "pinned", harnessId: value },
                )}
              />
            </Row>
            <Row
              label={tr("settings.pages.defaultModel")}
              hint={remembersSelectedModel
                ? tr("settings.pages.updatedWheneverYouChooseAModel")
                : tr("settings.pages.offNewSessionsUseValue", { model: globalModelName })}
              itemId="projects.defaultModel"
            >
              <ModelPicker
                direction="down"
                className="project-default-model-picker"
                models={models}
                harnessId={selectedHarnessId}
                value={selectedProjectModel}
                recommended={globalModel}
                onPick={(model) => void saveModel(selectedProject.id, model)}
              />
              {remembersSelectedModel && (
                <Button size="sm" variant="ghost" onClick={() => void setModelMemory(selectedProject.id, false)}>
                  {tr("settings.registry.globalDefaultModel")}
                </Button>
              )}
            </Row>
            <Row label={tr("settings.pages.rememberModelSelection")} hint={tr("settings.pages.rememberModelHint")} itemId="projects.modelMemory">
              <Toggle
                on={remembersSelectedModel}
                onChange={(enabled) => void setModelMemory(selectedProject.id, enabled)}
                label={tr("settings.pages.rememberModelSelectionForValue", { project: selectedProject.name || selectedProject.path })}
              />
            </Row>
          </Section>

          {/* Each person chooses cleanup for each project; it reaches only
              their own chats here. */}
          <ProjectCleanupSections
            key={selectedProject.id}
            projectId={selectedProject.id}
            projectIds={projects.map((project) => project.id)}
          />

          {/* Isolation ships off: until a project opts in, no isolation
              control appears anywhere. A virtualized environment is the
              planned second level and is shown but not selectable yet. */}
          <Section title={tr("settings.pages.sectionIsolation")}>
            <Row label={tr("settings.pages.isolationLevel")} hint={tr("settings.pages.isolationLevelHint")} itemId="projects.isolation">
              <Seg
                label={tr("settings.pages.isolationLevel")}
                value={projectIsolationLevel(selectedProject.defaults)}
                options={[
                  ["off", tr("settings.pages.isolationOff")],
                  ["workspace", tr("settings.pages.isolationWorkspace")],
                ]}
                onChange={(isolation) => void saveIsolation(selectedProject.id, { isolation })}
              />
            </Row>
            {projectIsolationLevel(selectedProject.defaults) === "workspace" && (
              <Row label={tr("settings.pages.isolateByDefault")} hint={tr("settings.pages.isolateByDefaultHint")} itemId="projects.isolateByDefault">
                <Toggle
                  on={projectIsolatesByDefault(selectedProject.defaults)}
                  onChange={(isolateByDefault) => void saveIsolation(selectedProject.id, { isolateByDefault })}
                  label={tr("settings.pages.isolateByDefault")}
                />
              </Row>
            )}
            <Row label={tr("settings.pages.isolationEnvironment")} hint={tr("settings.pages.isolationEnvironmentHint")}>
              <Badge>{tr("settings.pages.isolationLater")}</Badge>
            </Row>
          </Section>

          <Section title={tr("settings.pages.sectionDanger")} tone="danger">
            <Row label={tr("settings.pages.removeProjectButton")} hint={tr("settings.pages.removeProjectHint")}>
              <Button
                size="sm"
                variant="danger"
                onClick={() => { void confirmAlert(tr("settings.pages.removeProjectValueFromPolyth", { value: selectedProject.name || selectedProject.path }), { title: tr("settings.pages.removeProject"), confirmLabel: tr("common.remove") }).then((ok) => { if (ok) void removeProject(selectedProject.id).catch((e) => setUiError(friendlyError(tr("common.error"), e))); }); }}
              >{tr("common.remove")}</Button>
            </Row>
          </Section>
        </>
      ) : (
        <EmptyState
          title={tr("settings.pages.noActiveProject")}
          body={tr("sidebar.chooseAProjectPathToStart")}
          action={{ label: tr("settings.pages.addProject"), onClick: () => setPicking(true) }}
        />
      )}
      {picking && <ProjectFolderDialog onClose={() => setPicking(false)} />}
    </div>
  );
}

/** Every page a package adds to a project's settings dialog (Repositories,
 * Approvals, Memory…) is reachable from here too, for the project picked
 * above, not only from that project's own menu. Each opens in the same
 * dialog, so a package page renders exactly as it does there. */
function ProjectSettingsPagesSection({ project }: { project: Project }) {
  const [, setVersion] = useState(0);
  useEffect(() => subscribeProjectSettings(() => setVersion((value) => value + 1)), []);
  const [openId, setOpenId] = useState<string | null>(null);
  const pages = listProjectSettings(project.id);
  if (pages.length === 0) return null;
  return (
    <Section title={tr("settings.pages.sectionProjectPages")} hint={tr("settings.pages.sectionProjectPagesHint")} itemId="projects.pages">
      {pages.map((page) => (
        <Row key={page.id} label={page.label} hint={page.description} itemId={`projects.page.${page.id}`}>
          <Button
            size="sm"
            data-project-settings-contribution={page.id}
            aria-label={tr("settings.pages.openProjectPage", { page: page.label })}
            onClick={() => setOpenId(page.id)}
          >{tr("settings.pages.openProjectPageShort")}</Button>
        </Row>
      ))}
      {openId && (
        <ProjectAppearanceDialog
          key={`${project.id}:${openId}`}
          project={project}
          initialPage={`contribution:${openId}`}
          onClose={() => setOpenId(null)}
        />
      )}
    </Section>
  );
}

function McpServerForm({ existing, onDone }: { existing?: McpServerDto; onDone: () => void }) {
  const [name, setName] = useState(existing?.name ?? "");
  const [kind, setKind] = useState<"stdio" | "http">(existing?.transport.kind ?? "stdio");
  const [command, setCommand] = useState(existing?.transport.kind === "stdio" ? existing.transport.command : "");
  const [args, setArgs] = useState(existing?.transport.kind === "stdio" ? existing.transport.args.join(" ") : "");
  const [url, setUrl] = useState(existing?.transport.kind === "http" ? existing.transport.url : "");
  // Env keys / header names with values entered once; values are write-only.
  // Editing prefills the key names with EMPTY values — stored values are never
  // echoed back; leaving a value blank keeps the stored one.
  const [secretRows, setSecretRows] = useState<Array<{ key: string; value: string }>>(() => {
    if (!existing) return [];
    const keys = existing.transport.kind === "stdio" ? existing.transport.envKeys : existing.transport.headersSecretRefs;
    return keys.map((key) => ({ key, value: "" }));
  });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const keys = secretRows.map((r) => r.key.trim()).filter(Boolean);
      const secrets: Record<string, string> = {};
      for (const r of secretRows) if (r.key.trim() && r.value) secrets[r.key.trim()] = r.value;
      const transport: McpTransport = kind === "stdio"
        ? { kind: "stdio", command: command.trim(), args: args.trim() ? args.trim().split(/\s+/) : [], envKeys: keys }
        : { kind: "http", url: url.trim(), headersSecretRefs: keys };
      if (existing) {
        await api.mcpUpdate(existing.id, {
          name: name.trim(), transport,
          ...(Object.keys(secrets).length ? { secrets } : {}),
        }, existing.revision);
      } else {
        await api.mcpCreate({ name: name.trim(), transport, ...(Object.keys(secrets).length ? { secrets } : {}) });
      }
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mcp-form">
      <div className="mcp-form-row">
        <TextInput uiSize="sm" value={name} placeholder={tr("settings.pages.name")} className="mcp-server-name" onChange={(e) => setName(e.target.value)} aria-label={tr("settings.pages.serverName")} />
        <Seg value={kind} options={[["stdio", "stdio"], ["http", "HTTP"]]} onChange={setKind} />
      </div>
      {kind === "stdio" ? (
        <div className="mcp-form-row">
          <TextInput uiSize="sm" value={command} placeholder={tr("settings.pages.commandNoShell")} className="mcp-command" onChange={(e) => setCommand(e.target.value)} aria-label={tr("settings.pages.command")} />
          <TextInput uiSize="sm" value={args} placeholder={tr("settings.pages.argsSpaceSeparated")} onChange={(e) => setArgs(e.target.value)} aria-label={tr("settings.pages.arguments")} />
        </div>
      ) : (
        <div className="mcp-form-row">
          <TextInput uiSize="sm" value={url} placeholder={tr("settings.pages.httpsHostMcp")} onChange={(e) => setUrl(e.target.value)} aria-label={tr("settings.pages.serverUrl")} />
        </div>
      )}
      <div className="mcp-secrets">
        <div className="stat-label">{kind === "stdio" ? tr("settings.pages.environmentSecrets") : tr("settings.pages.headerSecrets")} <span className="muted">{tr("settings.pages.valuesStoredServerSideNeverShownAgain")}</span></div>
        {secretRows.map((row, i) => (
          <div key={i} className="mcp-form-row">
            <TextInput uiSize="sm" value={row.key} placeholder={kind === "stdio" ? tr("settings.pages.envKey") : tr("settings.pages.headerName")} className="mcp-secret-key"
              onChange={(e) => setSecretRows((rs) => rs.map((r, j) => j === i ? { ...r, key: e.target.value } : r))} />
            <TextInput uiSize="sm" type="password" value={row.value} placeholder={tr("settings.pages.value")}
              onChange={(e) => setSecretRows((rs) => rs.map((r, j) => j === i ? { ...r, value: e.target.value } : r))} />
            <IconButton icon={DeleteIcon} size="sm" variant="danger" label={`${tr("common.remove")} ${tr("settings.pages.secret")}`} onClick={() => setSecretRows((rs) => rs.filter((_, j) => j !== i))} />
          </div>
        ))}
        <Button size="sm" variant="ghost" onClick={() => setSecretRows((rs) => [...rs, { key: "", value: "" }])}>{tr("settings.pages.secret")}</Button>
      </div>
      {error && <div className="form-error">{error}</div>}
      <div className="mcp-form-row">
        <Button size="sm" busy={busy} disabled={!name.trim() || (kind === "stdio" ? !command.trim() : !url.trim())} onClick={() => void submit()}>
          {existing ? tr("settings.pages.saveChanges") : tr("settings.pages.addServer")}
        </Button>
        {existing && <Button size="sm" disabled={busy} onClick={onDone}>{tr("common.cancel")}</Button>}
      </div>
    </div>
  );
}

/** Paste an mcpServers JSON block, preview the mapped entries, then save. */
function McpImportForm({ existingNames, onDone }: { existingNames: string[]; onDone: () => void }) {
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<McpImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<string[]>([]);

  const doImport = async () => {
    if (!preview) return;
    setBusy(true);
    const out: string[] = [];
    for (const entry of preview.entries) {
      try {
        await api.mcpCreate({
          name: entry.name, transport: entry.transport,
          ...(entry.secrets ? { secrets: entry.secrets } : {}),
          ...(entry.enabled === false ? { enabled: false } : {}),
        });
        out.push(`✓ ${entry.name}`);
      } catch (e) {
        out.push(`✗ ${entry.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
      setResults([...out]);
    }
    setBusy(false);
    if (out.every((line) => line.startsWith("✓"))) onDone();
  };

  return (
    <div className="mcp-form" data-settings-item="mcp.import">
      <div className="stat-label">{tr("settings.pages.importJson")}{" "}<span className="muted">{tr("settings.pages.mcpserversBlockClaudeOrOpencodeShapeEnv")}</span></div>
      <Textarea
        rows={6}
        className="mono"
        placeholder={tr("settings.pages.valueNN")}
        value={text}
        onChange={(e) => { setText(e.target.value); setPreview(null); setResults([]); }}
      />
      {preview && (
        <div className="mcp-import-preview">
          {preview.entries.map((entry) => {
            const dup = existingNames.includes(entry.name);
            const secretKeys = entry.transport.kind === "stdio" ? entry.transport.envKeys : entry.transport.headersSecretRefs;
            return (
              <div key={entry.name} className="set-row-hint mono">
                {dup ? "⚠" : "+"} {entry.name} · {entry.transport.kind === "stdio"
                  ? `${entry.transport.command} ${entry.transport.args.join(" ")}`.trim()
                  : entry.transport.url}
                {secretKeys.length > 0 && <span className="secret-redacted"> {tr("settings.pages.secrets")}{" "}{secretKeys.join(", ")}</span>}
                {dup && <span> {tr("settings.pages.nameAlreadyExistsWillFail")}</span>}
              </div>
            );
          })}
          {preview.errors.map((e, i) => <div key={i} className="form-error">{e}</div>)}
        </div>
      )}
      {results.map((line, i) => (
        <div key={i} className={line.startsWith("✗") ? "form-error" : "set-row-hint"}>{line}</div>
      ))}
      <div className="mcp-form-row">
        <Button size="sm" disabled={busy || !text.trim()} onClick={() => setPreview(parseMcpServersJson(text))}>
          {tr("settings.pages.preview")}</Button>
        <Button size="sm" busy={busy} disabled={!preview || preview.entries.length === 0} onClick={() => void doImport()}>
          {busy
            ? tr("settings.pages.importing")
            : (preview?.entries.length ?? 0) === 1
              ? tr("settings.pages.importOneServer")
              : tr("settings.pages.importValueServers", { count: preview?.entries.length ?? 0 })}
        </Button>
        <Button size="sm" disabled={busy} onClick={onDone}>{tr("common.cancel")}</Button>
      </div>
    </div>
  );
}

function mcpStatusBadge(status: McpServerDto["status"]): { label: string; tone: "neutral" | "success" | "danger" } {
  if (status === "connected") return { label: tr("settings.pages.mcpStatusConnected"), tone: "success" };
  if (status === "error") return { label: tr("settings.pages.mcpStatusError"), tone: "danger" };
  if (status === "disabled") return { label: tr("settings.pages.mcpStatusDisabled"), tone: "neutral" };
  return { label: tr("settings.pages.mcpStatusStarting"), tone: "neutral" };
}

export function McpPage({ embedded = false }: { embedded?: boolean }) {
  const [servers, setServers] = useState<McpServerDto[]>([]);
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [testMsg, setTestMsg] = useState<Record<string, string>>({});
  const [probing, setProbing] = useState<string | null>(null);
  const refresh = () => void api.mcpList().then(setServers);
  useEffect(() => { refresh(); }, []);

  const probe = async (s: McpServerDto) => {
    setProbing(s.id);
    const r = await api.mcpProbe(s.id).catch((e) => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
    setProbing(null);
    setTestMsg((m) => ({ ...m, [s.id]: `${r.ok ? "✓" : "✗"} ${r.message}` }));
    refresh();
  };
  // Enable and remove reflect at once; a rejection restores the row (at its
  // place) and reports, then the list is re-read. Each request is sent once.
  const setServerEnabled = (s: McpServerDto, enabled: boolean) => {
    setServers((current) => current.map((item) => item.id === s.id ? { ...item, enabled } : item));
    void api.mcpUpdate(s.id, { enabled }, s.revision)
      .catch((error) => {
        setServers((current) => current.map((item) => item.id === s.id ? { ...item, enabled: s.enabled } : item));
        setUiError(friendlyError(tr("common.error"), error));
      })
      .finally(refresh);
  };
  const removeServer = (s: McpServerDto) => {
    const index = servers.findIndex((item) => item.id === s.id);
    setServers((current) => current.filter((item) => item.id !== s.id));
    void api.mcpRemove(s.id)
      .catch((error) => {
        setServers((current) => current.some((item) => item.id === s.id)
          ? current
          : [...current.slice(0, index), s, ...current.slice(index)]);
        setUiError(friendlyError(tr("common.error"), error));
      })
      .finally(refresh);
  };

  return (
    <div className="mcp-page">
      {!embedded && <PageHead title={tr("settings.pages.mcp")} blurb={tr("settings.pages.modelContextProtocolServersAppliedToThe")} />}
      {embedded && <p className="mcp-page-intro ui-meta">{tr("settings.pages.mcpEmbeddedHint")}</p>}
      <div className="mcp-list" data-settings-item="mcp.servers">
        {servers.length === 0 && !adding && (
          <EmptyState
            compact={embedded}
            icon="server"
            title={tr("settings.pages.noMcpServersConfigured")}
            body={tr("settings.pages.addAStdioOrHttpServerThe")}
          />
        )}
        {servers.map((s) => {
          const status = mcpStatusBadge(s.enabled ? s.status : "disabled");
          return editingId === s.id ? (
            <McpServerForm key={s.id} existing={s} onDone={() => { setEditingId(null); refresh(); }} />
          ) : (
            <div key={s.id} className="set-row mcp-server-row">
              <div className="set-row-text">
                <div className="set-row-label mcp-server-title">
                  <span>{s.name}</span>
                  <Badge tone={status.tone} dot>{status.label}</Badge>
                </div>
                <div className="set-row-hint mono mcp-server-transport">
                  {s.transport.kind === "stdio"
                    ? `${s.transport.command} ${s.transport.args.join(" ")}`.trim()
                    : s.transport.url}
                  {s.transport.kind === "stdio" && s.transport.envKeys.length > 0 && (
                    <span className="secret-redacted"> {tr("settings.pages.env")}{" "}{s.transport.envKeys.join(", ")}</span>
                  )}
                  {s.transport.kind === "http" && s.transport.headersSecretRefs.length > 0 && (
                    <span className="secret-redacted"> {tr("settings.pages.headers")}{" "}{s.transport.headersSecretRefs.join(", ")}</span>
                  )}
                </div>
                {(testMsg[s.id] || s.lastError) && <div className="set-row-hint">{testMsg[s.id] ?? s.lastError}</div>}
              </div>
              <div className="set-row-control">
                <Button size="sm" variant="quiet" busy={probing === s.id} title={tr("settings.pages.mcpCheckHint")} onClick={() => void probe(s)}>
                  {tr("settings.pages.mcpCheck")}
                </Button>
                <IconButton icon={EditIcon} size="sm" variant="ghost" label={tr("settings.pages.mcpEditServer", { name: s.name })} onClick={() => setEditingId(s.id)} />
                <IconButton
                  icon={DeleteIcon}
                  size="sm"
                  variant="ghost"
                  label={tr("settings.pages.mcpRemoveServer", { name: s.name })}
                  onClick={() => { void confirmAlert(tr("settings.pages.removeMcpServerValue", { name: s.name }), { title: tr("settings.pages.removeMcpServer"), confirmLabel: tr("common.remove") }).then((ok) => { if (ok) removeServer(s); }); }}
                />
                <Toggle
                  on={s.enabled}
                  onChange={(enabled) => setServerEnabled(s, enabled)}
                  label={tr("settings.pages.mcpEnableServer", { name: s.name })}
                />
              </div>
            </div>
          );
        })}
      </div>
      {adding && <McpServerForm onDone={() => { setAdding(false); refresh(); }} />}
      {importing && <McpImportForm existingNames={servers.map((s) => s.name)} onDone={() => { setImporting(false); refresh(); }} />}
      {!adding && !importing && (
        <div className="mcp-page-actions">
          <Button size="sm" iconStart={PlusIcon} onClick={() => setAdding(true)}>{tr("settings.pages.mcpAddServer")}</Button>
          <Button size="sm" variant="ghost" onClick={() => setImporting(true)}>{tr("settings.pages.importJson2")}</Button>
        </div>
      )}
    </div>
  );
}

/** What automatic updates are doing, or did last, for the About row. */
function autoUpdateHint(state: ServerAutoUpdateDto): string {
  if (state.unavailable) return state.unavailable;
  const version = state.available ?? "";
  const now = state.phase === "waiting" && version
    ? tr("settings.pages.autoUpdateWaiting", { version, count: String(state.busy) })
    : state.phase === "installing" && version ? tr("settings.pages.autoUpdateInstalling", { version })
    : state.phase === "restarting" && version ? tr("settings.pages.autoUpdateRestarting", { version })
    : state.problem ? tr("settings.pages.autoUpdateProblem", { message: state.problem })
    : state.last
      ? state.last.ok
        ? tr("settings.pages.autoUpdateDone", { from: state.last.from, to: state.last.to })
        : tr("settings.pages.autoUpdateFailed", { to: state.last.to, message: state.last.message })
      : state.install === "checkout"
        ? tr("settings.pages.autoUpdateCheckoutHint", { source: state.source || "git" })
        : tr("settings.pages.autoUpdateServerHint", { manager: state.install === "homebrew" ? "Homebrew" : "npm" });
  return state.canChange ? now : `${now} ${tr("settings.pages.autoUpdateOwnerOnly")}`;
}

export function AboutPage() {
  const [info, setInfo] = useState<SystemInfoDto | null>(null);
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState("");
  const [release, setRelease] = useState<ReleaseDownloadsDto | null>(null);
  const desktop = desktopBridge() !== undefined;
  useEffect(() => {
    void api.systemInfo().then(setInfo).catch((e) => setErr(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => {
    if (desktop) return;
    void api.releaseDownloads().then(setRelease).catch(() => setRelease(null));
  }, [desktop]);
  const [autoUpdate, setAutoUpdate] = useState<ServerAutoUpdateDto | null>(null);
  const [autoUpdateSaving, setAutoUpdateSaving] = useState(false);
  const [autoUpdateError, setAutoUpdateError] = useState("");
  const autoUpdateBusy = autoUpdate?.phase === "waiting" || autoUpdate?.phase === "installing" || autoUpdate?.phase === "restarting";
  useEffect(() => {
    let live = true;
    const read = () => void api.serverAutoUpdate().then((next) => { if (live) setAutoUpdate(next); }, () => {});
    read();
    // Follows an update in progress; the server it restarts answers again.
    const timer = autoUpdateBusy ? window.setInterval(read, 15_000) : undefined;
    return () => { live = false; if (timer !== undefined) window.clearInterval(timer); };
  }, [autoUpdateBusy]);
  const changeAutoUpdate = (enabled: boolean) => {
    setAutoUpdateSaving(true);
    setAutoUpdateError("");
    void api.setServerAutoUpdate(enabled).then(setAutoUpdate, (e: unknown) => setAutoUpdateError(e instanceof Error ? e.message : String(e)))
      .finally(() => setAutoUpdateSaving(false));
  };
  const [copyBlocked, setCopyBlocked] = useState(false);
  const copy = (label: string, value: string) => {
    setCopyBlocked(false);
    void navigator.clipboard?.writeText(value).then(
      () => { setCopied(label); window.setTimeout(() => setCopied(""), 1500); },
      () => setCopyBlocked(true),
    );
  };
  const copyButton = (label: string, value: string) => (
    <Button size="sm" onClick={() => copy(label, value)}>
      {copied === label ? tr("settings.pages.copiedShort") : tr("common.copy")}
    </Button>
  );
  if (err) return <><PageHead title={tr("settings.pages.about")} /><EmptyState title={tr("settings.pages.serverUnreachable")} body={err} /></>;
  if (!info) return <><PageHead title={tr("settings.pages.about")} /><EmptyState title={tr("common.loading")} busy /></>;
  return (
    <>
      <PageHead title={tr("settings.pages.about")} blurb={tr("settings.pages.connectionDetailsForThisPolythServer")} />
      <div data-settings-item="about.info">
        <Row
          label={tr("settings.pages.version")}
          hint={release?.update ? tr("settings.pages.updateAvailable", { version: release.update.version }) : undefined}
        ><span className="mono">{info.version}</span></Row>
        {release?.update && (
          <Row label={tr("settings.pages.updateServer")} hint={tr("settings.pages.updateServerHint")}>
            <span className="mono">{release.update.command}</span>
            {copyButton("update", release.update.command)}
          </Row>
        )}
        {autoUpdate?.install && (
          <Row
            label={tr("settings.pages.autoUpdateServer")}
            hint={autoUpdateError || autoUpdateHint(autoUpdate)}
            disabled={!autoUpdate.canChange}
          >
            <Toggle
              on={autoUpdate.enabled}
              onChange={changeAutoUpdate}
              disabled={!autoUpdate.canChange || autoUpdateSaving}
              label={tr("settings.pages.autoUpdateServer")}
            />
          </Row>
        )}
        {release?.release && release.release.downloads.length > 0 && (
          <Row
            label={tr("settings.pages.downloadApp")}
            hint={tr("settings.pages.downloadAppHint", { version: release.release.version })}
            layout="stacked"
          >
            <span className="about-downloads">
              {release.release.downloads.map((download) => (
                <a
                  key={`${download.platform}-${download.arch ?? ""}`}
                  className="tag mono"
                  href={download.url}
                  target="_blank"
                  rel="noreferrer noopener"
                >{download.label}</a>
              ))}
              <a
                className="tag mono"
                href={release.release.releaseUrl}
                target="_blank"
                rel="noreferrer noopener"
              >{tr("settings.pages.allReleases")}</a>
            </span>
          </Row>
        )}
        <Row label={tr("settings.pages.applicationUrl")} hint={tr("settings.pages.theConfiguredLocalAddressNeverDerivedFrom")}>
          <span className="mono">{info.applicationUrl}</span>
          {copyButton("url", info.applicationUrl)}
        </Row>
        <Row label={tr("settings.pages.publicUrl")} hint={tr("settings.pages.publicUrlHint")}>
          {info.tunnelUrl
            ? <><span className="mono">{info.tunnelUrl}</span>{copyButton("public", info.tunnelUrl)}</>
            : <span className="tag">{tr("settings.pages.publicUrlNone")}</span>}
        </Row>
        <Row label={tr("settings.pages.dataDirectory")}><span className="mono">{info.dataDirLabel}</span></Row>
        <Row label={tr("settings.pages.capabilities")} hint={tr("settings.pages.capabilitiesCount", { count: String(info.capabilities.length) })} layout="stacked">
          <span className="about-capabilities">
            {info.capabilities.map((capability) => <span key={capability} className="tag mono">{capability}</span>)}
          </span>
        </Row>
        {copyBlocked && <div className="muted" role="status">{tr("settings.pages.copyBlocked")}</div>}
      </div>
    </>
  );
}
