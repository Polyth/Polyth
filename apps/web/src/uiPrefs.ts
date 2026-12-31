// Local UI settings (Settings overlay pages). UI preferences use a dedicated,
// versioned record; `polyth.settings` is read only as a one-time migration
// source because older builds shared it with product-level settings.
import { useSyncExternalStore } from "react";
import { parseImageUploadPreference, type ImageUploadPreference } from "./imageUploadSize.ts";
import { parseSendHoldMs, SEND_HOLD_DEFAULT_MS } from "./sendHold.ts";
import { getTextZoom, scaledTextSize, subscribeTextZoom } from "./textZoom.ts";
import type { NotificationKind, PromptHistoryScope } from "@polyth/contracts";
import { clampPromptHistoryLimit, parsePromptHistoryScope, PROMPT_HISTORY_DEFAULT_LIMIT } from "@polyth/contracts";
import { parseRowSwipeActions, parseRowSwipeFull, ROW_SWIPE_DEFAULTS, type RowSwipeActionId } from "./components/mobile/sessionRowSwipe.ts";
import {
  ASSISTANT_MESSAGE_ACTIONS_DEFAULT,
  cloneMessageActionLayout,
  migrateLegacyResponseActions,
  parseMessageActionLayout,
  RESPONSE_ACTION_IDS,
  USER_MESSAGE_ACTION_IDS,
  USER_MESSAGE_ACTIONS_DEFAULT,
  type MessageActionLayout,
  type ResponseActionId,
  type UserMessageActionId,
  type WithPackageActions,
} from "./messageActionLayout.ts";

export { RESPONSE_ACTION_IDS, USER_MESSAGE_ACTION_IDS };
export type { ResponseActionId, UserMessageActionId };

type FollowUpBehavior = "steer" | "queue" | "interrupt";
type LargeTextPasteBehavior = "ask" | "attach" | "inline";
type NotificationKindPref = NotificationKind;
type MessageCopyFormat = "markdown" | "json";
type TopRailAlignment = "center" | "left";
export type GlassEffect = "off" | "matte" | "clear";
/** Appearance → Lines between panels: `strong` draws every outline and
 *  separator; `medium` (the default) keeps only the contours that frame a
 *  surface; `faint` keeps those contours too, mixed almost into the surfaces
 *  they edge. */
export type PanelLines = "strong" | "medium" | "faint";
export const PANEL_LINES: readonly PanelLines[] = ["strong", "medium", "faint"];
/** Chat reading measure (`--chat-measure`): `normal` is the 768px default,
 *  `wide` a 1180px column and `ultrawide` fills the workspace between the
 *  gutters. */
type ChatWidth = "normal" | "wide" | "ultrawide";
export const CHAT_WIDTHS: readonly ChatWidth[] = ["normal", "wide", "ultrawide"];
/** How the top rail separates from the workspace below it: `shadow` keeps the
 *  bottom edge, `flat` drops the edge but keeps the bar, `floating` drops the
 *  bar too so its menus and icons read as free-standing. */
export type TopRailSurface = "shadow" | "flat" | "floating";
export const TOP_RAIL_SURFACES: readonly TopRailSurface[] = ["shadow", "flat", "floating"];
/** Whole-shell interface style (`shellLooks.css`). `standard` is the default
 *  glass shell; the others restyle chrome, conversation, cards and overlays
 *  and follow the Wallpaper and Transparency settings. */
export type ShellLook = "standard" | "paper" | "monolith";
export const SHELL_LOOKS: readonly ShellLook[] = ["standard", "paper", "monolith"];
/** Interface styles retired into the nearest theme's (2026-12). A saved
 *  record that still names one reads as that style, so the window draws the
 *  theme Settings already showed for it from the first paint. */
const RETIRED_SHELL_LOOKS: Readonly<Record<string, ShellLook>> = {
  air: "standard",
  obsidian: "standard",
  line: "paper",
  editorial: "paper",
  "monolith-reverse": "monolith",
};

export function parseShellLook(value: unknown): ShellLook {
  if (SHELL_LOOKS.includes(value as ShellLook)) return value as ShellLook;
  return (typeof value === "string" && Object.hasOwn(RETIRED_SHELL_LOOKS, value) && RETIRED_SHELL_LOOKS[value])
    || UI_DEFAULTS.shellLook;
}
/** How a wide window shares its height (shellLayout.ts): `classic` keeps the
 *  full-width top bar above the side columns; `columns` runs the side columns
 *  the full height with the bar between them; `bare` drops the bar and moves
 *  its controls into the columns. Tablet and phone keep their own headers. */
export type ShellLayout = "classic" | "columns" | "bare";
export const SHELL_LAYOUTS: readonly ShellLayout[] = ["classic", "columns", "bare"];
/** The `columns` bar: tools, title and actions spread across the gap, or
 *  gathered into one glass island over the chat. */
export type ShellBarStyle = "spread" | "island";
const SHELL_BAR_STYLES: readonly ShellBarStyle[] = ["spread", "island"];
/** Where a group of former top-bar controls lives in the `bare` layout: the
 *  navigator's column (`start`), the launcher strip (`end`), or nowhere. */
export type ShellDockSide = "start" | "end" | "hidden";
const SHELL_DOCK_SIDES: readonly ShellDockSide[] = ["start", "end", "hidden"];
/** Where the header actions and the account live in the `columns` layout:
 *  the bar between the columns, or the foot of one column. */
export type ShellBarDock = "bar" | "start" | "end";
const SHELL_BAR_DOCKS: readonly ShellBarDock[] = ["bar", "start", "end"];
/** The `bare` layout's chat title: a quiet line over the chat, or none. */
export type ShellTitlePlacement = "chat" | "hidden";
const SHELL_TITLE_PLACEMENTS: readonly ShellTitlePlacement[] = ["chat", "hidden"];
/** When the status bar under the workspace is shown: never, only while a
 *  workflow run is active (progress and approval prompts), or always. */
export type StatusBarMode = "off" | "workflows" | "always";
export const STATUS_BAR_MODES: readonly StatusBarMode[] = ["off", "workflows", "always"];
/** Where a phone swipe may start to open the Navigator or the Workspace, close
 *  them, or go Back from a package window: anywhere on the screen, only from
 *  its edges, or never. */
export type SwipeNavigationMode = "surface" | "edge" | "off";
const SWIPE_NAVIGATION_MODES: readonly SwipeNavigationMode[] = ["surface", "edge", "off"];

/** Rail size is a percentage of the default geometry; 100 keeps today's pixels. */
export const RAIL_SIZE_MIN = 70;
export const RAIL_SIZE_MAX = 130;
export const RAIL_SIZE_STEP = 5;
const RAIL_SIZE_DEFAULT = 100;
/** Space between icons in every rail, in px. Touch
 *  pointers never go below an 8px gap so the pitch stays a full tap target. */
