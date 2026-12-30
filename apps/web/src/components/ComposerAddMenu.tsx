// The persistent `Add` trigger and its discovery surface.
// The compact composer stays writing-first; this menu owns attachments,
// what the agent may use, context and compose utilities. Attach sources
// (camera, photos, files) are tiles; everything else is one short labelled
// row. A contributed row may open its package's submenu in place of the
// first page; the host draws that page's frame. No outcome appears twice.
// A composer that keeps another thread's words (ThreadComposer) opens the same
// menu with its files and that thread's own rows: the rest is the active chat's.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, MouseEvent } from "react";
import {
  addMenuRows,
  attachMenuRows,
  type AddMenuAction,
  type AddMenuContributionRow,
  type AddMenuRow,
  type CatalogState,
  type ComposerCommand,
} from "../composer/discovery.ts";
import type { ComposerAddMenuItem, ComposerContributionContext } from "@polyth/web-sdk";
import type { SnippetDef } from "@polyth/session/web-api";
import { useStore } from "../store.ts";
import { listSlots, slotVersion, subscribeSlots } from "../slots.ts";
import { tr } from "../i18n/index.ts";
import { useShellMode } from "../responsiveShell.ts";
import { dismissKeyboard, focusUnlessKeyboardHeld } from "../mobileViewport.ts";
import { useEscape } from "../useEscape.ts";
import { useDismissibleMenu } from "./a11y/Menu.ts";
import Popover from "./ui/Popover.tsx";
import SlotHost from "./slots/SlotHost.ts";
import ResponsiveOverlay from "./ui/ResponsiveOverlay.tsx";
import {
  CameraIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CodeIcon,
  CommandIcon,
  HistoryIcon,
  ImageIcon,
  MentionIcon,
  PlusIcon,
  Spinner,
  TerminalIcon,
  UploadIcon,
  ViewOptionsIcon,
  type LucideIcon,
  type MenuAction,
} from "./ui/index.ts";
import TapHaptic from "./ui/TapHaptic.tsx";

interface AddMenuBaseProps {
  /** Menu opens upward from the docked composer, downward from the hero. */
  direction: "up" | "down";
  onUpload: () => void;
  /** Opens the camera; offered on touch devices only. */
  onTakePhoto: () => void;
  onChoosePhotos: () => void;
}

interface ThreadAddMenuProps extends AddMenuBaseProps {
  /** Other ways for the thread's words to go; a disabled one says why in its `detail`. */
  own: readonly MenuAction[];
  /** The thread takes files. `busy`: one is on its way; `off`: why none may be added now. */
  files?: { busy: boolean; off: string | undefined } | undefined;
  disabled?: boolean | undefined;
}

interface ChatAddMenuProps extends AddMenuBaseProps {
  own?: undefined;
  hasProject: boolean;
  hasSession: boolean;
  draftText: string;
  commands: CatalogState<ComposerCommand>;
  snippets: CatalogState<SnippetDef>;
  onInsertMention: () => void;
  onInsertCommand: () => void;
  onInsertSnippet: () => void;
  /** Opens the previous-prompts palette (the phone has no Ctrl+Up). */
  onOpenHistory: () => void;
  onEnterShell: () => void;
  /** Protected mode: omit the `!` shell row. */
  shellHidden?: boolean;
  /** Available package contributions, sorted by the host registry. */
  contributions: ComposerAddMenuItem[];
  onActivateContribution: (item: ComposerAddMenuItem) => void;
  /** The context a contributed submenu works in. */
  contributionContext: (item: ComposerAddMenuItem) => ComposerContributionContext;
  /** Phones: arrange the composer's buttons (MobileComposerRail). */
  onEditButtons?: () => void;
}

interface ExtensionProvider {
  id: string;
  label: string;
  description?: string;
  pluginName?: string;
}

const NO_ITEMS: ComposerAddMenuItem[] = [];

const actionIcons: Record<AddMenuAction, LucideIcon> = {
  camera: CameraIcon,
  photos: ImageIcon,
  upload: UploadIcon,
  mention: MentionIcon,
  commands: CommandIcon,
  snippets: CodeIcon,
  history: HistoryIcon,
  shell: TerminalIcon,
};

