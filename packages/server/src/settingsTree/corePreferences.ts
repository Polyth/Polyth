// The pages of a person's own preferences. Their clients own this record
// (`/api/settings/client`): names, bounds and defaults follow
// apps/web/src/settings.ts and uiPrefs.ts, and settingsTreeClient.test.ts
// holds them to those parsers.
import type { JsonValue } from "@polyth/contracts";
import { accountSettings, type SettingsArea, type SettingsField } from "@polyth/plugins";

const toggle = (title: string, at: string, usual: boolean, more: Partial<SettingsField> = {}): SettingsField =>
  ({ type: "switch", title, at, default: usual, ...more });
const size = (title: string, at: string, usual: number, more: Partial<SettingsField> = {}): SettingsField =>
  ({ type: "number", title, at, default: usual, min: 10, max: 32, unit: "px", ...more });
const pick = (title: string, at: string, usual: string | number, options: SettingsField["options"] & object, more: Partial<SettingsField> = {}): SettingsField =>
  ({ type: "choice", title, at, default: usual, options, ...more });

/** All that one of the window's themes stands for (apps/web/src/appearanceThemes.ts). */
const theme = (look: string, style: string, glass: string, top: string, background: string): Record<string, JsonValue> => ({
  "ui/shellLook": look, "product/themeStyle": style, "ui/glassEffect": glass, "ui/topRailSurface": top, "preferences/core.background/id": background,
  "ui/floatingColumns": glass !== "off", "ui/panelLines": "medium", "ui/hideBorders": true,
});
const density = (value: string): Record<string, JsonValue> => ({ "product/density": value, "ui/density": value });
const lines = (value: string): Record<string, JsonValue> => ({ "ui/panelLines": value, "ui/hideBorders": value !== "strong" });
const corners = (value: number, older: number): Record<string, JsonValue> => ({ "ui/cornerRounding": value, "ui/rounding": older });

const schemes = {
  fluent: "Polyth", "liquid-glass": "macOS 27", graphite: "Graphite", nord: "Nord", garnet: "Garnet", reef: "Reef", linen: "Linen", mint: "Mint",
  dark: "Ember", midnight: "Midnight", forest: "Forest", light: "Parchment", mist: "Mist", solar: "Solar", ocean: "Deep Ocean", violet: "Velvet Violet",
  "contrast-dark": "High Contrast Ember", oled: "OLED", "rose-night": "Rose", copper: "Copper Forge", aurora: "Aurora", obsidian: "Obsidian Gold",
  blackberry: "Blackberry", tokyo: "Tokyo", plum: "Electric Plum", cloud: "Cloud", sage: "Soft Sage", lavender: "Lavender", sand: "Warm Sand",
  "contrast-light": "High Contrast Paper", rosewater: "Rosewater", glacier: "Glacier", citrus: "Citrus Grove", terracotta: "Terracotta",
  "lilac-haze": "Lilac Haze", paper: "Clean Paper", peach: "Soft Peach", "big-sur": "Big Sur",
};
const columns = { start: "Left column", end: "Right column", hidden: "Hide" };
/** How much of an agent's work a chat shows (apps/web/src/components/settings/chatSettingsModel.ts). */
const detail = (steps: string, style: string, thinking: string, rail: string, reveal: string, touch: string, replyTouch = touch): Record<string, JsonValue> => ({
  "ui/actionGrouping": steps, "ui/activityBlockStyle": style, "ui/thinkingDisplayMode": thinking, "ui/promptNavigator": rail,
  "ui/userMessageActions/reveal": reveal, "ui/userMessageActions/touch": touch, "ui/assistantMessageActions/reveal": reveal, "ui/assistantMessageActions/touch": replyTouch,
});
const buttons = (title: string, at: string, ids: string): SettingsField => ({
  type: "list", title, at, example: { id: "copy", placement: "bar" }, words: "message actions icons",
  about: `In order; one left out stays where it usually is. Placement is bar, menu or off. Ids: ${ids}`,
});