export const RAIL_SPACING_MIN = 0;
export const RAIL_SPACING_MAX = 20;
export const RAIL_SPACING_STEP = 2;
const RAIL_SPACING_DEFAULT = 6;
/** The spacing of records saved before the setting existed. */
const RAIL_SPACING_LEGACY = 4;
// Earlier defaults, read for a saved record that lacks the field.
const LEGACY_ROUNDING = 5;
const LEGACY_HEADER_FONT_SIZE = 24;
const LEGACY_MOBILE_SHORTCUTS = ["files", "git", "terminal", "browser", "notification-centre", "settings"] as const;
/** The window of records saved before the bare, floating-column layout with
 *  the account and actions in the navigator's column became the default. */
const LEGACY_SHELL_LAYOUT: ShellLayout = "classic";
const LEGACY_SHELL_ACTIONS_DOCK: ShellDockSide = "end";
/** A record saved while floating columns were the default did not need to
 *  store them: it keeps the islands it was drawing. */
const LEGACY_FLOATING_COLUMNS = true;
/** Records saved before the title moved off the bare bar keep their line. */
const LEGACY_SHELL_TITLE: ShellTitlePlacement = "chat";
export type ActionGrouping = "grouped" | "ungrouped";
export type ThinkingDisplayMode = "collapsed" | "expanded" | "activity";
type SessionActivityDetailsMode = "tabs" | "all";
/** How agent activity blocks draw in the transcript (docs/dev/ui.md). */
export const ACTIVITY_BLOCK_STYLES = ["thread", "ledger", "chip", "margin"] as const;
export type ActivityBlockStyle = typeof ACTIVITY_BLOCK_STYLES[number];
/** The lines a folded sent prompt may keep. Four is the original fold; past
 *  twenty a fold stops saving room, so the next step is "never fold". */
export const PROMPT_FOLD_LINE_STOPS = [4, 6, 8, 12, 20] as const;
type PromptFoldLines = typeof PROMPT_FOLD_LINE_STOPS[number];
/** A stored line count, snapped to the nearest stop; anything else is the default four. */
export function parsePromptFoldLines(value: unknown): PromptFoldLines {
  if (typeof value !== "number" || !Number.isFinite(value)) return PROMPT_FOLD_LINE_STOPS[0];
  return PROMPT_FOLD_LINE_STOPS.reduce((best, stop) => (Math.abs(stop - value) < Math.abs(best - value) ? stop : best));
}
type MobileSessionTitleMode = "hidden" | "title" | "button";
/** What holding a button of the phone composer does: open the button's menu
 *  (which leads into arranging), start arranging at once, or nothing. */
export const COMPOSER_HOLDS = ["menu", "edit", "off"] as const;
export type ComposerHold = typeof COMPOSER_HOLDS[number];
/** Where the menu of the running Send (Send now, Stop) stands: after the
 *  button, or before it, which leaves the button in Send's own place. */
const SEND_MENU_SIDES = ["end", "start"] as const;
export type SendMenuSide = typeof SEND_MENU_SIDES[number];

export const MOBILE_SHORTCUT_IDS = [
  "session", "files", "browser", "goals", "git", "terminal",
  "notification-centre", "multirun", "workflow", "fusion", "walkthrough",
  "schedule", "usage", "github", "knowledge", "context", "voice",
  "models-agents", "events", "diagnostics", "settings",
] as const;
export type MobileShortcutId = typeof MOBILE_SHORTCUT_IDS[number];

