// Settings > Chat. It reads as a summary: a live preview, one Level of detail,
// then one-line rows that show their current value and open in place, one at a
// time. The rarely used settings wait under "More options", and the ones for
// another kind of screen (the other device's send key, the wide-window rail,
// the phone's chat title) in a closed group per device at the end. The level is
// derived from the preferences it writes, so nothing about it is stored
// (chatSettingsModel).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { clampPromptHistoryLimit } from "@polyth/contracts";
import type { SettingsNavigationTarget } from "@polyth/web-sdk";
import { tr, type TranslationKey } from "../../i18n/index.ts";
import { isPromptBookmarkHome, usePromptBookmarkPosition, writePromptBookmarkPosition } from "../../promptBookmarkPosition.ts";
import { updateSettings, useStore } from "../../store.ts";
import { PROMPT_FOLD_LINE_STOPS, setUiSettings, useUiSettings, type ActivityBlockStyle, type SendMenuSide } from "../../uiPrefs.ts";
import { useTouchPointer } from "../MessageActionBar.tsx";
import { Button, CheckIcon, ChevronDownIcon, ChevronUpIcon, Select } from "../ui/index.ts";
import { parseImageUploadPreference } from "../../imageUploadSize.ts";
import { ChatSettingsPreview, type ChatPreviewDevice } from "./ChatSettingsPreview.tsx";
import {
  CHAT_DETAIL_LEVELS,
  CHAT_PREVIEW_ROW,
  chatDetailLevelOf,
  chatDetailPatch,
  chatItemInMore,
  chatPreviewFocus,
  chatRowOfItem,
  type ChatDetailLevel,
  type ChatPreviewPart,
  type ChatRowId,
} from "./chatSettingsModel.ts";
import MessageActionsEditor, { useMessageActionRows } from "./MessageActionsEditor.tsx";
import SendHoldField from "./SendHoldField.tsx";
import SendDiagnosticsButton from "./SendDiagnosticsButton.tsx";
import { blocksOnDevice, onDevice, OtherDevicesSection, useSettingsDevice, type DeviceBlock, type SettingsDevice } from "./OtherDevicesSection.tsx";
import { DisclosureRow, ItemList, NumberField, ResetLink, Row, Section, Seg, SizeStepper, Toggle } from "./parts.tsx";
import "./AppearanceThemePicker.css";
import "./ChatSettingsPage.css";

const LEVEL_COPY: Record<ChatDetailLevel, readonly [TranslationKey, TranslationKey]> = {
  minimal: ["settings.chatPage.levelMinimal", "settings.chatPage.levelMinimalHint"],
  balanced: ["settings.chatPage.levelBalanced", "settings.chatPage.levelBalancedHint"],
  detailed: ["settings.chatPage.levelDetailed", "settings.chatPage.levelDetailedHint"],
};

const LEVEL_SCHEMATICS: Record<ChatDetailLevel, ReactNode> = {
  minimal: (
    <>
      <i className="chat-sch-user" />
      <span className="chat-sch-chip"><b /><i /></span>
      <i style={{ inlineSize: "88%" }} />
      <i style={{ inlineSize: "64%" }} />
    </>
  ),
  balanced: (
    <>
      <i className="chat-sch-user" />
      <span className="chat-sch-thread"><i className="chat-sch-faint" style={{ inlineSize: "50%" }} /><i className="chat-sch-faint" style={{ inlineSize: "38%" }} /></span>
      <i style={{ inlineSize: "86%" }} />
      <i style={{ inlineSize: "58%" }} />
    </>
  ),
  detailed: (
    <>
      <i className="chat-sch-user" />
      <span className="chat-sch-ledger"><i className="chat-sch-faint" style={{ inlineSize: "70%" }} /><i className="chat-sch-faint" style={{ inlineSize: "62%" }} /><i className="chat-sch-faint" style={{ inlineSize: "66%" }} /></span>
      <i style={{ inlineSize: "84%" }} />
    </>
  ),
};

/** Chat settings that work on some kinds of screen only, one entry per
 *  `DeviceBlock` in ChatPage. The send keys split on the phone shell
 *  (Composer.tsx); the rail and the wide bookmark show above 1100px and the
 *  narrow bookmark at or below it (styles.css .prompt-nav / .prompt-bookmark);
 *  the title is the phone header's (MobileSessionHeader, phone shell only). */
const CHAT_DEVICE_SCOPES = {
  desktopSend: { devices: ["desktop", "tablet"], items: ["chat.sendOnEnter"] },
  phoneSend: { devices: ["phone"], items: ["chat.mobileSendShortcut"] },
  rail: { devices: ["desktop"], items: ["chat.promptNavigator", "chat.promptNavigatorSide", "chat.promptBookmarkDesktop"] },
  narrowBookmark: { devices: ["tablet", "phone"], items: ["chat.pinLatestPrompt"] },
  title: { devices: ["phone"], items: ["chat.mobileSessionTitle"] },
  composerHold: { devices: ["phone"], items: ["chat.composerHold"] },
} as const satisfies Record<string, { devices: readonly SettingsDevice[]; items: readonly string[] }>;

/** The row a routed setting opens on this screen: none when the setting waits
 *  in another device's group (that group opens instead). */
