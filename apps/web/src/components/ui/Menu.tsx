// Action menu with responsive presentation: an anchored menu surface on
// desktop (canonical useDismissibleMenu semantics: outside press, Escape,
// window blur, arrow navigation, focus restore) and a compact anchored popover on phones
// by default. Pass `phonePresentation="sheet"` only for long destination-like
// menus. Nested action menus stay anchored without duplicating their entry list
// or business logic.
//
// Entries can carry selection semantics: `kind: "radio"`/`"checkbox"` maps to
// menuitemradio/menuitemcheckbox with aria-checked and a leading check glyph
// rendered from `checked` (never a caller-passed icon); a radio entry with its
// own icon is marked by its highlighted row instead. Checkbox entries keep
// the menu open so several can be toggled in one visit. `kind: "switch"` is an
// on/off mode toggle: menuitemcheckbox semantics with a trailing switch track
// instead of the leading check column, and it also keeps the menu open.
//
// An entry with `entries` is a submenu row: it shows its current `value` and a
// chevron, so a setting with several choices costs the menu one row, not one per
// choice. Its list opens beside the menu as soon as a mouse rests on the row (or
// on click / the inward arrow). Phones have no hover and no room beside: there
// the list replaces the menu in place and a Back row returns.
// `content` adds custom rows (package slot contributions) after those entries;
// it alone makes a row a submenu, so packages can fill one list.
//
// `trailing` draws a quiet decoration at a row's end (a status seal);
// `hint` is the row's tooltip (a pointer shortcut: "Alt+click");
// `secondary` adds an icon-only action on the same line, its own menu item.
//
// `compact` draws tighter rows with smaller type and no row gap (the
// navigator's chat and project menus); touch keeps its tap-sized rows.
import { useEffect, useRef, useState, type HTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref, type RefObject } from "react";
import { createPortal } from "react-dom";
import { usePackageWindowOwner } from "./PackageWindowContext.ts";
import { useDismissibleMenu } from "../a11y/Menu.ts";
import { focusUnlessKeyboardHeld } from "../../mobileViewport.ts";
import { useShellMode } from "../../responsiveShell.ts";
import { tapFeedback } from "../../haptics.ts";
import Sheet from "../mobile/Sheet.tsx";
import Icon from "./Icon.tsx";
import TapHaptic from "./TapHaptic.tsx";
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, type LucideIcon } from "./icons.ts";
import { useAnchoredPosition, type AnchoredAlign } from "./useAnchoredPosition.ts";
import { useExitGhost } from "../../exitGhost.ts";

export interface MenuAction {
  id: string;
  label: string;
  icon?: LucideIcon | (() => ReactNode);
  detail?: string;
  /** The row's tooltip (a pointer shortcut: "Alt+click"), for a hint that
   *  should not cost the row a second line of `detail`. */
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Let iOS browsers play the tap's haptic (TapHaptic.tsx): for a row that
   *  changes a mode, not for routine choices. */
  haptic?: boolean;
  /** Selection semantics: plain action (default), one-of radio, checkbox, or
   *  an on/off switch rendered as a trailing track. */
  kind?: "action" | "radio" | "checkbox" | "switch";
  /** Selected state for radio/checkbox/switch entries. */
  checked?: boolean;
  /** Small color dot for label-style entries (a literal color is data). */
  swatch?: string;
  /** Optional catalog metadata for rich zone editors. */
  packageId?: string;
  packageLabel?: string;
  keywords?: readonly string[];
  /** Submenu list (beside the menu; in place on phones); `onSelect` is not called. */
  entries?: readonly MenuEntry[];
  /** Custom rows of the drill-in list, after `entries` (slot contributions
   *  drawn as `role="menuitem"` buttons). Makes the row a drill-in by itself. */
  content?: ReactNode;
  /** Current choice, shown at the trailing edge of a drill-in row. */
  value?: string;
  /** Decoration at the row's trailing edge (a status seal). Not interactive. */
  trailing?: () => ReactNode;
  /** A second, icon-only action sharing the row ("New space…" + a gear for
   *  Manage spaces). It is its own menu item: arrow keys reach it after the
   *  row, and choosing it closes the menu like any action. */
  secondary?: MenuSecondaryAction;
  /** `origin` is the chosen row's viewport rect, read before the menu closes,
   *  so a follow-up surface (a confirmation) can open where the finger was. */
  onSelect: (context?: MenuSelectContext) => void;
}