export interface UiSettings {
  density: "comfortable" | "balanced" | "compact";
  /** Retained for compatibility with older UI-preference records. */
  fontSize: "s" | "m" | "l";
  /** Titles: page, section and panel titles, in px at 100% Text size (the
   *  product setting `textScale`, textZoom.ts); may carry two decimals. */
  headerFontSize: number;
  /** Project names: the navigator's project rows and project header, and
   *  widget titles. Same unit as headerFontSize. */
  subheaderFontSize: number;
  /** Terminal output and input. Same unit as headerFontSize. */
  terminalFontSize: number;
  /** Code: the file editor, diffs and code blocks in chat. Same unit. */
  editorFontSize: number;
  /** Corner rounding as drawn, for controls, panels and overlays: 0 is square,
   *  5 the theme's own shape, 10 fully rounded. */
  cornerRounding: number;
  /** The same shape on the scale shells drew before `cornerRounding` (9 was the
   *  theme's own shape, 10 one step past it). Kept in step with it so an older
   *  shell on the same account still draws close to it; nothing draws from
   *  this field. */
  rounding: number;
  /** One material treatment for shell chrome, conversation blocks, and overlays. */
  glassEffect: GlassEffect;
  /** How strongly panels are outlined (see `PanelLines`). */
  panelLines: PanelLines;
  /** `panelLines` as the switch shells drew before it: true unless the lines
   *  are `strong`. Kept in step with it so an older shell on the same account
   *  still draws close to it, and drawn as `body[data-hide-borders]`. */
  hideBorders: boolean;
  /** Whole-shell interface style; `standard` keeps the default shell. */
  shellLook: ShellLook;
  /** Mirror the wide shell: sidebar and project rail on the right, tools on the left. */
  mirrorLayout: boolean;
  /** Chat reading measure: `normal` 768px, `wide` 1180px, `ultrawide` fills
   *  the workspace between the gutters. */
  chatWidth: ChatWidth;
  /** Browser notification when a turn finishes in a hidden tab. */
  notifyOnComplete: boolean;
  /** Short beep when a turn finishes. */
  notifySound: boolean;
  /** Notification kinds routed to the OS/browser layer. */
  notifyKinds: NotificationKindPref[];
  /** Which kinds `notifyKinds` was chosen against. A record from before a
   *  kind existed (older shells drop fields they do not know) gets that kind
   *  switched on once: `mention` (2), `message` (3), `reminder` (4). */
  notifyKindsVersion: number;
  notifyOnlyWhenHidden: boolean;
  /** Notification body template; allowlisted vars {project} {session} {status} {preview}. */
  notifyTemplate: string;
  /** NTF-01: keep read rows visible in the notification centre. Per-browser
   *  display filter only — never disables recording or clears server data. */
  notificationCentreHistory: boolean;
  confirmSessionArchive: boolean;
  autoScroll: boolean;
  /** Send behavior while a turn is active. */
  followUpBehavior: FollowUpBehavior;
  /** Side of the running Send its menu stands on (`SEND_MENU_SIDES`). */
  sendMenuSide: SendMenuSide;
  largeTextPasteBehavior: LargeTextPasteBehavior;
  /** What a composer does with a heavy photo: ask, or always use this size. */
  imageUploadSize: ImageUploadPreference;
  /** Group tool/task actions into activity cards or render each independently. */
  actionGrouping: ActionGrouping;
  /** Keep thinking collapsed, expanded, or inside a grouped activity block. */
  thinkingDisplayMode: ThinkingDisplayMode;
  /** Open agent activity details as tabs or as one vertically scrollable view. */
  sessionActivityDetails: SessionActivityDetailsMode;
  /** Activity block look: thread, ledger, chip or hanging margin icons. */
  activityBlockStyle: ActivityBlockStyle;
  /** Above-composer status and edited files: line, tab or capsule. */
  /** Phone session title: hidden, transparent, or a full glass button. */
  mobileSessionTitle: MobileSessionTitleMode;
  /** Holding a button of the phone composer (MobileComposerRail). */
  composerHold: ComposerHold;
  /** Prompt navigator rail. Settings expose it as on (`auto`) / off;
   * a stored `on` still forces the rail even for short chats. */
  promptNavigator: "auto" | "on" | "off";
  /** Chat edge the desktop prompt rail hugs. */
  promptNavigatorSide: "left" | "right";
  /** Show the quick actions under user messages. */
  showMessageActions: boolean;
  /** Fold a long sent prompt to `collapsePromptLines` lines behind an Expand
   *  control; off shows every prompt in full. */
  collapseLongPrompts: boolean;
  /** How many lines a folded prompt keeps: one of `PROMPT_FOLD_LINE_STOPS`. */
  collapsePromptLines: PromptFoldLines;
  /** Show the conversation prompt history bookmark on phones and windows too
   * narrow for the rail (on by default). The field keeps its original name so
   * existing account settings migrate in place. */
  pinLatestPrompt: boolean;
  /** Show the same bookmark in wide windows, alongside the rail when that is on. */
  promptBookmarkDesktop: boolean;
  /** Which default `promptBookmarkDesktop` was chosen against (see
   * PROMPT_BOOKMARK_DESKTOP_VERSION); written with every record. */
  promptBookmarkDesktopVersion: number;
  /** The legacy bookmark: always on screen and dragged anywhere, its place
   * remembered per device (promptBookmarkPosition.ts). Off, the prompt island
   * follows the prompts (PromptBookmark.tsx). */
  promptBookmarkMovable: boolean;
  /** Payload selected by the single message Copy action. */
  messageCopyFormat: MessageCopyFormat;
  /** Visible session-header metrics, in drag-configured order. */
  /** User-message quick actions: order, bar/menu placement, reveal. Package
   *  buttons are entries too (`pkg:<contribution id>`). */
  userMessageActions: MessageActionLayout<WithPackageActions<UserMessageActionId>>;
  /** Assistant-answer quick actions, in the same shape as user messages. */
  assistantMessageActions: MessageActionLayout<WithPackageActions<ResponseActionId>>;
  /** Show answer quick actions; hidden controls keep their layout space. */
  showAnswerQuickActions: boolean;
  /** Placement of the configured Chat top rail in the application header. */
  topRailAlignment: TopRailAlignment;
  /** Bottom-edge treatment of the top rail against the workspace below. */
  topRailSurface: TopRailSurface;
  /** How the wide window shares its height between the top bar and columns. */
  shellLayout: ShellLayout;
  /** The `columns` bar: spread across the gap or one island over the chat. */
  shellBarStyle: ShellBarStyle;
  /** Full-height columns float inside the window with every corner rounded. */
  floatingColumns: boolean;
  /** `bare` layout: where the top rail's tools go. */
  shellToolsDock: ShellDockSide;
  /** `bare` layout: where the header actions (search, notifications…) go. */
  shellActionsDock: ShellDockSide;
  /** `columns` layout: the header actions and the account in the bar or a
   *  column. */
  shellBarActionsDock: ShellBarDock;
  /** `bare` layout: the chat title over the conversation, or none. */
  shellTitle: ShellTitlePlacement;
  /** Percentage scale of the top rail controls and their icons. */
  topRailSize: number;
  /** Percentage scale of the right launcher strip and its icons. */
  rightRailSize: number;
  /** Percentage scale of the left navigation rail and its icons. */
  leftRailSize: number;
  /** Gap between icons in the left, right and top rails, in px. */
  railSpacing: number;
  /** Ordered shortcuts in the swipeable compact-shell top rail. */
  mobileShortcuts: MobileShortcutId[];
  /** JSON tree viewer defaults. */
  jsonTreeDefault: "tree" | "raw";
  jsonTreeDepth: number;
  /** Revision-guarded editor autosave. */
  editorAutosave: boolean;
  showTechnicalButtons: boolean;
  showDictate: boolean;
  /** Composer shield control visibility; the session policy remains server-owned. */
  showAutoApprove: boolean;
  /** Composer target control visibility. */
  showGoals: boolean;
  showQuickActions: boolean;
  /** Settings pages open with their Advanced part shown. */
  advancedSettings: boolean;
  /** Pressing and holding Send keeps the message as a draft instead of sending
   *  it; off makes Send send at once (docs/dev/ui.md, "Drafts"). */
  sendHoldDraft: boolean;
  /** How long that hold takes, in ms (`sendHold.ts`). Kept while the gesture
   *  is off, so turning it back on restores the person's own length. */
  sendHoldDraftMs: number;
  /** The opt-in status bar under the workspace; off until the user turns it on. */
  statusBar: StatusBarMode;
  /** Phone swipe navigation (Navigator, Workspace, package Back). */
  swipeNavigation: SwipeNavigationMode;
  /** Navigator session-row quick actions: a swipe toward the inline end. The first one runs on a full swipe. */
  rowSwipeLeading: RowSwipeActionId[];
  /** Navigator session-row quick actions: a swipe toward the inline start. */
  rowSwipeTrailing: RowSwipeActionId[];
  /** Whether dragging a row far enough commits its side's first action. */
  rowSwipeFull: boolean;
  /** While a package window is pinned, opening another one keeps the pinned
   *  frame — same mode, width, edge and strip height; only content changes. */
  sharedPinnedWindow: boolean;
  /** Which default `sharedPinnedWindow` was saved against. A record without
   *  the current value was written while the frame was opt-in, so its `false`
   *  is the old default, not a choice: it switches on once. */
  sharedPinnedWindowVersion: number;
  /** MCP server entries (mirrored with the account UI settings; runtime
   * integration pending). */
  mcpServers: Array<{ name: string; url: string }>;
  /** Composer ArrowUp/Down prompt history: this session, or every project in this Space. */
  promptHistoryScope: PromptHistoryScope;
  /** Maximum submitted prompts recalled by history navigation. */
  promptHistoryLimit: number;
}