function ActionIcon({ action }: { action: AddMenuAction }) {
  const Icon = actionIcons[action];
  return <Icon />;
}

/** A touch device (the native shells included) has a camera the capture sheet
 *  can open; a desktop `capture` input degrades to a plain file dialog. */
const touchDevice = (): boolean =>
  typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

const resolveText = (value: string | (() => string)): string =>
  typeof value === "function" ? value() : value;

const ownRow = ({ id, label, detail, disabled }: MenuAction): AddMenuRow => ({
  id, kind: "item", label,
  ...(disabled ? { disabledReason: detail ?? "" } : detail ? { detail } : {}),
});

export default function ComposerAddMenu(props: ChatAddMenuProps | ThreadAddMenuProps) {
  const chat = props.own ? null : props;
  const contributions = props.own ? NO_ITEMS : props.contributions;
  const [open, setOpen] = useState(false);
  const [providerOpen, setProviderOpen] = useState<string | null>(null);
  /** The contributed submenu shown in place of the first page. */
  const [panelId, setPanelId] = useState<string | null>(null);
  /** The row that opened it, focused again on the way back. */
  const panelOpenerRef = useRef<string | null>(null);
  /** Opened with a pointer or a tap rather than the keyboard. */
  const openedByPointerRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const phone = useShellMode() === "phone";
  const [canCapturePhoto] = useState(touchDevice);
  const sessionId = useStore((state) => state.activeSessionId);
  const projectId = useStore((state) => state.activeProjectId);
  useSyncExternalStore(subscribeSlots, slotVersion, slotVersion);

  const providers: ExtensionProvider[] = !chat ? [] : listSlots("composer.leading").flatMap((entry) => {
    const meta = entry.meta ?? {};
    const kind = meta.contributionKind;
    if (kind !== "attachment-provider" && kind !== "context-provider") return [];
    const id = typeof meta.contributionId === "string" ? meta.contributionId : "";
    if (!id) return [];
    return [{
      id,
      label: typeof meta.label === "string" ? meta.label : id,
      ...(typeof meta.description === "string" && meta.description ? { description: meta.description } : {}),
      ...(typeof meta.pluginName === "string" ? { pluginName: meta.pluginName } : {}),
    }];
  });
  const activeProvider = providers.find((provider) => provider.id === providerOpen) ?? null;

  const closeToTrigger = () => {
    setOpen(false);
    setPanelId(null);
    focusUnlessKeyboardHeld(triggerRef.current);
  };
  const onMenuKeyDown = useDismissibleMenu({
    open,
    menuRef,
    triggerRef,
    onClose: () => { setOpen(false); setPanelId(null); },
  });

  const toggleOpen = (event: MouseEvent<HTMLButtonElement>) => {
    if (open) {
      closeToTrigger();
      return;
    }
    // A keyboard press clicks with `detail` 0; a mouse or a tap counts clicks.
    openedByPointerRef.current = event.detail > 0;
    setPanelId(null);
    setOpen(true);
    if (phone) void dismissKeyboard();
  };

  const panelItem = open && panelId ? contributions.find((item) => item.id === panelId && item.panel) : undefined;
  // Escape inside a submenu goes back a page; the next one closes the menu.
  const back = () => setPanelId(null);
  useEscape(panelItem !== undefined, back);

  // Focus goes back to the trigger on every close. Escape is a key, so the
  // browser rings the trigger even for a menu opened by mouse or tap; such a
  // person never asked for keyboard focus, so take the ring back off.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open) { wasOpen.current = true; return; }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    if (!openedByPointerRef.current) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const trigger = triggerRef.current;
        if (!trigger || document.activeElement !== trigger || !trigger.matches(":focus-visible")) return;
        trigger.blur();
        trigger.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    if (panelId) {
      // A pointer opens search straight away; a phone keeps its keyboard down.
      const search = phone ? null : menu?.querySelector<HTMLElement>("input:not([disabled])");
      focusUnlessKeyboardHeld(search ?? menu?.querySelector<HTMLElement>(".add-menu-back"));
      return;
    }
    const opener = panelOpenerRef.current;
    panelOpenerRef.current = null;
    const target = (opener && menu?.querySelector<HTMLButtonElement>(`[data-row-id="${CSS.escape(opener)}"]`))
      || menu?.querySelector<HTMLButtonElement>("button[role='menuitem']:not([aria-disabled='true'])");
    focusUnlessKeyboardHeld(target);
  }, [open, panelId, phone]);

  const contributionRows: AddMenuContributionRow[] = contributions.map((item) => ({
    id: item.id,
    label: resolveText(item.label),
    order: item.order ?? 0,
    ...(item.description ? { description: resolveText(item.description) } : {}),
    ...(item.section ? { section: item.section } : {}),
    ...(item.panel ? { panel: true } : {}),
  }));
  const contributionById = new Map(contributions.map((item) => [item.id, item] as const));

  const rows = props.own ? [
    ...(props.files ? attachMenuRows({ off: props.files.off, canCapturePhoto }) : []),
    ...props.own.map(ownRow),
  ] : addMenuRows({
    hasProject: props.hasProject,
    hasSession: props.hasSession,
    draftText: props.draftText,
    commands: props.commands,
    snippets: props.snippets,
    contributions: contributionRows,
    ...(props.shellHidden ? { shellHidden: true } : {}),
    ...(canCapturePhoto ? { canCapturePhoto: true } : {}),
  });
  const tiles = rows.filter((row) => row.tile);
  const listRows = rows.filter((row) => !row.tile);
  const attachBlock = tiles.find((row) => row.disabledReason)?.disabledReason;

  const activate = (action: AddMenuAction) => {
    setOpen(false);
    switch (action) {
      case "camera": props.onTakePhoto(); return;
      case "photos": props.onChoosePhotos(); return;
      case "upload": props.onUpload(); return;
    }
    if (props.own) return;
    switch (action) {
      case "mention": props.onInsertMention(); break;
      case "commands": props.onInsertCommand(); break;
      case "snippets": props.onInsertSnippet(); break;
      case "history": props.onOpenHistory(); break;
      case "shell": props.onEnterShell(); break;
    }
  };

  const activateContribution = (id: string) => {
    const contribution = contributionById.get(id);
    if (!contribution) return;
    setOpen(false);
    // The contribution may mount its own dialog, which records the focused
    // opener in the same commit. Hand it the persistent trigger rather than the
    // menu button that is about to unmount, so closing restores focus here.
    focusUnlessKeyboardHeld(triggerRef.current);
    chat?.onActivateContribution(contribution);
  };

  const ownById = new Map((props.own ?? []).map((entry) => [entry.id, entry] as const));
  const activateRow = (row: AddMenuRow) => {
    if (row.kind !== "item" || row.disabledReason !== undefined) return;
    if (row.opensPanel && row.contributionId) {
      panelOpenerRef.current = row.id;
      setPanelId(row.contributionId);
      return;
    }
    if (row.contributionId) { activateContribution(row.contributionId); return; }
    if (row.action) { activate(row.action); return; }
    const own = ownById.get(row.id);
    if (own) { setOpen(false); own.onSelect(); }
  };

  const scope = { projectId, sessionId };
  const markers = contributions.filter((item) => item.marker);

  const menuRows = (
    <div
      id="composer-add-menu"
      ref={menuRef}
      role="menu"
      aria-label={tr("composeraddmenu.addContextOrUseAComposerTool")}
      className={`add-menu add-menu-v2 ${props.direction}`}
      onKeyDown={onMenuKeyDown}
    >
      {tiles.length > 0 && (
        <div className="add-menu-attach" role="group" aria-label={tr("composeraddmenu.attach")}>
          <div className="add-menu-tiles" style={{ "--add-menu-tiles": tiles.length } as CSSProperties}>
            {tiles.map((row) => (
              <button
                key={row.id}
                type="button"
                role="menuitem"
                className="add-menu-tile"
                aria-disabled={row.disabledReason ? true : undefined}
                aria-label={row.description ?? row.label}
                aria-describedby="composer-add-attach-note"
                title={row.disabledReason ?? row.description}
                onClick={() => activateRow(row)}
              >
                <span className="add-menu-tile-icon" aria-hidden="true">
                  {row.action && <ActionIcon action={row.action} />}
                </span>
                <span className="add-menu-tile-label" aria-hidden="true">{row.label}</span>
              </button>
            ))}
          </div>
          <p
            id="composer-add-attach-note"
            className={attachBlock ? "add-menu-attach-note add-menu-reason" : "add-menu-attach-note"}
          >
            {attachBlock ?? tr("composer.discovery.copiesFilesIntoThisProjectSInbox")}
          </p>
        </div>
      )}

      <div className="add-menu-sections">
        {listRows.map((row) => row.kind === "group" ? (
          <div key={row.id} className="add-menu-group ui-meta" role="presentation">{row.label}</div>
        ) : (
          <MenuRow
            key={row.id}
            row={row}
            contribution={row.contributionId ? contributionById.get(row.contributionId) : undefined}
            icon={ownById.get(row.id)?.icon}
            scope={scope}
            onActivate={() => activateRow(row)}
          />
        ))}

        {providers.length > 0 && (
          <>
            <div className="add-menu-group ui-meta" role="presentation">{tr("composeraddmenu.extensions")}</div>
            {providers.map((provider) => (
              <button
                key={`extension-provider-${provider.id}`}
                type="button"
                role="menuitem"
                className="add-menu-item"
                onClick={() => {
                  setOpen(false);
                  setProviderOpen(provider.id);
                }}
              >
                <span className="add-menu-main">
                  <span className="add-menu-label">{provider.label}</span>
                  {(provider.description || provider.pluginName) && (
                    <span className="add-menu-desc ui-meta">{provider.description ?? provider.pluginName}</span>
                  )}
                </span>
                {provider.pluginName && <span className="add-menu-detail">{provider.pluginName}</span>}
              </button>
            ))}
          </>
        )}

        {chat?.onEditButtons && (
          <button
            type="button"
            role="menuitem"
            className="add-menu-item add-menu-edit"
            onClick={() => { setOpen(false); chat.onEditButtons!(); }}
          >
            <span className="add-menu-item-icon" aria-hidden="true"><ViewOptionsIcon /></span>
            <span className="add-menu-main"><span className="add-menu-label">{tr("composer.mobileRailEditButtons")}</span></span>
            <TapHaptic />
          </button>
        )}
      </div>
    </div>
  );

  const Panel = panelItem?.panel;
  const PanelSummary = panelItem?.summary;
  const panelPage = !props.own && panelItem && Panel && (
    <div
      id="composer-add-menu"
      ref={menuRef}
      role="group"
      aria-labelledby="composer-add-panel-title"
      className={`add-menu add-menu-v2 add-menu-panel ${props.direction}`}
    >
      <div className="add-menu-panel-head">
        <button type="button" className="add-menu-back" aria-label={tr("composeraddmenu.back")} onClick={back}>
          <ChevronLeftIcon aria-hidden="true" />
        </button>
        <h2 id="composer-add-panel-title" className="add-menu-panel-title">{resolveText(panelItem.label)}</h2>
        {PanelSummary && <span className="add-menu-count"><PanelSummary {...scope} /></span>}
      </div>
      <Panel context={props.contributionContext(panelItem)} back={back} closeMenu={closeToTrigger} />
    </div>
  );

  return (
    <span className="composer-add">
      <button
        ref={triggerRef}
        type="button"
        className="chip composer-add-trigger"
        data-guide={props.own && "field:add"}
        aria-label={tr("composeraddmenu.addFilesContextAndTools")}
        aria-haspopup="menu"
        aria-expanded={open}
        {...(open ? { "aria-controls": "composer-add-menu" } : {})}
        disabled={props.own && props.disabled}
        onClick={toggleOpen}
      >
        {props.own && props.files?.busy
          ? <Spinner size="sm" label={tr("composer.addFiles")} />
          : <span aria-hidden="true" className="composer-add-icon"><PlusIcon /></span>}
        <span className="composer-add-label">{tr("common.add")}</span>
        {markers.length > 0 && (
          // A package marks the trigger (tools off in this chat); one dot
          // stands for every mark, drawn only while one renders.
          <span className="composer-add-marks" aria-hidden="true">
            {markers.map((item) => {
              const Marker = item.marker!;
              return <Marker key={item.id} {...scope} />;
            })}
          </span>
        )}
      </button>
      {open && (
        <Popover
          open
          onClose={closeToTrigger}
          anchorRef={triggerRef}
          side={props.direction}
          align="start"
          compact={phone}
          ariaLabel={tr("composeraddmenu.addFilesContextAndTools")}
          className="composer-add-pop"
          role="presentation"
          restoreFocusRef={triggerRef}
        >
          {panelPage || menuRows}
        </Popover>
      )}
      <ResponsiveOverlay
        open={activeProvider !== null}
        onClose={() => { setProviderOpen(null); focusUnlessKeyboardHeld(triggerRef.current); }}
        title={activeProvider?.label ?? tr("composeraddmenu.extensionProvider")}
        desktop="dialog"
        phone="sheet"
        anchorRef={triggerRef}
        sheetSize="tall"
        dialogSize="md"
        restoreFocusRef={triggerRef}
      >
        {activeProvider && (
          <SlotHost
            slot="composer.leading"
            context={{
              sessionId,
              projectId,
              presentation: "picker",
              selectedContributionId: activeProvider.id,
            }}
          />
        )}
      </ResponsiveOverlay>
    </span>
  );
}

