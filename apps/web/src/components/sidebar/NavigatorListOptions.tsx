// The desktop navigator's list options: one panel, not a menu (docs/dev/ui.md,
// "List options panel"). Every one-of choice is a segmented radio group that
// shows all its choices and the current one, on/off settings are switches, and
// choosing never closes the panel: Escape, an outside press or an action that
// leaves it (Select sessions) does. Quick actions opens its checklist in place
// of the panel, with a Back row, the way a menu drills in. It draws with the
// host's shared pieces (the `.seg` segmented control, menu rows, headings and
// separators), so every theme paints it the way it paints Settings and menus.
import { useId, useRef, useState } from "react";
import { tr } from "../../i18n/index.ts";
import type { SessionDateFilter, SessionDateFilterMode } from "../../sessionDates.ts";
import Icon from "../ui/Icon.tsx";
import IconButton from "../ui/IconButton.tsx";
import Popover from "../ui/Popover.tsx";
import Separator from "../ui/Separator.tsx";
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, FilterIcon } from "../ui/icons.ts";
import type { MenuEntry } from "../ui/Menu.tsx";
import { SessionDateFilterFields, withSessionDateFilterMode } from "./SessionDateFilterControls.tsx";
import "./NavigatorListOptions.css";

export interface ListOptionChoice<T extends string = string> {
  value: T;
  /** Full name: the accessible name and the hover title. */
  label: string;
  /** Shown in the segment when the full name would not fit. */
  short?: string;
}

export interface ListOptionChoiceRow<T extends string = string> {
  label: string;
  value: T;
  choices: readonly ListOptionChoice<T>[];
  onChange: (value: T) => void;
}

export interface ListOptionToggle {
  id: string;
  label: string;
  checked: boolean;
  onToggle: () => void;
}

export interface NavigatorListOptionsProps {
  buttonClass: string;
  /** Owned by the sidebar: a choice can move the button (Tree ↔ Rail, a
   *  filter that hides the focused project), and the panel follows it open. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Lights the trigger while a filter narrows the list. */
  filtered: boolean;
  /** Omitted while only one presentation is offered. */
  layout?: ListOptionChoiceRow;
  /** Drawn under the panel's Projects heading, which joins its accessible
   *  name, so its label is the bare verb ("Sort by"). */
  projectSort: ListOptionChoiceRow;
  grouping: ListOptionChoiceRow;
  sessionSort: ListOptionChoiceRow;
  /** Session switches: Needs attention, Pinned chats above projects. */
  toggles: readonly ListOptionToggle[];
  /** Show in list: package sections and Disabled accounts. */
  shown: readonly ListOptionToggle[];
  dateFilter: SessionDateFilter;
  onDateFilterChange: (value: SessionDateFilter) => void;
  select: { label: string; onSelect: () => void };
  /** The Quick actions checklist (the menu entries the rows are chosen from). */
  quickActions: readonly MenuEntry[];
  /** Present only while a list option differs from its default. */
  onReset?: () => void;
}

/** A one-of choice as the host's segmented control: native radios, so arrows
 *  move the choice, inside `.seg` labels the themes paint like Settings'. */
function Segments({ row, labelledBy }: { row: ListOptionChoiceRow; labelledBy: string }) {
  const name = useId();
  return (
    <div
      className={`seg seg--fill nav-list-options-seg${row.choices.length > 4 ? " is-many" : ""}`}
      role="radiogroup"
      aria-labelledby={labelledBy}
    >
      {row.choices.map((choice) => {
        const selected = choice.value === row.value;
        const shown = choice.short ?? choice.label;
        return (
          <label
            key={choice.value}
            className={selected ? "on" : undefined}
            title={shown !== choice.label ? choice.label : undefined}
          >
            <input
              type="radio"
              name={name}
              value={choice.value}
              checked={selected}
              aria-label={choice.label}
              onChange={() => row.onChange(choice.value)}
            />
            <span aria-hidden="true">{shown}</span>
          </label>
        );
      })}
    </div>
  );
}

/** A labelled one-of row: the label column lines up across rows. `section`
 *  is the heading the row sits under, when its label alone ("Sort by") would
 *  not say what it sorts. */
function ChoiceRow({ row, section }: { row: ListOptionChoiceRow; section?: string }) {
  const id = useId();
  return (
    <div className="nav-list-options-row">
      <span id={id} className="nav-list-options-label">{row.label}</span>
      <Segments row={row} labelledBy={section ? `${section} ${id}` : id} />
    </div>
  );
}

/** The menu row's label, as Menu draws it. */
function RowLabel({ children }: { children: string }) {
  return <span className="ui-menu-item-copy"><span className="ui-menu-item-label">{children}</span></span>;
}

function SwitchRow({ toggle }: { toggle: ListOptionToggle }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={toggle.checked}
      className="ui-menu-item nav-list-options-wide"
      onClick={toggle.onToggle}
    >
      <RowLabel>{toggle.label}</RowLabel>
      <span className="switch ui-menu-item-switch" data-checked={toggle.checked ? "true" : "false"} aria-hidden="true">
        <span className="switch-track"><i /></span>
      </span>
    </button>
  );
}

function Heading({ id, children }: { id?: string; children: string }) {
  return (
    <div id={id} className="ui-menu-heading nav-list-options-wide">
      <span className="ui-menu-heading-label ui-ellipsis">{children}</span>
    </div>
  );
}

/** The Quick actions checklist: checkboxes, dividers and actions from the
 *  shared menu entries, drawn as Menu draws a drilled-in list; choosing keeps
 *  the panel open. */