export const UI_SETTINGS_KEY = "polyth.uiSettings.v1";
const LEGACY_UI_SETTINGS_KEY = "polyth.settings";

/** A fresh install's settings. A saved record that lacks a field keeps that
 *  field's earlier value (see `parseUiSettings`), so changing a default here
 *  never silently restyles an existing profile. */
/** Bumped when a notification kind that should default on is added. */
const NOTIFY_KINDS_VERSION = 4;
/** The wide-window island turned on by default (version 2) when a prompt's
 * bubble began handing over to it as the chat scrolls. A record from before
 * holds the old default `false`, not a choice, so it reads as on. */
const PROMPT_BOOKMARK_DESKTOP_VERSION = 2;
/** Bumped when the kept pinned frame became the default. */
const SHARED_PINNED_WINDOW_VERSION = 2;

export const UI_DEFAULTS: UiSettings = {
  density: "compact",
  fontSize: "m",
  headerFontSize: 22,
  subheaderFontSize: 16,
  terminalFontSize: 14,
  editorFontSize: 14,
  // The middle notch draws a theme's own radii (CORNER_NATIVE_NOTCH);
  // `rounding` is the same shape for an older shell.
  cornerRounding: 5,
  rounding: 9,
  // A fresh install is the Polyth theme (appearanceThemes.ts): flush columns
  // on the scheme's own colour, no glass and no backdrop. A saved record
  // that lacks one of these keeps what it drew (the LEGACY_* values below).
  glassEffect: "off",
  panelLines: "medium",
  hideBorders: true,
  shellLook: "standard",
  mirrorLayout: false,
  chatWidth: "normal",
  notifyOnComplete: false,
  notifySound: false,
  notifyKinds: ["completed", "failed", "question", "permission", "mention", "message", "reminder"],
  notifyKindsVersion: NOTIFY_KINDS_VERSION,
  notifyOnlyWhenHidden: true,
  notifyTemplate: "{session} — {status}",
  notificationCentreHistory: true,
  confirmSessionArchive: false,
  autoScroll: true,
  followUpBehavior: "queue",
  sendMenuSide: "end",
  largeTextPasteBehavior: "ask",
  imageUploadSize: "ask",
  actionGrouping: "grouped",
  thinkingDisplayMode: "collapsed",
  sessionActivityDetails: "all",
  activityBlockStyle: "thread",
  mobileSessionTitle: "hidden",
  composerHold: "menu",
  promptNavigator: "auto",
  promptNavigatorSide: "left",
  showMessageActions: true,
  collapseLongPrompts: true,
  collapsePromptLines: 4,
  pinLatestPrompt: true,
  promptBookmarkDesktop: true,
  promptBookmarkDesktopVersion: PROMPT_BOOKMARK_DESKTOP_VERSION,
  promptBookmarkMovable: false,
  messageCopyFormat: "markdown",
  userMessageActions: USER_MESSAGE_ACTIONS_DEFAULT,
  assistantMessageActions: ASSISTANT_MESSAGE_ACTIONS_DEFAULT,
  showAnswerQuickActions: true,
  topRailAlignment: "center",
  topRailSurface: "flat",
  // A fresh window is the chat between two flush columns and no top bar:
  // the tools go to the launcher strip; search, notifications, Settings and
  // the account close the navigator's column, so it shows one Settings gear.
  shellLayout: "bare",
  shellBarStyle: "spread",
  floatingColumns: false,
  shellToolsDock: "end",
  shellActionsDock: "start",
  shellBarActionsDock: "bar",
  // A fresh window draws no top bar at all: the active chat is named by its
  // navigator row. Settings can put the title back over the chat.
  shellTitle: "hidden",
  topRailSize: RAIL_SIZE_DEFAULT,
  rightRailSize: 90,
  leftRailSize: RAIL_SIZE_DEFAULT,
  railSpacing: RAIL_SPACING_DEFAULT,
  mobileShortcuts: [
    "workflow", "files", "git", "terminal", "browser", "notification-centre", "goals", "settings",
  ],
  jsonTreeDefault: "tree",
  jsonTreeDepth: 2,
  editorAutosave: true,
  showTechnicalButtons: true,
  showDictate: true,
  showAutoApprove: true,
  showGoals: true,
  showQuickActions: true,
  advancedSettings: false,
  sendHoldDraft: true,
  sendHoldDraftMs: SEND_HOLD_DEFAULT_MS,
  statusBar: "off",
  swipeNavigation: "surface",
  rowSwipeLeading: [...ROW_SWIPE_DEFAULTS.leading],
  rowSwipeTrailing: [...ROW_SWIPE_DEFAULTS.trailing],
  rowSwipeFull: ROW_SWIPE_DEFAULTS.fullSwipe,
  sharedPinnedWindow: true,
  sharedPinnedWindowVersion: SHARED_PINNED_WINDOW_VERSION,
  mcpServers: [],
  promptHistoryScope: "session",
  promptHistoryLimit: PROMPT_HISTORY_DEFAULT_LIMIT,
};

const NOTIFY_KINDS: NotificationKindPref[] = ["completed", "failed", "question", "permission", "subagent", "mention", "message", "reminder"];

function orderedIds<T extends string>(value: unknown, allowed: readonly T[]): T[] {
  if (!Array.isArray(value)) return [...allowed];
  const seen = new Set<T>();
  return value.filter((id): id is T => {
    if (typeof id !== "string" || !allowed.includes(id as T) || seen.has(id as T)) return false;
    seen.add(id as T);
    return true;
  });
}

/** The stored lines setting. `hideBorders` is the older shells' switch: when
 *  one of them flipped it, `panelLines` no longer agrees and the switch wins
 *  (on reads as `strong`, off as `medium`). */
export function parsePanelLines(panelLines: unknown, hideBorders: unknown): Pick<UiSettings, "panelLines" | "hideBorders"> {
  const hide = typeof hideBorders === "boolean" ? hideBorders : UI_DEFAULTS.hideBorders;
  const lines = PANEL_LINES.includes(panelLines as PanelLines) ? panelLines as PanelLines : undefined;
  if (lines && (lines !== "strong") === hide) return { panelLines: lines, hideBorders: hide };
  return { panelLines: hide ? "medium" : "strong", hideBorders: hide };
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? value as T : fallback;
}