function chatRowHere(itemId: string | undefined, screen: SettingsDevice): ChatRowId | null {
  const scope = Object.values(CHAT_DEVICE_SCOPES)
    .find((entry) => (entry.items as readonly string[]).includes(itemId ?? ""));
  if (scope && !(scope.devices as readonly SettingsDevice[]).includes(screen)) return null;
  return chatRowOfItem(itemId);
}

const STEP_STYLES: ReadonlyArray<readonly [ActivityBlockStyle, TranslationKey, ReactNode]> = [
  ["thread", "settings.pages.activityStyleThread", (
    <>
      <span className="chat-sch-head"><b /><i className="chat-sch-faint" style={{ inlineSize: "46%" }} /></span>
      <span className="chat-sch-thread"><i className="chat-sch-faint" style={{ inlineSize: "70%" }} /><i className="chat-sch-faint" style={{ inlineSize: "52%" }} /><i className="chat-sch-faint" style={{ inlineSize: "60%" }} /></span>
    </>
  )],
  ["ledger", "settings.pages.activityStyleLedger", (
    <span className="chat-sch-ledger"><i className="chat-sch-faint" style={{ inlineSize: "80%" }} /><i className="chat-sch-faint" style={{ inlineSize: "72%" }} /><i className="chat-sch-faint" style={{ inlineSize: "76%" }} /></span>
  )],
  ["chip", "settings.pages.activityStyleChip", (
    <>
      <span className="chat-sch-chip"><b /><i /></span>
      <i style={{ inlineSize: "84%" }} />
      <i style={{ inlineSize: "60%" }} />
    </>
  )],
  ["margin", "settings.pages.activityStyleMargin", (
    <span className="chat-sch-margin"><b /><i className="chat-sch-faint" style={{ inlineSize: "70%" }} /><b /><i className="chat-sch-faint" style={{ inlineSize: "54%" }} /><b /><i className="chat-sch-faint" style={{ inlineSize: "62%" }} /></span>
  )],
];

/** The composer's end while the agent works and a message is written. */
const SEND_MENU_ORDERS: ReadonlyArray<readonly [SendMenuSide, TranslationKey, ReactNode]> = [
  ["end", "settings.chatPage.sendMenuEnd", <span className="chat-sch-send"><i /><b /><ChevronDownIcon /></span>],
  ["start", "settings.chatPage.sendMenuStart", <span className="chat-sch-send"><i /><ChevronDownIcon /><b /></span>],
];

/** A choice that is easier seen than described, on the Appearance look tile. */
function VisualOption({ name, hint, selected, onClick, children }: {
  name: string;
  hint?: string;
  selected: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" className="shell-look-option chat-visual-option" aria-pressed={selected} onClick={onClick}>
      {selected && <span className="shell-look-check"><CheckIcon aria-hidden="true" /></span>}
      <span className="chat-sch" aria-hidden="true">{children}</span>
      <span className="shell-look-copy">
        <strong>{name}</strong>
        {hint && <small>{hint}</small>}
      </span>
    </button>
  );
}

/** Keep a row's head where it is on screen while the rows around it change
 *  height: opening one row can close another above it, and on a narrow page the
 *  preview above folds to the part in play. Scrolling by hand ends the hold. */
function holdOnScreen(head: HTMLElement, durationMs: number): () => void {
  const scroller = head.closest<HTMLElement>(".settings-pane-body");
  if (!scroller || typeof requestAnimationFrame !== "function") return () => undefined;
  const top = head.getBoundingClientRect().top;
  const started = performance.now();
  let frame = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    scroller.removeEventListener("wheel", stop);
    scroller.removeEventListener("touchstart", stop);
  };
  const tick = (now: number) => {
    const drift = head.getBoundingClientRect().top - top;
    if (Math.abs(drift) >= 0.5) scroller.scrollTop += drift;
    if (now - started < durationMs) frame = requestAnimationFrame(tick);
    else stop();
  };
  scroller.addEventListener("wheel", stop, { passive: true });
  scroller.addEventListener("touchstart", stop, { passive: true });
  frame = requestAnimationFrame(tick);
  return stop;
}

/** Bring a whole opened row into view without moving it further than needed,
 *  under the preview when the preview is stuck above the page. */
function revealRow(row: HTMLElement, preview: HTMLElement | null): void {
  const scroller = row.closest<HTMLElement>(".settings-pane-body");
  if (!scroller) return;
  const view = scroller.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  const frame = preview?.getBoundingClientRect();
  const stuckAbove = frame && frame.right > box.left && frame.left < box.right && frame.bottom <= box.top + 1 ? frame.height : 0;
  const gap = 8;
  const topEdge = view.top + stuckAbove + gap;
  const bottomEdge = view.bottom - gap;
  const delta = box.top < topEdge
    ? box.top - topEdge
    : box.bottom > bottomEdge
      ? Math.min(box.bottom - bottomEdge, box.top - topEdge)
      : 0;
  if (Math.abs(delta) < 1) return;
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    || document.documentElement.dataset.reduceAnimations === "true";
  scroller.scrollBy({ top: delta, behavior: still ? "auto" : "smooth" });
}