export interface MenuSelectContext {
  origin: DOMRect;
}

export interface MenuSecondaryAction {
  id: string;
  /** Accessible name and tooltip; the action shows only its icon. */
  label: string;
  icon: LucideIcon;
  onSelect: () => void;
}

/** Non-interactive section heading inside the entry list. */
export interface MenuHeading {
  heading: string;
  /** Quiet trailing note on the heading's line ("This server", "Offline"). */
  detail?: string;
}

export type MenuEntry = MenuAction | MenuHeading | "separator";

export interface MenuTriggerProps {
  ref: Ref<HTMLButtonElement>;
  onClick: () => void;
  "aria-haspopup": "menu" | "dialog";
  "aria-expanded": boolean;
}

export interface MenuProps {
  /** Accessible name of the menu; also the phone-sheet title unless `title`
   *  provides a more concise heading. */
  label: string;
  /** Optional short heading for the phone sheet. Labels often carry extra
   *  screen-reader context ("Sort sessions, currently Recent activity") that
   *  truncates badly as a visible one-line title. */
  title?: string;
  entries: readonly MenuEntry[];
  /** Render prop for the trigger; spread the props onto a button. */
  children: (trigger: MenuTriggerProps) => ReactNode;
  align?: AnchoredAlign;
  className?: string;
  /** Phone menus default to a compact anchored popover. Use `"sheet"` only for
   *  long destination-like menus without a nearby trigger anchor. */
  phonePresentation?: "sheet" | "popover";
  /** Controlled open state for extra entry points (context menu, long-press,
   *  Shift+F10). Omit for the default trigger-toggled behavior. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Focus lands here on dismissal instead of the trigger — for menus opened
   *  from a different element than their anchored trigger. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Place the menu against this element instead of the trigger — e.g. the
   *  island holding it, so the menu lines up with the island's edge. */
  anchorRef?: RefObject<HTMLElement | null>;
  /** Content before the entries at the top level (e.g. the session the menu
   *  acts on). Interactive rows use `role="menuitem"` to join arrow keys. */
  header?: ReactNode;
  /** Extra content after the entries (e.g. plugin slot contributions). */
  footer?: ReactNode;
  /** Replace the flat entry list while keeping Menu's anchoring, dismissal, and
   *  focus behavior. Used by searchable catalog surfaces. */
  renderContent?: (context: { close: () => void; sheet: boolean }) => ReactNode;
  /** No separators: the entries' `"separator"`s, the rule under a drill-in's
   *  Back row and package-drawn `.ui-separator` rows are left out, so a short
   *  menu reads as one list (the chat row menu). Headings still group. */
  flat?: boolean;
  /** Tighter rows, smaller type and no row gap, for a menu opened from a
   *  dense list (the navigator's chat and project rows). */
  compact?: boolean;
  /** Leave focus where it is (a selection toolbar over an editor): the menu
   *  does not take focus, typing outside it dismisses it while the keys reach
   *  their target, and choosing an entry returns focus to the element that
   *  held it when the menu opened. Keyboard-opened menus stay focused. */
  passive?: boolean;
}

function isHeading(entry: MenuEntry): entry is MenuHeading {
  return typeof entry === "object" && "heading" in entry;
}

/** How long the pointer may cross other rows on its way into a side submenu. */
const SUBMENU_GRACE_MS = 220;

interface OpenSubmenu {
  id: string;
  row: HTMLElement;
  /** Opened by click or keyboard, so focus moves in; a hover leaves it alone. */
  focus: boolean;
}