function parseRounding(value: unknown): number {
  // Keep the three pre-slider values working for existing local preferences.
  if (value === "square") return 0;
  if (value === "compact") return 5;
  if (value === "rounded") return 10;
  const rounded = Math.round(Number(value));
  return Number.isFinite(rounded) && rounded >= 0 && rounded <= 10 ? rounded : LEGACY_ROUNDING;
}

// The earlier scale multiplied a theme's radii by 1.25 per notch around 9, so
// its lower notches sat close together and 10 was only one step past the
// theme's own shape. Each table picks the nearest notch that draws the same.
const CORNER_FROM_LEGACY = [0, 1, 1, 1, 2, 2, 3, 3, 4, 5, 6] as const;
const LEGACY_FROM_CORNER = [0, 2, 5, 7, 8, 9, 10, 10, 10, 10, 10] as const;

function notch(value: number): number {
  return Math.min(10, Math.max(0, Math.round(value)));
}

/** The Corner rounding notch that draws what a value on the earlier scale drew. */
export function cornerRoundingFromLegacy(rounding: number): number {
  return CORNER_FROM_LEGACY[notch(rounding)]!;
}

/** The earlier scale's closest value, for a shell that predates `cornerRounding`. */
export function legacyRounding(cornerRounding: number): number {
  return LEGACY_FROM_CORNER[notch(cornerRounding)]!;
}

/** A saved notch counts only while the earlier-scale value beside it still
 *  says the same shape: an older shell moves that one alone. Such a shell also
 *  re-saves the record without the field, so with the earlier value unchanged
 *  the notch this shell holds stands; otherwise the earlier value decides. */
function resolveCornerRounding(saved: unknown, legacy: number, previous?: number): number {
  const derived = cornerRoundingFromLegacy(legacy);
  const agrees = (value: number) => cornerRoundingFromLegacy(legacyRounding(value)) === derived;
  const parsed = typeof saved === "number" && Number.isFinite(saved) ? notch(saved) : null;
  if (parsed !== null && agrees(parsed)) return parsed;
  if (previous !== undefined && agrees(previous)) return notch(previous);
  return derived;
}

/** Parse one rail scale. Legacy discrete records (sm/md/lg) migrate to the
 *  nearest percentage so an older profile keeps roughly its chosen density. */
function parseRailSize(value: unknown): number {
  if (value === "sm") return 90;
  if (value === "lg") return 110;
  if (value === "md") return RAIL_SIZE_DEFAULT;
  const size = Math.round(Number(value));
  if (!Number.isFinite(size)) return RAIL_SIZE_DEFAULT;
  return Math.min(RAIL_SIZE_MAX, Math.max(RAIL_SIZE_MIN, size));
}

function parseRailSpacing(value: unknown): number {
  const px = Number(value);
  if (value === undefined || value === null || !Number.isFinite(px)) return RAIL_SPACING_LEGACY;
  const stepped = Math.round(px / RAIL_SPACING_STEP) * RAIL_SPACING_STEP;
  return Math.min(RAIL_SPACING_MAX, Math.max(RAIL_SPACING_MIN, stepped));
}

/** A stored text size keeps two decimals: a size set under a Text size
 *  percentage is the drawn size divided by it (textZoom.ts). */
function parseFontSize(value: unknown, fallback: number, min = 10, max = 32): number {
  const px = Number(value);
  return Number.isFinite(px) && px >= min && px <= max ? Math.round(px * 100) / 100 : fallback;
}

function parseThinkingDisplayMode(value: unknown, legacyValue: unknown, actionGrouping: ActionGrouping): ThinkingDisplayMode {
  if (value === "collapsed" || value === "expanded" || (value === "activity" && actionGrouping === "grouped")) return value;
  return legacyValue === false ? "expanded" : "collapsed";
}

function parseNotifyKinds(value: unknown, version: unknown): NotificationKindPref[] {
  if (!Array.isArray(value)) return [...UI_DEFAULTS.notifyKinds];
  const kinds = value.filter((k): k is NotificationKindPref => NOTIFY_KINDS.includes(k as NotificationKindPref));
  // A list chosen before a kind existed gains it once; after that the
  // person's opt-out sticks. Version 2 added `mention`, 3 `message`,
  // 4 `reminder`.
  const chosenAt = typeof version === "number" ? version : 1;
  if (chosenAt < 2 && !kinds.includes("mention")) kinds.push("mention");
  if (chosenAt < 3 && !kinds.includes("message")) kinds.push("message");
  if (chosenAt < 4 && !kinds.includes("reminder")) kinds.push("reminder");
  return kinds;
}