export function ChatPage({ settingsTarget }: { settingsTarget?: SettingsNavigationTarget } = {}) {
  const ui = useUiSettings();
  const settings = useStore((s) => s.settings);
  const touchPointer = useTouchPointer();
  const bookmarkPosition = usePromptBookmarkPosition();
  const target = settingsTarget?.itemId;
  // The screen these settings are read on (the preview's `device` is only
  // what the sample draws). Its own send key, rail and title show in the rows.
  const screen = useSettingsDevice();
  const [openRow, setOpenRow] = useState<ChatRowId | null>(() => chatRowHere(target, screen));
  const [moreOpen, setMoreOpen] = useState(() => chatItemInMore(target));
  // A routed target lands on its setting's final position, so its row opens at
  // once; the routed effect in SettingsView scrolls to it on the next frames.
  const [animateRows, setAnimateRows] = useState(!target);
  const [device, setDevice] = useState<ChatPreviewDevice>(touchPointer ? "phone" : "computer");
  // A preview part whose setting waits in another device's group.
  const [groupPick, setGroupPick] = useState<{ itemId: string; revision: number } | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const stopHold = useRef<() => void>(() => undefined);
  const revealWhenOpen = useRef<ChatRowId | null>(null);

  useEffect(() => {
    if (!target) return;
    // A routed setting outranks an earlier preview pick.
    setGroupPick(null);
    const row = chatRowHere(target, screen);
    if (row) {
      setAnimateRows(false);
      setOpenRow(row);
    }
    if (chatItemInMore(target)) setMoreOpen(true);
    // The screen is read once per target: crossing a breakpoint keeps the row.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  useEffect(() => () => stopHold.current(), []);

  // Point at a setting the preview picked inside another device's group, once
  // the group has opened (its own effect opens it, then it renders).
  useEffect(() => {
    if (!groupPick || typeof requestAnimationFrame !== "function") return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        const item = pageRef.current?.querySelector<HTMLElement>(`[data-settings-item="${groupPick.itemId}"]`);
        if (!item) return;
        item.scrollIntoView({ block: "nearest" });
        item.classList.add("flash");
        window.setTimeout(() => item.classList.remove("flash"), 1600);
      });
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [groupPick]);

  const revealOpenRow = (row: ChatRowId) => {
    // The hold ends here: it would read this scroll as drift and undo it.
    stopHold.current();
    const element = pageRef.current?.querySelector<HTMLElement>(`[data-disclosure-row="${row}"]`);
    if (element) revealRow(element, previewRef.current);
  };

  const showRow = (row: ChatRowId) => {
    // Show the device these settings are about: the title is the phone's, and
    // the row's navigation is this screen's (the rail on a wide window, the
    // bookmark on narrower ones).
    if (row === "header") setDevice("phone");
    if (row === "navigation") setDevice(screen === "desktop" ? "computer" : "phone");
    if (openRow === row) {
      revealOpenRow(row);
      return;
    }
    revealWhenOpen.current = row;
    setAnimateRows(true);
    setOpenRow(row);
  };

  const toggleRow = (row: ChatRowId) => (head: HTMLElement) => {
    stopHold.current();
    if (openRow === row) {
      stopHold.current = holdOnScreen(head, 240);
      revealWhenOpen.current = null;
      setAnimateRows(true);
      setOpenRow(null);
    } else {
      // Until the row has grown and revealed itself; a slow render takes longer.
      stopHold.current = holdOnScreen(head, 1200);
      showRow(row);
    }
  };

  const onRowOpened = (row: ChatRowId) => () => {
    if (revealWhenOpen.current !== row) return;
    revealWhenOpen.current = null;
    revealOpenRow(row);
  };

  const onPreviewPick = (part: ChatPreviewPart) => {
    if (part === "header" && screen !== "phone") {
      // The phone's title has no row here: open the phone's group at it.
      revealWhenOpen.current = null;
      setAnimateRows(true);
      setOpenRow(null);
      setDevice("phone");
      setGroupPick({ itemId: "chat.mobileSessionTitle", revision: (groupPick?.revision ?? 0) + 1 });
      return;
    }
    if (part !== "answer") {
      showRow(CHAT_PREVIEW_ROW[part]);
      return;
    }
    // The answer's one setting sits on the page: point at it.
    revealWhenOpen.current = null;
    setAnimateRows(true);
    setOpenRow(null);
    const width = pageRef.current?.querySelector<HTMLElement>('[data-settings-item="chat.width"]');
    if (!width) return;
    width.scrollIntoView({ block: "nearest" });
    width.classList.add("flash");
    window.setTimeout(() => width.classList.remove("flash"), 1600);
  };

  const rowProps = (row: ChatRowId) => ({
    rowId: row,
    open: openRow === row,
    animate: animateRows,
    onToggle: toggleRow(row),
    onOpened: onRowOpened(row),
  });

  const level = chatDetailLevelOf(ui);
  const applyLevel = (next: ChatDetailLevel) => setUiSettings(chatDetailPatch(next, ui));
  const levelOptions = CHAT_DETAIL_LEVELS.map((id) => [id, tr(LEVEL_COPY[id][0])] as [ChatDetailLevel | "custom", string]);

  const thinkingOptions: Array<[typeof ui.thinkingDisplayMode, string]> = [
    ["collapsed", tr("settings.pages.collapsibleThinking")],
    ["expanded", tr("settings.pages.expandedThinking")],
    ...(ui.actionGrouping === "grouped"
      ? [["activity", tr("settings.pages.hideThinkingInActivity")] as [typeof ui.thinkingDisplayMode, string]]
      : []),
  ];
  const followUpOptions: Array<[typeof ui.followUpBehavior, string]> = [
    ["steer", tr("settings.pages.steer")],
    ["queue", tr("composer.queue")],
    ["interrupt", tr("settings.pages.interrupt")],
  ];
  const pasteOptions: Array<[typeof ui.largeTextPasteBehavior, string]> = [
    ["ask", tr("settings.pages.largePasteAsk")],
    ["attach", tr("composer.largePasteAttach")],
    ["inline", tr("composer.largePasteInline")],
  ];
  const imageSizeOptions: Array<[typeof ui.imageUploadSize, string]> = [
    ["ask", tr("settings.pages.largePasteAsk")],
    ["small", tr("composer.imageSize.small")],
    ["medium", tr("composer.imageSize.medium")],
    ["large", tr("composer.imageSize.large")],
    ["original", tr("composer.imageSize.original")],
  ];
  const mobileTitleOptions: Array<[typeof ui.mobileSessionTitle, string]> = [
    ["hidden", tr("settings.pages.mobileSessionTitleHidden")],
    ["title", tr("settings.pages.mobileSessionTitleOnly")],
    ["button", tr("settings.pages.mobileSessionTitleButton")],
  ];
  const mobileSendOptions: Array<[typeof settings.mobileSendShortcut, string]> = [
    ["none", tr("settings.pages.sendButtonOnly")],
    ["enter", "Enter"],
    ["shift-enter", "Shift+Enter"],
  ];

  const optionLabel = <T,>(options: ReadonlyArray<readonly [T, string]>, value: T) =>
    options.find(([id]) => id === value)?.[1] ?? "";
  const desktopKey = settings.desktopSendShortcut === "enter" ? "Enter" : "Shift+Enter";
  const phoneSend = optionLabel(mobileSendOptions, settings.mobileSendShortcut);
  // The summary is what fits the row's value column on the narrowest pane, so
  // it names this screen's key — the only one the row holds — plus the hold.
  const holdValue = ui.sendHoldDraft
    ? tr("settings.chatPage.sendHoldSummary", { ms: String(ui.sendHoldDraftMs) })
    : tr("settings.chatPage.sendHoldSummaryOff");
  const sendValue = `${screen === "phone"
    ? (settings.mobileSendShortcut === "none" ? tr("settings.chatPage.sendPhoneButton") : phoneSend)
    : desktopKey} · ${holdValue}`;
  const userActions = useMessageActionRows("user");
  const replyActions = useMessageActionRows("assistant");
  const actionsValue = (rows: typeof userActions) => {
    if (!rows.show) return tr("settings.quickActions.placeOff");
    const resolved = rows.resolve(touchPointer);
    const count = resolved.bar.length + resolved.menu.length;
    if (count === 0) return tr("settings.chatPage.noButtons");
    const buttons = count === 1 ? tr("settings.chatPage.oneButton") : tr("settings.chatPage.buttonCount", { count });
    const reveal = resolved.mode === "always"
      ? tr("settings.chatPage.revealAlways")
      : resolved.mode === "hover"
        ? tr("settings.chatPage.revealHover")
        : tr("settings.chatPage.revealMenu");
    return `${buttons} · ${reveal}`;
  };
  const composerValue = [
    ui.showDictate ? tr("settings.chatPage.valueDictation") : "",
    ui.showQuickActions ? tr("settings.pages.composerQuickActions") : "",
  ].filter(Boolean).join(" · ") || tr("common.none");
  // The rail and the wide bookmark need a wide window (styles.css hides both
  // up to 1100px); the narrow bookmark is the tablet's and the phone's.
  const wideScreen = screen === "desktop";
  const bookmarkOn = wideScreen ? ui.promptBookmarkDesktop : ui.pinLatestPrompt;
  const navigationValue = [
    !wideScreen || ui.promptNavigator === "off"
      ? ""
      : ui.promptNavigatorSide === "left" ? tr("settings.chatPage.railLeft") : tr("settings.chatPage.railRight"),
    bookmarkOn ? tr("settings.chatPage.valueBookmark") : "",
  ].filter(Boolean).join(" · ") || tr("settings.quickActions.placeOff");
  const previewNote = openRow === "send"
    ? device === "phone" ? phoneSend : desktopKey
    : openRow === "followUp"
      ? optionLabel(followUpOptions, ui.followUpBehavior)
      : openRow === "paste"
        ? optionLabel(pasteOptions, ui.largeTextPasteBehavior)
        : undefined;

  // Settings of one kind of screen (docs/dev/ui.md "Settings for other
  // devices"); where each works is in CHAT_DEVICE_SCOPES.
  const desktopSendBlock: DeviceBlock = {
    ...CHAT_DEVICE_SCOPES.desktopSend,
    labels: [tr("settings.pages.desktopSendShortcut")],
    render: () => (
      <Row label={tr("settings.pages.desktopSendShortcut")} hint={tr("settings.pages.sendShortcutHint")} itemId="chat.sendOnEnter">
        <Seg
          label={tr("settings.pages.desktopSendShortcut")}
          value={settings.desktopSendShortcut}
          options={[["enter", "Enter"], ["shift-enter", "Shift+Enter"]]}
          onChange={(desktopSendShortcut) => {
            setDevice("computer");
            updateSettings({ desktopSendShortcut, sendOnEnter: desktopSendShortcut === "enter" });
          }}
        />
      </Row>
    ),
  };
  const phoneSendBlock: DeviceBlock = {
    ...CHAT_DEVICE_SCOPES.phoneSend,
    labels: [tr("settings.chatPage.phoneSendShortcut")],
    render: () => (
      <Row label={tr("settings.chatPage.phoneSendShortcut")} hint={tr("settings.pages.mobileSendShortcutHint")} itemId="chat.mobileSendShortcut">
        <Seg
          label={tr("settings.pages.mobileSendShortcut")}
          value={settings.mobileSendShortcut}
          options={mobileSendOptions}
          onChange={(mobileSendShortcut) => {
            setDevice("phone");
            updateSettings({ mobileSendShortcut });
          }}
        />
      </Row>
    ),
  };
  const railBlock: DeviceBlock = {
    ...CHAT_DEVICE_SCOPES.rail,
    labels: [tr("settings.pages.promptRail"), tr("settings.pages.promptBookmarkDesktop")],
    render: () => (
      <>
        <Row label={tr("settings.pages.promptRail")} hint={tr("settings.pages.promptRailHint")} itemId="chat.promptNavigator">
          <Toggle
            on={ui.promptNavigator !== "off"}
            onChange={(on) => {
              setDevice("computer");
              setUiSettings({ promptNavigator: on ? "auto" : "off" });
            }}
            label={tr("settings.pages.promptRail")}
          />
        </Row>
        {ui.promptNavigator !== "off" && (
          <Row label={tr("settings.pages.promptRailSide")} hint={tr("settings.pages.promptRailSideHint")} itemId="chat.promptNavigatorSide">
            <Seg
              label={tr("settings.pages.promptRailSide")}
              value={ui.promptNavigatorSide}
              options={[
                ["left", tr("settings.pages.promptNavigatorSideLeft")],
                ["right", tr("settings.pages.promptNavigatorSideRight")],
              ]}
              onChange={(promptNavigatorSide) => {
                setDevice("computer");
                setUiSettings({ promptNavigatorSide });
              }}
            />
          </Row>
        )}
        <Row label={tr("settings.pages.promptBookmarkDesktop")} hint={tr("settings.pages.promptBookmarkDesktopHint")} itemId="chat.promptBookmarkDesktop">
          <Toggle
            on={ui.promptBookmarkDesktop}
            onChange={(promptBookmarkDesktop) => {
              setDevice("computer");
              setUiSettings({ promptBookmarkDesktop });
            }}
            label={tr("settings.pages.promptBookmarkDesktop")}
          />
        </Row>
      </>
    ),
  };
  const narrowBookmarkBlock: DeviceBlock = {
    ...CHAT_DEVICE_SCOPES.narrowBookmark,
    labels: [tr("settings.pages.promptBookmarkMobile")],
    render: () => (
      <Row label={tr("settings.pages.promptBookmarkMobile")} hint={tr("settings.pages.promptBookmarkMobileHint")} itemId="chat.pinLatestPrompt">
        <Toggle
          on={ui.pinLatestPrompt}
          onChange={(pinLatestPrompt) => {
            setDevice("phone");
            setUiSettings({ pinLatestPrompt });
          }}
          label={tr("settings.pages.promptBookmarkMobile")}
        />
      </Row>
    ),
  };
  const titleSeg = (
    <Seg
      label={tr("settings.pages.mobileSessionTitle")}
      value={ui.mobileSessionTitle}
      options={mobileTitleOptions}
      onChange={(mobileSessionTitle) => setUiSettings({ mobileSessionTitle })}
    />
  );
  // On a phone it is a row of its own (below); elsewhere it waits, labelled.
  const titleBlock: DeviceBlock = {
    ...CHAT_DEVICE_SCOPES.title,
    labels: [tr("settings.chatPage.phoneSessionTitle")],
    render: () => (
      <Row label={tr("settings.chatPage.phoneSessionTitle")} hint={tr("settings.pages.mobileSessionTitleHint")} itemId="chat.mobileSessionTitle">
        {titleSeg}
      </Row>
    ),
  };
  const composerHoldBlock: DeviceBlock = {
    ...CHAT_DEVICE_SCOPES.composerHold,
    labels: [tr("settings.chatPage.composerHold")],
    render: () => (
      <Row label={tr("settings.chatPage.composerHold")} hint={tr("settings.chatPage.composerHoldHint")} itemId="chat.composerHold">
        <Seg
          label={tr("settings.chatPage.composerHold")}
          value={ui.composerHold}
          options={[
            ["menu", tr("settings.chatPage.composerHoldMenu")],
            ["edit", tr("settings.chatPage.composerHoldEdit")],
            ["off", tr("settings.chatPage.composerHoldOff")],
          ]}
          onChange={(composerHold) => {
            setDevice("phone");
            setUiSettings({ composerHold });
          }}
        />
      </Row>
    ),
  };
  const deviceBlocks = [desktopSendBlock, phoneSendBlock, composerHoldBlock, railBlock, narrowBookmarkBlock, titleBlock];

  return (
    <div ref={pageRef} className="chat-settings">
      <div className="chat-settings-layout">
        <aside
          ref={previewRef}
          className="chat-settings-aside"
          aria-label={tr("settings.chatPage.previewLabel")}
          data-focus={openRow ? "true" : undefined}
        >
          <ChatSettingsPreview
            focus={chatPreviewFocus(openRow, ui)}
            device={device}
            onDevice={setDevice}
            note={previewNote}
            running={openRow === "followUp"}
            onPick={onPreviewPick}
          />
        </aside>
        <div className="chat-settings-main">
          <Section
            title={tr("settings.chatPage.level")}
            itemId="chat.detailLevel"
            action={(
              <>
                {level === null && <span className="chat-level-custom ui-meta">{tr("settings.chatPage.levelCustom")}</span>}
                <ResetLink disabled={level === "balanced"} onClick={() => applyLevel("balanced")} />
              </>
            )}
          >
            <div className="shell-look-grid chat-level-tiles" role="group" aria-label={tr("settings.chatPage.level")}>
              {CHAT_DETAIL_LEVELS.map((id) => (
                <VisualOption
                  key={id}
                  name={tr(LEVEL_COPY[id][0])}
                  hint={tr(LEVEL_COPY[id][1])}
                  selected={level === id}
                  onClick={() => applyLevel(id)}
                >
                  {LEVEL_SCHEMATICS[id]}
                </VisualOption>
              ))}
            </div>
            <div className="chat-level-compact">
              <Seg<ChatDetailLevel | "custom">
                label={tr("settings.chatPage.level")}
                value={level ?? "custom"}
                options={levelOptions}
                onChange={(next) => { if (next !== "custom") applyLevel(next); }}
              />
              <p>{level ? tr(LEVEL_COPY[level][1]) : tr("settings.chatPage.levelCustomHint")}</p>
            </div>
          </Section>

          <Section title={tr("settings.chatPage.conversationGroup")}>
            <ItemList>
              <DisclosureRow
                {...rowProps("steps")}
                label={tr("settings.chatPage.agentSteps")}
                value={ui.actionGrouping === "ungrouped"
                  ? tr("settings.chatPage.stepsEach")
                  : tr(STEP_STYLES.find(([id]) => id === ui.activityBlockStyle)?.[1] ?? "settings.pages.activityStyleThread")}
              >
                <Row hint={tr("settings.chatPage.agentStepsHint")} layout="stacked" itemId="chat.activityStyle">
                  {ui.actionGrouping === "grouped" && (
                    <div className="shell-look-grid chat-small-tiles" role="group" aria-label={tr("settings.pages.activityBlockStyle")}>
                      {STEP_STYLES.map(([id, name, schematic]) => (
                        <VisualOption
                          key={id}
                          name={tr(name)}
                          selected={ui.activityBlockStyle === id}
                          onClick={() => setUiSettings({ activityBlockStyle: id })}
                        >
                          {schematic}
                        </VisualOption>
                      ))}
                    </div>
                  )}
                </Row>
                <Row label={tr("settings.chatPage.groupSteps")} itemId="chat.actionBlocks">
                  <Toggle
                    on={ui.actionGrouping === "grouped"}
                    onChange={(on) => setUiSettings({ actionGrouping: on ? "grouped" : "ungrouped" })}
                    label={tr("settings.chatPage.groupSteps")}
                  />
                </Row>
              </DisclosureRow>
              <DisclosureRow
                {...rowProps("thinking")}
                label={tr("settings.chatPage.thinking")}
                value={optionLabel(thinkingOptions, ui.thinkingDisplayMode)}
              >
                <Row hint={tr("settings.pages.thinkingBlocksHint")} layout="stacked" itemId="chat.thinking">
                  <Seg
                    label={tr("settings.chatPage.thinking")}
                    value={ui.thinkingDisplayMode}
                    options={thinkingOptions}
                    onChange={(thinkingDisplayMode) => setUiSettings({ thinkingDisplayMode })}
                  />
                </Row>
              </DisclosureRow>
              <DisclosureRow
                label={tr("settings.chatPage.width")}
                itemId="chat.width"
                control={(
                  <Seg
                    label={tr("settings.chatPage.width")}
                    value={ui.chatWidth}
                    options={[
                      ["normal", tr("settings.pages.normal")],
                      ["wide", tr("settings.pages.wide")],
                      ["ultrawide", tr("settings.pages.ultraWide")],
                    ]}
                    onChange={(chatWidth) => setUiSettings({ chatWidth })}
                  />
                )}
              />
              <DisclosureRow
                label={tr("settings.chatPage.collapseLongPrompts")}
                itemId="chat.collapseLongPrompts"
                control={(
                  <span className="chat-fold-field">
                    {/* One track for both decisions: four to twenty kept lines,
                        then "Full" — never fold. The last stop is the old switch. */}
                    <SizeStepper
                      value={ui.collapseLongPrompts ? PROMPT_FOLD_LINE_STOPS.indexOf(ui.collapsePromptLines) : PROMPT_FOLD_LINE_STOPS.length}
                      min={0}
                      max={PROMPT_FOLD_LINE_STOPS.length}
                      label={tr("settings.chatPage.collapseLongPrompts")}
                      unit=""
                      format={(index) => {
                        const lines = PROMPT_FOLD_LINE_STOPS[index];
                        return lines === undefined
                          ? tr("settings.chatPage.collapsePromptsFull")
                          : tr("settings.chatPage.collapsePromptsLines", { count: lines });
                      }}
                      onChange={(index) => {
                        const lines = PROMPT_FOLD_LINE_STOPS[index];
                        setUiSettings(lines === undefined
                          ? { collapseLongPrompts: false }
                          : { collapseLongPrompts: true, collapsePromptLines: lines });
                      }}
                    />
                  </span>
                )}
              />
            </ItemList>
          </Section>

          <Section title={tr("settings.chatPage.typingGroup")}>
            <ItemList>
              <DisclosureRow {...rowProps("send")} label={tr("settings.chatPage.sendWith")} value={sendValue}>
                {blocksOnDevice([desktopSendBlock, phoneSendBlock], screen)}
                <Row label={tr("settings.chatPage.sendHoldDraft")} hint={tr("settings.chatPage.sendHoldDraftHint")} itemId="chat.sendHoldDraft">
                  <Toggle
                    on={ui.sendHoldDraft}
                    onChange={(sendHoldDraft) => setUiSettings({ sendHoldDraft })}
                    label={tr("settings.chatPage.sendHoldDraft")}
                  />
                </Row>
                {/* The length is only meaningful while the gesture exists, so it
                    follows the switch instead of sitting greyed out beside it. */}
                {ui.sendHoldDraft && (
                  <Row label={tr("settings.chatPage.sendHoldDuration")} hint={tr("settings.chatPage.sendHoldDurationHint")} itemId="chat.sendHoldDuration" layout="stacked">
                    <SendHoldField
                      ms={ui.sendHoldDraftMs}
                      onChange={(sendHoldDraftMs) => setUiSettings({ sendHoldDraftMs })}
                    />
                  </Row>
                )}
                {/* Temporary (2026-11-25), until the phone Send report is
                    closed: remove this row, or move it to a debug menu once
                    the app has one (docs/dev/ui.md, "The Send press"). */}
                <Row label={tr("settings.chatPage.sendDiagnostics")} hint={tr("settings.chatPage.sendDiagnosticsHint")} itemId="chat.sendDiagnostics">
                  <SendDiagnosticsButton />
                </Row>
              </DisclosureRow>
              <DisclosureRow
                {...rowProps("followUp")}
                label={tr("settings.pages.whileTheAgentIsWorking")}
                value={optionLabel(followUpOptions, ui.followUpBehavior)}
              >
                <Row hint={tr("settings.pages.whatEnterDoesDuringAnActiveTurn")} layout="stacked" itemId="chat.followUp">
                  <Seg
                    label={tr("settings.pages.whileTheAgentIsWorking")}
                    value={ui.followUpBehavior}
                    options={followUpOptions}
                    onChange={(followUpBehavior) => setUiSettings({ followUpBehavior })}
                  />
                </Row>
                <Row label={tr("settings.chatPage.sendMenuSide")} hint={tr("settings.chatPage.sendMenuSideHint")} layout="stacked" itemId="chat.sendMenuSide">
                  <div className="shell-look-grid chat-small-tiles chat-send-orders" role="group" aria-label={tr("settings.chatPage.sendMenuSide")}>
                    {SEND_MENU_ORDERS.map(([id, name, schematic]) => (
                      <VisualOption
                        key={id}
                        name={tr(name)}
                        selected={ui.sendMenuSide === id}
                        onClick={() => setUiSettings({ sendMenuSide: id })}
                      >
                        {schematic}
                      </VisualOption>
                    ))}
                  </div>
                </Row>
              </DisclosureRow>
              <DisclosureRow
                {...rowProps("paste")}
                label={tr("settings.chatPage.longPastes")}
                value={optionLabel(pasteOptions, ui.largeTextPasteBehavior)}
              >
                <Row hint={tr("settings.pages.largePasteHint")} layout="stacked" itemId="chat.largePaste">
                  <Seg
                    label={tr("settings.chatPage.longPastes")}
                    value={ui.largeTextPasteBehavior}
                    options={pasteOptions}
                    onChange={(largeTextPasteBehavior) => setUiSettings({ largeTextPasteBehavior })}
                  />
                </Row>
              </DisclosureRow>
              <DisclosureRow
                {...rowProps("imageSize")}
                label={tr("settings.chatPage.imageSize")}
                value={optionLabel(imageSizeOptions, ui.imageUploadSize)}
              >
                <Row hint={tr("settings.chatPage.imageSizeHint")} layout="stacked" itemId="chat.imageSize">
                  <Select
                    label={optionLabel(imageSizeOptions, ui.imageUploadSize)}
                    ariaLabel={tr("settings.chatPage.imageSize")}
                    value={ui.imageUploadSize}
                    options={imageSizeOptions.map(([value, label]) => ({ value, label }))}
                    onChange={(value) => setUiSettings({ imageUploadSize: parseImageUploadPreference(value) })}
                  />
                </Row>
              </DisclosureRow>
            </ItemList>
          </Section>

          <Section title={tr("settings.chatPage.buttonsGroup")}>
            <ItemList>
              {/* Both roles use one editor so their quick actions configure identically. */}
              <DisclosureRow {...rowProps("userActions")} label={tr("settings.chatPage.underYourMessages")} value={actionsValue(userActions)}>
                <MessageActionsEditor role="user" itemId="chat.messageActions" onDevice={setDevice} />
              </DisclosureRow>
              <DisclosureRow {...rowProps("replies")} label={tr("settings.chatPage.underAgentReplies")} value={actionsValue(replyActions)}>
                <MessageActionsEditor role="assistant" itemId="chat.responseActions" onDevice={setDevice} />
              </DisclosureRow>
              <DisclosureRow {...rowProps("composer")} label={tr("settings.pages.composerGroup")} value={composerValue}>
                <Row label={tr("settings.pages.dictationButton")} hint={tr("settings.pages.dictationButtonHint")} itemId="chat.showDictate">
                  <Toggle on={ui.showDictate} onChange={(showDictate) => setUiSettings({ showDictate })} label={tr("settings.pages.dictationButton")} />
                </Row>
                <Row label={tr("settings.pages.composerQuickActions")} hint={tr("settings.pages.composerQuickActionsHint")} itemId="chat.showQuickActions">
                  <Toggle on={ui.showQuickActions} onChange={(showQuickActions) => setUiSettings({ showQuickActions })} label={tr("settings.pages.composerQuickActions")} />
                </Row>
                {blocksOnDevice([composerHoldBlock], screen)}
              </DisclosureRow>
              <DisclosureRow {...rowProps("navigation")} label={tr("settings.pages.promptNavigatorGroup")} value={navigationValue}>
                {blocksOnDevice([railBlock, narrowBookmarkBlock], screen)}
                {bookmarkOn && (
                  <Row label={tr("settings.pages.promptBookmarkMovable")} hint={tr("settings.pages.promptBookmarkMovableHint")} itemId="chat.promptBookmarkMovable">
                    <Toggle
                      on={ui.promptBookmarkMovable}
                      onChange={(promptBookmarkMovable) => setUiSettings({ promptBookmarkMovable })}
                      label={tr("settings.pages.promptBookmarkMovable")}
                    />
                  </Row>
                )}
                {bookmarkOn && ui.promptBookmarkMovable && (
                  <Row label={tr("settings.pages.pinLatestPromptPosition")} hint={tr("settings.pages.bookmarkPositionPlainHint")} itemId="chat.pinLatestPromptPosition">
                    <Button
                      size="sm"
                      disabled={isPromptBookmarkHome(bookmarkPosition)}
                      title={tr("timeline.promptBookmarkMoveHint")}
                      onClick={() => writePromptBookmarkPosition(null)}
                    >{tr("settings.pages.pinLatestPromptPositionReset")}</Button>
                  </Row>
                )}
              </DisclosureRow>
              {onDevice(titleBlock, screen) && (
                <DisclosureRow
                  {...rowProps("header")}
                  label={tr("settings.chatPage.phoneSessionTitle")}
                  value={optionLabel(mobileTitleOptions, ui.mobileSessionTitle)}
                >
                  <Row hint={tr("settings.pages.mobileSessionTitleHint")} layout="stacked" itemId="chat.mobileSessionTitle">
                    {titleSeg}
                  </Row>
                </DisclosureRow>
              )}
            </ItemList>
          </Section>

          <div className="chat-settings-more">
            <Button
              variant="ghost"
              size="sm"
              className="settings-disclosure-toggle"
              iconEnd={moreOpen ? ChevronUpIcon : ChevronDownIcon}
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen(!moreOpen)}
            >
              {tr("settings.chatPage.moreOptions")}
            </Button>
            {!moreOpen && (
              <small>
                {[tr("settings.pages.copyFormat"), tr("settings.pages.promptHistory"), tr("settings.pages.sessionActivityDetails")].join(" · ")}
              </small>
            )}
          </div>
          {moreOpen && (
            <div className="chat-settings-more-body">
              <Row label={tr("settings.pages.copyFormat")} hint={tr("settings.pages.chooseThePayloadUsedByTheSingle")} itemId="chat.copyFormat">
                <Seg
                  value={ui.messageCopyFormat}
                  options={[["markdown", tr("common.markdown")], ["json", tr("common.json")]]}
                  onChange={(messageCopyFormat) => setUiSettings({ messageCopyFormat })}
                />
              </Row>
              <Row label={tr("settings.pages.promptHistory")} hint={tr("settings.pages.promptHistoryHint")} itemId="chat.promptHistory">
                <Seg
                  value={ui.promptHistoryScope}
                  options={[
                    ["session", tr("settings.pages.promptHistoryScopeSession")],
                    ["space", tr("settings.pages.promptHistoryScopeSpace")],
                  ]}
                  onChange={(promptHistoryScope) => setUiSettings({ promptHistoryScope })}
                />
              </Row>
              <Row label={tr("settings.pages.promptHistoryLimit")} hint={tr("settings.pages.promptHistoryLimitHint")} itemId="chat.promptHistoryLimit">
                <NumberField
                  value={ui.promptHistoryLimit}
                  min={1}
                  max={200}
                  label={tr("settings.pages.promptHistoryLimit")}
                  onCommit={(next) => setUiSettings({ promptHistoryLimit: clampPromptHistoryLimit(next, ui.promptHistoryLimit) })}
                />
              </Row>
              <Row label={tr("settings.pages.sessionActivityDetails")} hint={tr("settings.pages.sessionActivityDetailsHint")} itemId="chat.activityDetails">
                <Seg
                  value={ui.sessionActivityDetails}
                  options={[
                    ["tabs", tr("settings.pages.sessionActivityTabs")],
                    ["all", tr("settings.pages.sessionActivityAll")],
                  ]}
                  onChange={(sessionActivityDetails) => setUiSettings({ sessionActivityDetails })}
                />
              </Row>
            </div>
          )}
          <OtherDevicesSection
            device={screen}
            blocks={deviceBlocks}
            target={groupPick?.itemId ?? target}
            revision={groupPick?.revision ?? 0}
          />
        </div>
      </div>
    </div>
  );
}