/** One labelled row: icon, short label, and a quiet trailing lane for a
 *  package's summary, a catalog count, the sigil and a submenu chevron. The
 *  longer outcome is the tooltip and accessible description. */
function MenuRow({ row, contribution, icon: OwnIcon, scope, onActivate }: {
  row: AddMenuRow;
  contribution: ComposerAddMenuItem | undefined;
  /** The thread's own row brings its icon. */
  icon: MenuAction["icon"];
  scope: { projectId: string | null; sessionId: string | null };
  onActivate: () => void;
}) {
  const Summary = contribution?.summary;
  const descriptionId = row.description ? `composer-add-desc-${row.id.replace(/[^A-Za-z0-9_-]/g, "_")}` : undefined;
  const icon = row.action ? <ActionIcon action={row.action} /> : OwnIcon ? <OwnIcon /> : contribution?.icon?.();
  return (
    <button
      type="button"
      role="menuitem"
      className="add-menu-item"
      data-row-id={row.id}
      aria-disabled={row.disabledReason !== undefined || undefined}
      aria-haspopup={row.opensPanel ? "true" : undefined}
      aria-describedby={descriptionId}
      title={row.disabledReason ? undefined : row.description}
      onClick={onActivate}
    >
      {icon && <span className="add-menu-item-icon" aria-hidden="true">{icon}</span>}
      <span className="add-menu-main">
        <span className="add-menu-label">{row.label}</span>
        {descriptionId && <span id={descriptionId} hidden>{row.description}</span>}
        {row.disabledReason && <span className="add-menu-reason">{row.disabledReason}</span>}
        {!row.disabledReason && row.detail && <span className="add-menu-detail">{row.detail}</span>}
      </span>
      {(Summary || row.count !== undefined || row.hint || row.opensPanel) && (
        <span className="add-menu-meta">
          {Summary && <span className="add-menu-count"><Summary {...scope} /></span>}
          {row.count !== undefined && !row.disabledReason && <span className="add-menu-count">{row.count}</span>}
          {row.hint && <span className="add-menu-hint" aria-hidden="true">{row.hint}</span>}
          {row.opensPanel && <span className="add-menu-chevron" aria-hidden="true"><ChevronRightIcon /></span>}
        </span>
      )}
    </button>
  );
}