export function parseUiSettings(raw: string | null, previous?: Pick<UiSettings, "cornerRounding">): UiSettings {
  const d: UiSettings = {
    ...UI_DEFAULTS,
    mcpServers: [],
    notifyKinds: [...UI_DEFAULTS.notifyKinds],
    mobileShortcuts: [...UI_DEFAULTS.mobileShortcuts],
    userMessageActions: cloneMessageActionLayout(UI_DEFAULTS.userMessageActions),
    assistantMessageActions: cloneMessageActionLayout(UI_DEFAULTS.assistantMessageActions),
  };
  try {
    const data = JSON.parse(raw ?? "") as Partial<UiSettings>;
    const legacyThinking = (data as { collapsibleThinkingBlocks?: unknown }).collapsibleThinkingBlocks;
    const actionGrouping: ActionGrouping = data.actionGrouping === "ungrouped" ? "ungrouped" : "grouped";
    const editorFontSize = parseFontSize(data.editorFontSize, UI_DEFAULTS.editorFontSize);
    return {
      density: data.density === "compact" || data.density === "balanced" ? data.density : "comfortable",
      fontSize: data.fontSize === "s" || data.fontSize === "l" ? data.fontSize : "m",
      headerFontSize: parseFontSize(data.headerFontSize, LEGACY_HEADER_FONT_SIZE, 14, 48),
      subheaderFontSize: parseFontSize(data.subheaderFontSize, UI_DEFAULTS.subheaderFontSize),
      // Older records used editorFontSize for both terminal and editor text.
      terminalFontSize: parseFontSize(data.terminalFontSize, editorFontSize),
      editorFontSize,
      cornerRounding: resolveCornerRounding(data.cornerRounding, parseRounding(data.rounding), previous?.cornerRounding),
      rounding: parseRounding(data.rounding),
      // A saved record without the field keeps the matte glass it drew; only
      // a fresh install starts from UI_DEFAULTS.
      glassEffect: data.glassEffect === "off" || data.glassEffect === "clear" ? data.glassEffect : "matte",
      ...parsePanelLines(data.panelLines, data.hideBorders),
      shellLook: parseShellLook(data.shellLook),
      mirrorLayout: typeof data.mirrorLayout === "boolean" ? data.mirrorLayout : UI_DEFAULTS.mirrorLayout,
      chatWidth: oneOf(data.chatWidth, CHAT_WIDTHS, UI_DEFAULTS.chatWidth),
      notifyOnComplete: data.notifyOnComplete === true,
      notifySound: data.notifySound === true,
      notifyKinds: parseNotifyKinds(data.notifyKinds, data.notifyKindsVersion),
      notifyKindsVersion: NOTIFY_KINDS_VERSION,
      notifyOnlyWhenHidden: data.notifyOnlyWhenHidden !== false,
      notifyTemplate: typeof data.notifyTemplate === "string" && data.notifyTemplate.trim() !== ""
        ? data.notifyTemplate.slice(0, 200)
        : UI_DEFAULTS.notifyTemplate,
      notificationCentreHistory: data.notificationCentreHistory !== false,
      confirmSessionArchive: data.confirmSessionArchive === true,
      autoScroll: data.autoScroll !== false,
      followUpBehavior: data.followUpBehavior === "steer" || data.followUpBehavior === "interrupt" ? data.followUpBehavior : "queue",
      sendMenuSide: oneOf(data.sendMenuSide, SEND_MENU_SIDES, UI_DEFAULTS.sendMenuSide),
      largeTextPasteBehavior: data.largeTextPasteBehavior === "attach" || data.largeTextPasteBehavior === "inline"
        ? data.largeTextPasteBehavior
        : "ask",
      imageUploadSize: parseImageUploadPreference(data.imageUploadSize),
      actionGrouping,
      thinkingDisplayMode: parseThinkingDisplayMode(data.thinkingDisplayMode, legacyThinking, actionGrouping),
      sessionActivityDetails: data.sessionActivityDetails === "all" ? "all" : "tabs",
      activityBlockStyle: ACTIVITY_BLOCK_STYLES.includes(data.activityBlockStyle as ActivityBlockStyle)
        ? data.activityBlockStyle as ActivityBlockStyle
        : UI_DEFAULTS.activityBlockStyle,
      // The retired `logo` mode falls back to the plain title.
      mobileSessionTitle: data.mobileSessionTitle === "hidden" || data.mobileSessionTitle === "button"
        ? data.mobileSessionTitle : "title",
      composerHold: COMPOSER_HOLDS.includes(data.composerHold as ComposerHold) ? data.composerHold as ComposerHold : UI_DEFAULTS.composerHold,
      promptNavigator: data.promptNavigator === "on" || data.promptNavigator === "off" ? data.promptNavigator : "auto",
      promptNavigatorSide: data.promptNavigatorSide === "left" ? "left" : "right",
      showMessageActions: data.showMessageActions !== false,
      collapseLongPrompts: data.collapseLongPrompts !== false,
      collapsePromptLines: parsePromptFoldLines(data.collapsePromptLines),
      // The narrow bookmark turned on by default when it learned to follow the
      // prompts. A record from before that (no `promptBookmarkMovable`) holds
      // the old default `false`, not a choice, so it reads as on.
      pinLatestPrompt: data.pinLatestPrompt === true || data.promptBookmarkMovable === undefined,
      promptBookmarkDesktop: typeof data.promptBookmarkDesktopVersion === "number" && data.promptBookmarkDesktopVersion >= PROMPT_BOOKMARK_DESKTOP_VERSION
        ? data.promptBookmarkDesktop === true
        : true,
      promptBookmarkDesktopVersion: PROMPT_BOOKMARK_DESKTOP_VERSION,
      promptBookmarkMovable: data.promptBookmarkMovable === true,
      messageCopyFormat: data.messageCopyFormat === "json" ? "json" : "markdown",
      userMessageActions: parseMessageActionLayout(data.userMessageActions, USER_MESSAGE_ACTION_IDS, UI_DEFAULTS.userMessageActions),
      // `responseActions` (an ordered id list) predates the shared layout and
      // is read only as a migration source.
      assistantMessageActions: data.assistantMessageActions !== undefined
        ? parseMessageActionLayout(data.assistantMessageActions, RESPONSE_ACTION_IDS, UI_DEFAULTS.assistantMessageActions)
        : migrateLegacyResponseActions((data as { responseActions?: unknown }).responseActions),
      showAnswerQuickActions: data.showAnswerQuickActions !== false,
      topRailAlignment: data.topRailAlignment === "left" ? "left" : "center",
      // A saved profile without the field keeps the bottom edge it was built
      // with; only a fresh install starts from UI_DEFAULTS.
      topRailSurface: TOP_RAIL_SURFACES.includes(data.topRailSurface as TopRailSurface)
        ? data.topRailSurface as TopRailSurface
        : "shadow",
      // A saved profile without these keeps the window it was built with.
      shellLayout: oneOf(data.shellLayout, SHELL_LAYOUTS, LEGACY_SHELL_LAYOUT),
      shellBarStyle: oneOf(data.shellBarStyle, SHELL_BAR_STYLES, UI_DEFAULTS.shellBarStyle),
      floatingColumns: typeof data.floatingColumns === "boolean" ? data.floatingColumns : LEGACY_FLOATING_COLUMNS,
      shellToolsDock: oneOf(data.shellToolsDock, SHELL_DOCK_SIDES, UI_DEFAULTS.shellToolsDock),
      shellActionsDock: oneOf(data.shellActionsDock, SHELL_DOCK_SIDES, LEGACY_SHELL_ACTIONS_DOCK),
      shellBarActionsDock: oneOf(data.shellBarActionsDock, SHELL_BAR_DOCKS, UI_DEFAULTS.shellBarActionsDock),
      shellTitle: oneOf(data.shellTitle, SHELL_TITLE_PLACEMENTS, LEGACY_SHELL_TITLE),
      // The discrete topRailIconSize/rightRailIconSize records predate the
      // sliders; read them as a migration source only.
      topRailSize: parseRailSize(data.topRailSize ?? (data as { topRailIconSize?: unknown }).topRailIconSize),
      rightRailSize: parseRailSize(data.rightRailSize ?? (data as { rightRailIconSize?: unknown }).rightRailIconSize),
      leftRailSize: parseRailSize(data.leftRailSize),
      railSpacing: parseRailSpacing(data.railSpacing),
      mobileShortcuts: Array.isArray(data.mobileShortcuts)
        ? orderedIds(data.mobileShortcuts, MOBILE_SHORTCUT_IDS)
        : [...LEGACY_MOBILE_SHORTCUTS],
      jsonTreeDefault: data.jsonTreeDefault === "raw" ? "raw" : "tree",
      jsonTreeDepth: Number.isFinite(Number(data.jsonTreeDepth)) && Number(data.jsonTreeDepth) >= 0 ? Math.min(8, Math.round(Number(data.jsonTreeDepth))) : 2,
      editorAutosave: data.editorAutosave !== false,
      showTechnicalButtons: data.showTechnicalButtons !== false,
      showDictate: data.showDictate !== false,
      showAutoApprove: data.showAutoApprove !== false,
      showGoals: data.showGoals !== false,
      showQuickActions: data.showQuickActions !== false,
      advancedSettings: data.advancedSettings === true,
      sendHoldDraft: data.sendHoldDraft !== false,
      sendHoldDraftMs: parseSendHoldMs(data.sendHoldDraftMs),
      statusBar: STATUS_BAR_MODES.includes(data.statusBar as StatusBarMode)
        ? data.statusBar as StatusBarMode
        : UI_DEFAULTS.statusBar,
      swipeNavigation: SWIPE_NAVIGATION_MODES.includes(data.swipeNavigation as SwipeNavigationMode)
        ? data.swipeNavigation as SwipeNavigationMode
        : UI_DEFAULTS.swipeNavigation,
      rowSwipeLeading: parseRowSwipeActions(data.rowSwipeLeading, ROW_SWIPE_DEFAULTS.leading),
      rowSwipeTrailing: parseRowSwipeActions(data.rowSwipeTrailing, ROW_SWIPE_DEFAULTS.trailing),
      rowSwipeFull: parseRowSwipeFull(data.rowSwipeFull),
      sharedPinnedWindow: data.sharedPinnedWindowVersion === SHARED_PINNED_WINDOW_VERSION
        ? data.sharedPinnedWindow !== false
        : true,
      sharedPinnedWindowVersion: SHARED_PINNED_WINDOW_VERSION,
      mcpServers: Array.isArray(data.mcpServers)
        ? data.mcpServers
            .filter((s): s is { name: string; url: string } => !!s && typeof s.name === "string" && typeof s.url === "string")
            .slice(0, 32)
        : [],
      promptHistoryScope: parsePromptHistoryScope(data.promptHistoryScope),
      promptHistoryLimit: clampPromptHistoryLimit(data.promptHistoryLimit),
    };
  } catch {
    return d;
  }
}