export const appearance: SettingsArea = {
  title: "Appearance",
  about: "Light or dark, theme, colours, fonts, text sizes, panels, bars.",
  words: "look style design dark night interface",
  documents: [accountSettings({
    mode: pick("Color mode", "product/appearanceMode", "system", { system: "System", light: "Light", dark: "Dark" }, { about: "System follows the device" }),
    theme: {
      type: "choice", title: "Theme", about: "The whole window at once: panels, controls, background",
      sets: {
        polyth: theme("standard", "fluent", "off", "flat", "none"),
        glass: theme("standard", "liquid-glass", "matte", "floating", "signal-bloom"),
        paper: theme("paper", "classic", "off", "flat", "none"),
        monolith: theme("monolith", "classic", "off", "flat", "none"),
      },
    },
    scheme: pick("Color scheme", "product/theme", "fluent", schemes, { words: "palette" }),
    accentColor: {
      type: "text", title: "Accent color", at: "product/accentColor", default: "",
      pattern: /^(?:#[0-9a-f]{6})?$/, example: "#3b82f6", words: "highlight tint", about: "Empty keeps the scheme's own",
    },
    background: pick("Workspace background", "preferences/core.background/id", "none", {
      none: "None", "signal-bloom": "Signal Bloom", "blue-hour": "Blue Hour", "ember-veil": "Ember Veil", "moss-circuit": "Moss Circuit",
      "paper-prism": "Paper Prism", "linen-dawn": "Linen Dawn", "drafting-grid": "Drafting Grid", "cloud-drift": "Cloud Drift", basalt: "Basalt",
      aurora: "Aurora", "dusk-ridge": "Dusk Ridge",
    }, { words: "wallpaper picture" }),
    density: {
      type: "choice", title: "Density", words: "spacing compact",
      sets: { comfortable: density("comfortable"), balanced: density("balanced"), compact: density("compact") },
    },
    font: pick("Interface font", "product/fontFamily", "theme", {
      theme: "Theme font", inter: "Inter", opensans: "Open Sans", "golos-text": "Golos Text", montserrat: "Montserrat", roboto: "Roboto",
      "noto-sans": "Noto Sans", geist: "Geist", outfit: "Outfit", "dm-sans": "DM Sans", manrope: "Manrope", atkinson: "Atkinson Hyperlegible",
      system: "System UI", serif: "Source Serif 4", "jetbrains-mono": "JetBrains Mono", "fira-code": "Fira Code", "geist-mono": "Geist Mono",
      "cascadia-mono": "Cascadia Code", mono: "System Monospace",
    }, { words: "typeface" }),
    textSize: size("Text size", "product/textScale", 100, { min: 75, max: 200, unit: "percent", words: "bigger smaller font zoom", about: "Everything at once" }),
    messageSize: size("Text size: Messages", "product/chatFontSize", 15, { words: "chat text font size" }),
    menuSize: size("Text size: Chats and menus", "product/fontSize", 14, { words: "text font size sidebar" }),
    titleSize: size("Text size: Titles", "ui/headerFontSize", 22, { min: 14, max: 48, words: "heading text font size" }),
    projectNameSize: size("Text size: Project names", "ui/subheaderFontSize", 16, { words: "subheading text font size" }),
    terminalSize: size("Text size: Terminal", "ui/terminalFontSize", 14, { words: "text font size" }),
    codeSize: size("Text size: Code", "ui/editorFontSize", 14, { words: "editor text font size" }),
    corners: {
      type: "choice", title: "Corner rounding", words: "round square radius", about: "0 is square, 5 the theme's own",
      sets: Object.fromEntries([0, 2, 5, 7, 8, 9, 10, 10, 10, 10, 10].map((older, value) => [value, corners(value, older)])),
    },
    transparency: pick("Panel transparency", "ui/glassEffect", "off", ["off", "matte", "clear"], { words: "glass blur" }),
    panelLines: {
      type: "choice", title: "Lines between panels", words: "borders dividers",
      sets: { strong: lines("strong"), medium: lines("medium"), faint: lines("faint") },
    },
    floatingColumns: toggle("Columns: Floating islands", "ui/floatingColumns", false),
    topBar: pick("Top bar", "ui/shellLayout", "bare", { bare: "None", classic: "Across the window", columns: "Between the columns" }, { words: "header window layout", about: "None moves its buttons into the columns" }),
    topBarShape: pick("Bar shape", "ui/shellBarStyle", "spread", { spread: "Spread", island: "Island" }, { about: "With topBar=columns" }),
    barButtons: pick("Search and notifications", "ui/shellBarActionsDock", "bar", { bar: "In the bar", start: "Left column", end: "Right column" }, { about: "With topBar=columns" }),
    searchButtons: pick("Search and notifications", "ui/shellActionsDock", "start", columns, { about: "With topBar=bare" }),
    toolButtons: pick("Tools", "ui/shellToolsDock", "end", columns, { about: "Files, browser and terminal, with topBar=bare" }),
    chatTitle: pick("Chat title", "ui/shellTitle", "hidden", { hidden: "Hide", chat: "Over the chat" }, { about: "With topBar=bare" }),
    statusBar: pick("Status bar", "ui/statusBar", "off", { off: "Off", workflows: "Workflows", always: "Always" }, { words: "bottom footer", about: "Workflows shows only while a workflow runs" }),
    mirrorLayout: toggle("Mirror layout", "ui/mirrorLayout", false, { about: "Chats on the right, tools on the left" }),
    topRailSize: size("Rail size and spacing: Top rail", "ui/topRailSize", 100, { min: 70, max: 130, unit: "percent" }),
    rightRailSize: size("Rail size and spacing: Right rail", "ui/rightRailSize", 90, { min: 70, max: 130, unit: "percent" }),
    leftRailSize: size("Rail size and spacing: Left rail", "ui/leftRailSize", 100, { min: 70, max: 130, unit: "percent" }),
    iconSpacing: size("Icon spacing", "ui/railSpacing", 6, { min: 0, max: 20, about: "Even numbers" }),
    tabletToolbar: {
      type: "list", title: "Tablet toolbar", at: "ui/mobileShortcuts",
      options: {
        session: "Chat", files: "Project files", browser: "Browser", goals: "Goals & progress", git: "Source control", terminal: "Terminal",
        "notification-centre": "Notifications", multirun: "Compare responses", workflow: "Workflows", fusion: "Combine drafts",
        walkthrough: "Guided walkthrough", schedule: "Agents", usage: "Usage & cost", github: "GitHub", knowledge: "Knowledge", context: "Context",
        voice: "Voice input", "models-agents": "Models & providers", events: "Event log", diagnostics: "Extension diagnostics", settings: "Settings",
      },
    },
    ownSchemes: {
      type: "list", title: "Your own scheme", at: "preferences/core.custom-themes", default: [], words: "custom palette create colours",
      about: "To use one, set scheme to its id. All 20 tokens are needed, in hex. A counterpart with its own tokens serves the other color mode",
      example: {
        id: "deep-sea", name: "Deep sea", appearance: "dark",
        tokens: {
          bg: "#0b1220", panel: "#0f1829", elevated: "#152034", raised: "#1c2a42", sunken: "#080e19", inputBg: "#0b1423", border: "#2a3a55", borderSoft: "#1e2b42",
          text: "#e6edf7", textDim: "#b4c0d4", muted: "#8b99b0", faint: "#7b89a0", accent: "#4cc2ff", accentInk: "#04121c", accentHi: "#8bd8ff",
          green: "#5bd69a", amber: "#f0b95a", red: "#f27a7a", blue: "#6aa8ff", purple: "#b493ff",
        },
      },
    },
  })],
};

export const chat: SettingsArea = {
  title: "Chat",
  about: "How a chat is written and shown: sending, agent steps, thinking, buttons.",
  words: "conversation composer message",
  documents: [accountSettings({
    detailLevel: {
      type: "choice", title: "Level of detail", words: "simple minimal clean",
      sets: {
        minimal: detail("grouped", "chip", "activity", "off", "hover", "menu"),
        balanced: detail("grouped", "thread", "collapsed", "auto", "hover", "always", "menu"),
        detailed: detail("ungrouped", "thread", "expanded", "auto", "always", "always"),
      },
    },
    width: pick("Width", "ui/chatWidth", "normal", { normal: "Normal", wide: "Wide", ultrawide: "Ultra wide" }),
    sendShortcut: pick("Keyboard send shortcut", "product/desktopSendShortcut", "enter", { enter: "Enter", "shift-enter": "Shift+Enter" }),
    phoneSendShortcut: pick("Mobile send shortcut", "product/mobileSendShortcut", "none", { none: "Send button only", enter: "Enter", "shift-enter": "Shift+Enter" }),
    whileWorking: pick("While the agent is working", "ui/followUpBehavior", "queue", ["queue", "steer", "interrupt"], { words: "follow-up delivery", about: "A new message waits its turn, joins the running turn or stops it" }),
    thinking: pick("Thinking", "ui/thinkingDisplayMode", "collapsed", { collapsed: "Collapsed", expanded: "Expanded", activity: "Hide in activity" }, { words: "reasoning" }),
    groupSteps: {
      type: "choice", title: "Group steps into one block", words: "tools actions",
      sets: { on: { "ui/actionGrouping": "grouped" }, off: { "ui/actionGrouping": "ungrouped" } },
    },
    stepStyle: pick("Agent steps", "ui/activityBlockStyle", "thread", ["thread", "ledger", "chip", "margin"], { words: "activity block" }),
    sessionDetails: pick("Session activity details", "ui/sessionActivityDetails", "all", { all: "All on one screen", tabs: "Tabs" }),
    collapseLongMessages: toggle("Collapse long messages", "ui/collapseLongPrompts", true),
    collapsedLines: pick("Collapse long messages", "ui/collapsePromptLines", 4, [4, 6, 8, 12, 20], { about: "Lines left of one" }),
    longPastes: pick("Long pastes", "ui/largeTextPasteBehavior", "ask", { ask: "Ask", attach: "Attach", inline: "Paste inline" }),
    photoSize: pick("Photo size", "ui/imageUploadSize", "ask", ["ask", "small", "medium", "large", "original"], { words: "image upload compress" }),
    sendMenuSide: pick("Send button and its menu", "ui/sendMenuSide", "end", { end: "Menu after the button", start: "Menu before the button" }),
    holdSend: toggle("Hold Send to save a draft", "ui/sendHoldDraft", true),
    holdSendTime: size("Hold length", "ui/sendHoldDraftMs", 500, { min: 250, max: 2000, unit: "ms", about: "In steps of 50" }),
    holdButton: pick("Hold a composer button", "ui/composerHold", "menu", { menu: "Menu", edit: "Edit", off: "Nothing" }),
    dictationButton: toggle("Dictation button", "ui/showDictate", true, { words: "microphone voice" }),
    quickActions: toggle("Quick actions", "ui/showQuickActions", true),
    messageActions: toggle("Under your messages", "ui/showMessageActions", true, { about: "Whether there are buttons" }),
    messageButtons: buttons("Under your messages", "ui/userMessageActions/items", "copy, revert, fork, session, pin"),
    replyActions: toggle("Under agent replies", "ui/showAnswerQuickActions", true, { about: "Whether there are buttons" }),
    replyButtons: buttons("Under agent replies", "ui/assistantMessageActions/items", "info, copy, pin, session, regenerate, image"),
    copyFormat: pick("Copy format", "ui/messageCopyFormat", "markdown", { markdown: "Markdown", json: "JSON" }),
    promptRail: pick("Prompt rail", "ui/promptNavigator", "auto", ["auto", "on", "off"], { about: "Ticks along the edge to jump between prompts" }),
    promptRailSide: pick("Prompt rail side", "ui/promptNavigatorSide", "left", ["left", "right"]),
    bookmark: toggle("Bookmark on desktop", "ui/promptBookmarkDesktop", true, { about: "Keeps the prompt being read in sight" }),
    phoneBookmark: toggle("Bookmark on narrow screens", "ui/pinLatestPrompt", true),
    movableBookmark: toggle("Movable bookmark (legacy)", "ui/promptBookmarkMovable", false),
    phoneTitle: pick("Mobile session title", "ui/mobileSessionTitle", "hidden", { hidden: "Hidden", title: "Title", button: "Glass button" }),
    promptHistory: pick("Prompt history", "ui/promptHistoryScope", "session", { session: "Current session", space: "All projects" }, { words: "arrow recall" }),
    promptHistoryLimit: size("Recall limit", "ui/promptHistoryLimit", 40, { min: 1, max: 200, unit: "prompts" }),
  })],
};

export const general: SettingsArea = {
  title: "General",
  about: "Name of this Polyth, times, swipes on a phone, JSON. The language is set on each device.",
  words: "language gesture advanced",
  documents: [accountSettings({
    name: { type: "text", title: "Product name", at: "product/productName", default: "Polyth", min: 1, max: 60, example: "Polyth" },
    relativeTime: toggle("Relative timestamps", "product/relativeTime", true, { about: "\"2m ago\" rather than the hour" }),
    swipeNavigation: pick("Swipe navigation", "ui/swipeNavigation", "surface", { surface: "Anywhere", edge: "From edges", off: "Off" }, { words: "gesture phone" }),
    swipeRight: { type: "list", title: "Chat row: swipe right", at: "ui/rowSwipeLeading", default: ["pin", "archive"], max: 3, options: { pin: "Pin to top", archive: "Archive", mute: "Mute conversation", delete: "Delete" } },
    swipeLeft: { type: "list", title: "Chat row: swipe left", at: "ui/rowSwipeTrailing", default: [], max: 3, options: { pin: "Pin to top", archive: "Archive", mute: "Mute conversation", delete: "Delete" } },
    fullSwipe: toggle("Full swipe runs the first action", "ui/rowSwipeFull", true),
    jsonView: { type: "choice", title: "JSON tree", at: "ui/jsonTreeDefault", default: "tree", options: ["tree", "raw"], about: "In chats and files" },
    jsonDepth: { type: "number", title: "JSON tree", at: "ui/jsonTreeDepth", default: 2, min: 0, max: 8, unit: "levels", about: "Open at first" },
    advancedSettings: toggle("Show advanced", "ui/advancedSettings", false),
  })],
};

export const notifications: SettingsArea = {
  title: "Notifications",
  about: "What Polyth tells the person about, and how.",
  words: "alert push sound bell",
  documents: [accountSettings({
    desktop: toggle("Desktop notification", "ui/notifyOnComplete", false),
    sound: toggle("Completion sound", "ui/notifySound", false),
    about: {
      type: "list", title: "Notify about", at: "ui/notifyKinds", default: ["completed", "failed", "question", "permission", "mention", "message", "reminder"],
      options: {
        completed: "Turn completed", failed: "Turn failed", question: "Agent question", permission: "Permission request",
        subagent: "Delegated agent finished", mention: "Someone mentions you", message: "New message in a conversation", reminder: "Voice reminders",
      },
    },
    onlyWhenAway: toggle("Only when Polyth is in the background", "ui/notifyOnlyWhenHidden", true),
    template: { type: "text", title: "Message format", at: "ui/notifyTemplate", default: "{session} — {status}", min: 1, max: 200, example: "{session} — {status}" },
    history: toggle("Centre history", "ui/notificationCentreHistory", true, { about: "Read ones stay in the notification centre" }),
  })],
};