function QuickActionsList({ entries, onBack }: { entries: readonly MenuEntry[]; onBack: () => void }) {
  return (
    <div className="ui-menu nav-list-options-drill">
      <button type="button" className="ui-menu-item ui-menu-back nav-list-options-back" onClick={onBack}>
        <Icon icon={ChevronLeftIcon} size="sm" className="ui-menu-back-icon" />
        <RowLabel>{tr("sidebar.navigatorActions")}</RowLabel>
      </button>
      <Separator />
      {entries.map((entry, index) => {
        if (entry === "separator") return <Separator key={`separator-${index}`} />;
        // The Back row already names the list.
        if ("heading" in entry) return null;
        if (entry.kind === "checkbox") {
          return (
            <button
              key={entry.id}
              type="button"
              role="checkbox"
              aria-checked={Boolean(entry.checked)}
              disabled={entry.disabled}
              className={`ui-menu-item${entry.checked ? " ui-menu-item--checked" : ""}`}
              onClick={() => entry.onSelect()}
            >
              <span className="ui-menu-item-check" aria-hidden="true">
                {entry.checked && <Icon icon={CheckIcon} size="sm" />}
              </span>
              <RowLabel>{entry.label}</RowLabel>
            </button>
          );
        }
        return (
          <button
            key={entry.id}
            type="button"
            disabled={entry.disabled}
            className="ui-menu-item"
            onClick={() => entry.onSelect()}
          >
            <RowLabel>{entry.label}</RowLabel>
          </button>
        );
      })}
    </div>
  );
}

export default function NavigatorListOptions({
  buttonClass, open, onOpenChange, filtered, layout, projectSort, grouping, sessionSort, toggles, shown,
  dateFilter, onDateFilterChange, select, quickActions, onReset,
}: NavigatorListOptionsProps) {
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const [view, setView] = useState<"main" | "quick-actions">("main");
  // The checklist keeps the panel's width, so drilling in does not move its
  // free edge.
  const [drillWidth, setDrillWidth] = useState<number>();
  const projectsId = useId();
  const close = () => {
    onOpenChange(false);
    setView("main");
  };
  const dateRow: ListOptionChoiceRow = {
    label: tr("sidebar.date"),
    value: dateFilter.mode,
    choices: [
      { value: "all", label: tr("sidebar.allDates"), short: tr("sidebar.allDatesShort") },
      { value: "date", label: tr("sidebar.onDate"), short: tr("sidebar.onDateShort") },
      { value: "range", label: tr("sidebar.dateRange"), short: tr("sidebar.dateRangeShort") },
    ],
    onChange: (mode) => onDateFilterChange(withSessionDateFilterMode(dateFilter, mode as SessionDateFilterMode)),
  };
  return (
    <div className="sidebar-filter">
      <IconButton
        ref={anchorRef}
        icon={FilterIcon}
        label={tr("sidebar.moreSidebarActions")}
        className={`${buttonClass}${filtered ? " active" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close() : onOpenChange(true))}
      />
      <Popover
        open={open}
        onClose={close}
        anchorRef={anchorRef}
        align="end"
        className="nav-list-options"
        {...(view === "quick-actions" && drillWidth ? { style: { width: drillWidth } } : {})}
        ariaLabel={tr("sidebar.listOptions")}
        initialFocus=".nav-list-options input:checked"
      >
        {view === "quick-actions" ? (
          <QuickActionsList entries={quickActions} onBack={() => setView("main")} />
        ) : (
          <div className="nav-list-options-grid">
            {layout && <ChoiceRow row={layout} />}
            <Heading id={projectsId}>{tr("sidebar.projects")}</Heading>
            <ChoiceRow row={projectSort} section={projectsId} />
            <Heading>{tr("sidebarprefs.sessions")}</Heading>
            <ChoiceRow row={grouping} />
            <ChoiceRow row={sessionSort} />
            <ChoiceRow row={dateRow} />
            {dateFilter.mode !== "all" && (
              <div className="nav-list-options-wide nav-list-options-dates">
                <SessionDateFilterFields value={dateFilter} onChange={onDateFilterChange} />
              </div>
            )}
            {toggles.map((toggle) => <SwitchRow key={toggle.id} toggle={toggle} />)}
            {shown.length > 0 && <Heading>{tr("sidebar.showInList")}</Heading>}
            {shown.map((toggle) => <SwitchRow key={toggle.id} toggle={toggle} />)}
            {/* The actions are a menu's rows under its separator, stacked so a
                long label or Reset never widens the panel into a sideways
                scroll. */}
            <div className="ui-menu nav-list-options-wide nav-list-options-actions">
              <Separator />
              <button
                type="button"
                className="ui-menu-item"
                onClick={() => {
                  close();
                  select.onSelect();
                }}
              >
                <RowLabel>{select.label}</RowLabel>
              </button>
              {quickActions.length > 0 && (
                <button
                  type="button"
                  className="ui-menu-item"
                  aria-haspopup="true"
                  onClick={(event) => {
                    setDrillWidth(event.currentTarget.closest<HTMLElement>(".ui-popover")?.getBoundingClientRect().width);
                    setView("quick-actions");
                  }}
                >
                  <RowLabel>{tr("sidebar.navigatorActions")}</RowLabel>
                  <Icon icon={ChevronRightIcon} size="sm" className="ui-menu-item-chevron" />
                </button>
              )}
              {onReset && (
                <button type="button" className="ui-menu-item nav-list-options-reset" onClick={onReset}>
                  <RowLabel>{tr("sidebar.listOptionsReset")}</RowLabel>
                </button>
              )}
            </div>
          </div>
        )}
      </Popover>
    </div>
  );
}