const read = (): string | null => {
  try {
    const current = localStorage.getItem(UI_SETTINGS_KEY);
    if (current !== null) return current;
    const legacy = localStorage.getItem(LEGACY_UI_SETTINGS_KEY);
    if (legacy === null) return null;
    const migrated = JSON.stringify(parseUiSettings(legacy));
    localStorage.setItem(UI_SETTINGS_KEY, migrated);
    return migrated;
  } catch {
    return null;
  }
};
const write = (v: string): void => {
  try { localStorage.setItem(UI_SETTINGS_KEY, v); } catch { /* private mode */ }
};

let settings: UiSettings = parseUiSettings(read());
const listeners = new Set<() => void>();

/** Rail geometry derives from one percentage per rail. The top rail keeps the
 *  md glyph; the left project rail and right launcher strip share the rail
 *  glyph so their icons read as a pair. */
function railGeometry(
  scale: number,
  glyphToken: "--icon-md" | "--icon-rail" = "--icon-md",
): { box: string; glyph: string } {
  return {
    box: `calc(var(--control-h-sm) * ${scale})`,
    glyph: `calc(var(${glyphToken}) * ${scale})`,
  };
}

/** A section heading sits one clear step below the page title (0.75×), never
 *  under the 15px label caliber and never above the title itself. */
export function sectionHeadingSize(headerFontSize: number): number {
  return Math.min(headerFontSize, Math.max(15, Math.round(headerFontSize * 0.75)));
}

/** The four UI-settings text sizes as the window draws them: stored size
 *  times the Text size percentage, rounded to a whole pixel. */
function drawnUiTextSizes(s: UiSettings): { header: number; subheader: number; terminal: number; editor: number } {
  const scale = getTextZoom();
  return {
    header: scaledTextSize(s.headerFontSize, scale),
    subheader: scaledTextSize(s.subheaderFontSize, scale),
    terminal: scaledTextSize(s.terminalFontSize, scale),
    editor: scaledTextSize(s.editorFontSize, scale),
  };
}

// A new Text size percentage redraws the sizes this store owns.
subscribeTextZoom(() => applyUiSettings(settings));

/** Reflect visual prefs onto <body> data attributes (CSS reads them). */
export function applyUiSettings(s: UiSettings = settings): void {
  if (typeof document === "undefined") return;
  const b = document.body;
  b.dataset.density = s.density;
  b.dataset.rounding = String(s.cornerRounding);
  b.dataset.glass = s.glassEffect;
  // A caller that set only one of the two fields still draws what it asked.
  const lines = parsePanelLines(s.panelLines, s.hideBorders);
  b.dataset.hideBorders = String(lines.hideBorders);
  b.dataset.panelLines = lines.panelLines;
  b.dataset.shellLook = s.shellLook;
  b.dataset.topRailSurface = s.topRailSurface;
  b.dataset.chatwidth = s.chatWidth;
  b.dataset.mobileSessionTitle = s.mobileSessionTitle;
  b.dataset.activityStyle = s.activityBlockStyle;
  b.dataset.technical = String(s.showTechnicalButtons);
  b.dataset.dictate = String(s.showDictate);
  b.dataset.autoApprove = String(s.showAutoApprove);
  b.dataset.goals = String(s.showGoals);
  b.dataset.quickActions = String(s.showQuickActions);
  // Stored sizes are at 100%; the window draws them times the Text size
  // percentage, whole pixels (textZoom.ts), as settings.ts does for the
  // menu and chat sizes.
  const drawn = drawnUiTextSizes(s);
  b.style?.setProperty("--header-font-size", `${drawn.header}px`);
  b.style?.setProperty("--subheader-font-size", `${drawn.subheader}px`);
  b.style?.setProperty("--terminal-font-size", `${drawn.terminal}px`);
  // Existing role tokens are consumed by package CSS too. Publish their
  // computed values on body so independently bundled styles follow the same
  // setting without importing shell state.
  b.style?.setProperty("--font-title", `${drawn.header}px`);
  b.style?.setProperty("--font-heading", `${sectionHeadingSize(drawn.header)}px`);
  b.style?.setProperty("--editor-font-size", `${drawn.editor}px`);
  // `--font-code` is declared on :root as var(--editor-font-size). A body-only
  // editor size never reaches that alias, so publish the same value on <html>.
  document.documentElement.style?.setProperty("--editor-font-size", `${drawn.editor}px`);
  const topRail = railGeometry(s.topRailSize / 100);
  const rightRail = railGeometry(s.rightRailSize / 100, "--icon-rail");
  const leftRail = railGeometry(s.leftRailSize / 100, "--icon-rail");
  // The left track widths are derived in CSS from this scale; the sidebar's JS
  // geometry reads the same number so its sessions column stays flush. All
  // three scales are published so packages can follow the same preference.
  b.style?.setProperty("--rail-scale-left", String(s.leftRailSize / 100));
  b.style?.setProperty("--rail-scale-right", String(s.rightRailSize / 100));
  b.style?.setProperty("--rail-scale-top", String(s.topRailSize / 100));
  // One spacing preference for every rail; the rails read it as their gap.
  b.style?.setProperty("--rail-gap", `${s.railSpacing}px`);
  b.style?.setProperty("--rail-icon-size-left", leftRail.box);
  b.style?.setProperty("--rail-icon-glyph-left", leftRail.glyph);
  b.style?.setProperty("--rail-icon-size-top", topRail.box);
  b.style?.setProperty("--rail-icon-glyph-top", topRail.glyph);
  b.style?.setProperty("--rail-strip-width-top", "calc(var(--rail-icon-size-top) + var(--space-2))");
  b.style?.setProperty("--rail-icon-size-right", rightRail.box);
  b.style?.setProperty("--rail-icon-glyph-right", rightRail.glyph);
  // Tile + the symmetric gutters (half of --space-3 per side, so the icon
  // sits centred in the rail) + the 1px seam hairline a docked pane adds.
  b.style?.setProperty("--rail-strip-width-right", "calc(var(--rail-icon-size-right) + var(--space-3) + 1px)");
  // Every radius token derives from the one scale in tokens.css. Tokens are
  // declared on :root, so their var(--corner-radius-scale) resolves there too —
  // a scale set on <body> would never reach them. Do not publish a second
  // runtime radius vocabulary here.
  document.documentElement.style?.setProperty("--corner-radius-scale", String(cornerRadiusScale(s.cornerRounding)));
  document.documentElement.style?.setProperty("--corner-full", String(cornerFullness(s.cornerRounding)));
}