/** The side submenu's surface, beside its row (flipped when out of room). */
function SideMenu({ surfaceRef, row, className, children, ...props }: HTMLAttributes<HTMLDivElement> & {
  surfaceRef: RefObject<HTMLDivElement | null>;
  row: HTMLElement;
}) {
  const rowRef = useRef(row);
  rowRef.current = row;
  const position = useAnchoredPosition(true, rowRef, surfaceRef, {
    side: row.ownerDocument.documentElement.dir === "rtl" ? "left" : "right",
  });
  return createPortal(
    <div
      {...props}
      ref={surfaceRef}
      role="menu"
      className={className}
      style={{
        top: position.top,
        left: position.left,
        maxHeight: position.ready ? position.maxHeight : undefined,
        maxWidth: position.ready ? position.maxWidth : undefined,
        visibility: position.ready ? undefined : "hidden",
      }}
      data-side={position.side}
    >
      {children}
    </div>,
    document.body,
  );
}

/** A row that opens its own list. */
function drillsIn(action: MenuAction): boolean {
  return !!action.entries || action.content !== undefined;
}

function roleOf(action: MenuAction): "menuitem" | "menuitemradio" | "menuitemcheckbox" {
  if (action.kind === "radio") return "menuitemradio";
  if (action.kind === "checkbox" || action.kind === "switch") return "menuitemcheckbox";
  return "menuitem";
}