/** The notch that draws a style's own radii. Below it corners square off in
 *  even steps; above it they blend toward the fully rounded shape. */
export const CORNER_NATIVE_NOTCH = 5;

/** The multiplier on a style's native radii: 0 is square, the middle notch is
 *  1.8 (every style divides by 1.8, so that is its own shape), and it stays
 *  there for the upper half, where cornerFullness takes over. */
export function cornerRadiusScale(rounding: number): number {
  const r = notch(rounding);
  return Math.round(1.8 * Math.min(1, r / CORNER_NATIVE_NOTCH) * 1000) / 1000;
}

/** How far past its own shape a style has gone toward fully rounded: 0 up to
 *  the middle notch, then even steps to 1 at the last one. */
export function cornerFullness(rounding: number): number {
  const r = notch(rounding);
  return Math.max(0, r - CORNER_NATIVE_NOTCH) / (10 - CORNER_NATIVE_NOTCH);
}

export function getUiSettings(): UiSettings {
  return settings;
}

export function setUiSettings(patch: Partial<UiSettings>): void {
  settings = { ...settings, ...patch };
  // One shape in both fields: a change to either carries the other.
  if (patch.cornerRounding !== undefined && patch.rounding === undefined) settings.rounding = legacyRounding(settings.cornerRounding);
  else if (patch.rounding !== undefined && patch.cornerRounding === undefined) settings.cornerRounding = cornerRoundingFromLegacy(settings.rounding);
  // The same for the lines: the three-way setting and the older switch.
  if (patch.panelLines !== undefined) settings.hideBorders = settings.panelLines !== "strong";
  else if (patch.hideBorders !== undefined) settings.panelLines = settings.hideBorders ? "medium" : "strong";
  if (settings.actionGrouping === "ungrouped" && settings.thinkingDisplayMode === "activity") {
    settings.thinkingDisplayMode = "collapsed";
  }
  write(JSON.stringify(settings));
  applyUiSettings(settings);
  for (const l of [...listeners]) l();
}

export function useUiSettings(): UiSettings {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    getUiSettings,
  );
}

/** Non-React subscription to UI-preference changes (settings server sync). */
export function subscribeUiSettings(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** Preview-capable editor families (mirrors liveFile.previewKindForPath). */
type PreviewableKind = "markdown" | "html" | "json" | "csv" | "svg";
const PREVIEWABLE_KINDS: PreviewableKind[] = ["markdown", "html", "json", "csv", "svg"];

interface EditorPrefs {
  openInPreview: boolean;
  /** The last preview/edit choice per
   *  previewable kind. A kind's entry wins over openInPreview; a missing
   *  entry falls back to it. */
  previewByKind: Partial<Record<PreviewableKind, boolean>>;
}

const EDITOR_PREFS_KEY = "polyth.editorPrefs";
export function parseEditorPrefs(raw: string | null): EditorPrefs {
  try {
    const value = JSON.parse(raw ?? "") as Partial<EditorPrefs>;
    const previewByKind: Partial<Record<PreviewableKind, boolean>> = {};
    if (typeof value.previewByKind === "object" && value.previewByKind !== null) {
      for (const kind of PREVIEWABLE_KINDS) {
        const v = (value.previewByKind as Record<string, unknown>)[kind];
        if (typeof v === "boolean") previewByKind[kind] = v;
      }
    }
    return { openInPreview: value.openInPreview !== false, previewByKind };
  } catch {
    return { openInPreview: true, previewByKind: {} };
  }
}

let editorPrefs = parseEditorPrefs(
  (() => {
    try { return localStorage.getItem(EDITOR_PREFS_KEY); } catch { return null; }
  })(),
);
const editorPrefsListeners = new Set<() => void>();

export function getEditorPrefs(): EditorPrefs {
  return editorPrefs;
}

export function setEditorPrefs(patch: Partial<EditorPrefs>): void {
  editorPrefs = { ...editorPrefs, ...patch };
  try { localStorage.setItem(EDITOR_PREFS_KEY, JSON.stringify(editorPrefs)); } catch { /* best-effort */ }
  for (const listener of [...editorPrefsListeners]) listener();
}

export function subscribeEditorPrefs(listener: () => void): () => void {
  editorPrefsListeners.add(listener);
  return () => { editorPrefsListeners.delete(listener); };
}

/** Persist the user's preview/edit choice for one previewable kind (the
 *  toolbar switch calls this — programmatic mode flips must not). */
export function setEditorPreviewDefault(kind: PreviewableKind, on: boolean): void {
  setEditorPrefs({ previewByKind: { ...editorPrefs.previewByKind, [kind]: on } });
}