export default function Menu({
  label, title, entries, children, align = "start", className,
  phonePresentation = "popover", open: controlledOpen, onOpenChange, returnFocusRef, anchorRef, header, footer,
  renderContent, passive = false, flat = false, compact = false,
}: MenuProps) {
  const packageWindowOwner = usePackageWindowOwner();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const shellMode = useShellMode();
  const asSheet = shellMode === "phone" && phonePresentation === "sheet";
  const triggerRef = useRef<HTMLButtonElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  // A passive menu hands focus back to whatever held it when it opened.
  const openerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open || !passive || typeof document === "undefined") return;
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
  }, [open, passive]);
  const restoreRef = passive ? openerRef : returnFocusRef;
  // The drill-in row whose list is shown; every opening starts at the top.
  const [drillId, setDrillId] = useState<string | null>(null);
  const returnToRef = useRef<string | null>(null);
  // The side submenu, everywhere but phones.
  const sideways = shellMode !== "phone";
  const [submenu, setSubmenu] = useState<OpenSubmenu | null>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const graceRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stay = () => clearTimeout(graceRef.current);
  useEffect(() => stay, []);
  useEffect(() => {
    if (open) return;
    stay();
    setDrillId(null);
    setSubmenu(null);
  }, [open]);
  const submenuEntry = (id: string | null | undefined) => entries.find((entry): entry is MenuAction =>
    typeof entry === "object" && !isHeading(entry) && entry.id === id && drillsIn(entry));
  const drill = drillId === null ? undefined : submenuEntry(drillId);
  const side = open && sideways ? submenuEntry(submenu?.id) : undefined;
  const openSubmenu = (id: string, row: HTMLElement, focus = false) => {
    stay();
    setSubmenu({ id, row, focus });
  };
  const closeSubmenu = () => {
    stay();
    if (submenu && submenuRef.current?.contains(document.activeElement)) focusUnlessKeyboardHeld(submenu.row);
    setSubmenu(null);
  };
  useEffect(() => {
    if (!submenu?.focus) return;
    requestAnimationFrame(() => focusUnlessKeyboardHeld(
      submenuRef.current?.querySelector<HTMLElement>('[role^="menuitem"][aria-checked="true"]')
      ?? submenuRef.current?.querySelector<HTMLElement>('[role^="menuitem"]'),
    ));
  }, [submenu]);
  // The first row opens its submenu at once; with one already open, leaving
  // waits, so a diagonal path into it can cross the rows in between.
  const onRowsPointerOver = (event: ReactPointerEvent<HTMLElement>) => {
    if (!sideways || event.pointerType === "touch") return;
    const row = (event.target as Element).closest<HTMLButtonElement>('[role^="menuitem"]');
    if (!row) return;
    stay();
    const entry = submenuEntry(row.dataset.menuEntry);
    const next = entry && !entry.disabled ? entry : undefined;
    if (!submenu) {
      if (next) openSubmenu(next.id, row);
      return;
    }
    if (next?.id === submenu.id) return;
    graceRef.current = setTimeout(() => next ? openSubmenu(next.id, row) : closeSubmenu(), SUBMENU_GRACE_MS);
  };
  const shownEntries = drill ? drill.entries ?? [] : entries;
  useEffect(() => {
    if (!open || asSheet) return;
    const surface = surfaceRef.current;
    if (!surface) return;
    const target = drill
      ? surface.querySelector<HTMLElement>('[role^="menuitem"][aria-checked="true"]')
        ?? surface.querySelectorAll<HTMLElement>('[role^="menuitem"]')[1]
      : returnToRef.current
        ? [...surface.querySelectorAll<HTMLElement>("[data-menu-entry]")]
          .find((row) => row.dataset.menuEntry === returnToRef.current) ?? null
        : null;
    returnToRef.current = null;
    if (target) requestAnimationFrame(() => focusUnlessKeyboardHeld(target));
  }, [drillId]);
  const back = () => {
    returnToRef.current = drillId;
    setDrillId(null);
  };
  // The anchored menu unmounts the moment it closes; it still fades out.
  const surfaceGhostRef = useExitGhost<HTMLDivElement>(() => ({ kind: "popover" }), surfaceRef);
  const position = useAnchoredPosition(open && !asSheet, anchorRef ?? triggerRef, surfaceRef, {
    align,
    compact: !asSheet && shellMode === "phone",
  });
  const onDismissibleKeyDown = useDismissibleMenu({
    open: open && !asSheet,
    menuRef: surfaceRef,
    triggerRef,
    restoreRef,
    passive,
    submenuRef,
    onClose: () => setOpen(false),
  });
  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
      onDismissibleKeyDown(event);
      return;
    }
    const rtl = event.currentTarget.ownerDocument.documentElement.dir === "rtl";
    const inward = rtl ? "ArrowLeft" : "ArrowRight";
    const outward = rtl ? "ArrowRight" : "ArrowLeft";
    if (drill && event.key === outward) {
      event.preventDefault();
      back();
      return;
    }
    const row = (event.target as Element | null)?.closest?.("[data-menu-entry]");
    if (!drill && event.key === inward && row?.getAttribute("aria-haspopup") === "menu") {
      event.preventDefault();
      const id = row.getAttribute("data-menu-entry")!;
      if (sideways) openSubmenu(id, row as HTMLElement, true);
      else setDrillId(id);
      return;
    }
    onDismissibleKeyDown(event);
  };

  const onSubmenuKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const rtl = event.currentTarget.ownerDocument.documentElement.dir === "rtl";
    if (event.key !== (rtl ? "ArrowRight" : "ArrowLeft")) {
      onDismissibleKeyDown(event);
      return;
    }
    event.preventDefault();
    closeSubmenu();
  };

  // Selection reserves a leading check column only when the list carries
  // selectable entries, so plain action menus stay tight. A radio row that
  // draws its own icon or mark shows the choice by its highlighted row
  // (`ui-menu-item--checked`) instead, so it never needs the column.
  const isCheckable = (list: readonly MenuEntry[]) => list.some((entry) =>
    typeof entry === "object" && !isHeading(entry)
    && (entry.kind === "checkbox" || (entry.kind === "radio" && !entry.icon)));

  const select = (action: MenuAction, row: HTMLElement, fromKeys: boolean) => {
    if (action.disabled) return;
    if (asSheet) tapFeedback();
    if (drillsIn(action)) {
      if (sideways) openSubmenu(action.id, row, fromKeys);
      else setDrillId(action.id);
      return;
    }
    const origin = row.getBoundingClientRect();
    // Checkbox/switch entries stay open for multi-toggle; everything else closes.
    if (action.kind !== "checkbox" && action.kind !== "switch") {
      setOpen(false);
      if (!asSheet) {
        requestAnimationFrame(() => focusUnlessKeyboardHeld(restoreRef?.current ?? triggerRef.current));
      }
    }
    action.onSelect({ origin });
  };

  const trigger = children({
    ref: triggerRef,
    onClick: () => setOpen(!open),
    "aria-haspopup": asSheet ? "dialog" : "menu",
    "aria-expanded": open,
  });
  const close = () => {
    setOpen(false);
    if (!asSheet) {
      requestAnimationFrame(() => focusUnlessKeyboardHeld(restoreRef?.current ?? triggerRef.current));
    }
  };

  const itemContent = (entry: MenuAction, iconSize: "sm" | "lg", checkable: boolean) => (
    <>
      {checkable && (
        <span className="ui-menu-item-check" aria-hidden="true">
          {/* A switch shows its state in its trailing track; beside radio or
              checkbox rows it keeps the column, so labels stay aligned. */}
          {entry.checked && entry.kind !== "switch" && !(entry.kind === "radio" && entry.icon)
            ? <Icon icon={CheckIcon} size={iconSize} />
            : null}
        </span>
      )}
      {entry.swatch && <span className="ui-menu-item-swatch" style={{ background: entry.swatch }} aria-hidden="true" />}
      {entry.icon && <Icon icon={entry.icon as LucideIcon} size={iconSize} />}
      <span className="ui-menu-item-copy">
        <span className="ui-menu-item-label">{entry.label}</span>
        {entry.detail && <span className="ui-menu-item-detail ui-meta">{entry.detail}</span>}
      </span>
      {drillsIn(entry) && (
        <>
          {entry.value && <span className="ui-menu-item-value">{entry.value}</span>}
          <Icon icon={ChevronRightIcon} size={iconSize} className="ui-menu-item-chevron" />
        </>
      )}
      {entry.kind === "switch" && (
        <span className="switch ui-menu-item-switch" data-checked={entry.checked === true} aria-hidden="true">
          <span className="switch-track"><i /></span>
        </span>
      )}
      {entry.trailing && <span className="ui-menu-item-trailing">{entry.trailing()}</span>}
    </>
  );

  const selectSecondary = (action: MenuSecondaryAction) => {
    if (asSheet) tapFeedback();
    setOpen(false);
    if (!asSheet) requestAnimationFrame(() => focusUnlessKeyboardHeld(restoreRef?.current ?? triggerRef.current));
    action.onSelect();
  };

  const renderEntry = (entry: MenuEntry, index: number, sheet: boolean, checkable: boolean) => {
    if (entry === "separator") {
      if (flat) return null;
      return sheet
        ? <div key={`separator-${index}`} className="ui-separator ui-separator--horizontal" aria-hidden="true" />
        : <div key={`separator-${index}`} className="ui-separator ui-separator--horizontal" role="separator" />;
    }
    if (isHeading(entry)) {
      return (
        <div key={`heading-${index}`} className="ui-menu-heading" aria-hidden="true">
          <span className="ui-menu-heading-label ui-ellipsis">{entry.heading}</span>
          {entry.detail && <span className="ui-menu-heading-detail">{entry.detail}</span>}
        </div>
      );
    }
    const role = roleOf(entry);
    const row = (
      <button
        key={entry.id}
        type="button"
        role={sheet ? undefined : role}
        aria-checked={!sheet && role !== "menuitem" ? entry.checked === true : undefined}
        aria-pressed={sheet && role !== "menuitem" ? entry.checked === true : undefined}
        aria-haspopup={!sheet && drillsIn(entry) ? "menu" : undefined}
        aria-expanded={!sheet && sideways && drillsIn(entry) ? side?.id === entry.id : undefined}
        data-menu-entry={entry.id}
        className={`${sheet ? "ui-menu-sheet-item" : "ui-menu-item"}${entry.danger ? " ui-menu-item--danger" : ""}${entry.checked && entry.kind !== "switch" ? " ui-menu-item--checked" : ""}`}
        disabled={entry.disabled}
        title={entry.hint}
        onClick={(event) => select(entry, event.currentTarget, event.detail === 0)}
      >
        {itemContent(entry, sheet ? "lg" : "sm", checkable)}
        {entry.haptic && !entry.disabled && <TapHaptic />}
      </button>
    );
    const secondary = entry.secondary;
    if (!secondary) return row;
    // Two items on one line: the row keeps its full hit area up to the icon.
    return (
      <div key={entry.id} className="ui-menu-item-pair" role={sheet ? undefined : "none"}>
        {row}
        <button
          type="button"
          role={sheet ? undefined : "menuitem"}
          data-menu-entry={secondary.id}
          className="ui-menu-item-secondary"
          aria-label={secondary.label}
          title={secondary.label}
          onClick={() => selectSecondary(secondary)}
        >
          <Icon icon={secondary.icon} size={sheet ? "lg" : "sm"} />
        </button>
      </div>
    );
  };

  const backRow = (sheet: boolean) => drill && (
    <button
      key="menu-back"
      type="button"
      role={sheet ? undefined : "menuitem"}
      className={`${sheet ? "ui-menu-sheet-item" : "ui-menu-item"} ui-menu-back`}
      onClick={back}
    >
      <Icon icon={ChevronLeftIcon} size={sheet ? "lg" : "sm"} className="ui-menu-back-icon" />
      <span className="ui-menu-item-copy"><span className="ui-menu-item-label">{drill.label}</span></span>
    </button>
  );
  const list = (sheet: boolean) => (
    <>
      {/* Header and footer belong to the top level, not to a drilled-in list. */}
      {!drill && header}
      {backRow(sheet)}
      {drill && !flat && <div className="ui-separator ui-separator--horizontal" aria-hidden="true" />}
      {shownEntries.map((entry, index) => renderEntry(entry, index, sheet, isCheckable(shownEntries)))}
      {drill?.content}
      {!drill && footer}
    </>
  );

  const surfaceClass = `ui-popover ui-menu${flat ? " ui-menu--flat" : ""}${compact ? " ui-menu--compact" : ""}${className ? ` ${className}` : ""}`;

  return (
    <>
      {trigger}
      {open && asSheet && (
        <Sheet
          title={title ?? label}
          onClose={close}
          className={`ui-menu-sheet${renderContent ? " ui-menu-sheet-custom" : ""}${flat ? " ui-menu--flat" : ""}${compact ? " ui-menu--compact" : ""}`}
        >
          <div className="ui-menu-sheet-list">
            {renderContent
              ? <>{header}{renderContent({ close, sheet: true })}{footer}</>
              : list(true)}
          </div>
        </Sheet>
      )}
      {open && !asSheet && typeof document !== "undefined" && createPortal(
        <div
          ref={surfaceGhostRef}
          role="menu"
          aria-label={label}
          className={surfaceClass}
          style={{
            top: position.top,
            left: position.left,
            maxHeight: position.ready ? position.maxHeight : undefined,
            maxWidth: position.ready ? position.maxWidth : undefined,
            visibility: position.ready ? undefined : "hidden",
          }}
          data-side={position.side}
          {...(!asSheet && shellMode === "phone" ? { "data-compact": "true" } : {})}
          data-package-window-owner={packageWindowOwner ?? undefined}
          onKeyDown={onMenuKeyDown}
          onPointerOver={onRowsPointerOver}
          // Arrow keys moving on to another row leave the submenu behind.
          onFocus={(event) => {
            const id = (event.target as HTMLElement).dataset.menuEntry;
            if (submenu && id !== submenu.id) closeSubmenu();
          }}
        >
          {renderContent
            ? <>{header}{renderContent({ close, sheet: false })}{footer}</>
            : list(false)}
        </div>,
        document.body,
      )}
      {side && submenu && (
        <SideMenu
          key={side.id}
          surfaceRef={submenuRef}
          row={submenu.row}
          className={`${surfaceClass} ui-menu--side`}
          aria-label={side.label}
          data-package-window-owner={packageWindowOwner ?? undefined}
          onKeyDown={onSubmenuKeyDown}
          onPointerOver={stay}
        >
          {side.entries?.map((entry, index) => renderEntry(entry, index, false, isCheckable(side.entries!)))}
          {side.content}
        </SideMenu>
      )}
    </>
  );
}
