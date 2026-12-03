// The desktop navigator's list options: one panel, not a menu (docs/dev/ui.md,
// "List options panel"). Every one-of choice is a segmented radio group that
// shows all its choices and the current one, on/off settings are switches, and
// choosing never closes the panel: Escape, an outside press or an action that
// leaves it (Select sessions) does. Quick actions opens its checklist in place
// of the panel, with a Back row, the way a menu drills in.
import { useId, useRef, useState } from "react";
import { tr } from "../../i18n/index.ts";
import type { SessionDateFilter, SessionDateFilterMode } from "../../sessionDates.ts";
import Icon from "../ui/Icon.tsx";
import IconButton from "../ui/IconButton.tsx";
import Popover from "../ui/Popover.tsx";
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

function Segments({ row, labelledBy }: { row: ListOptionChoiceRow; labelledBy: string }) {
  const name = useId();
  return (
    <div
      className={`nav-list-options-segments${row.choices.length > 4 ? " is-many" : ""}`}
      role="radiogroup"
      aria-labelledby={labelledBy}
    >
      {row.choices.map((choice) => {
        const selected = choice.value === row.value;
        const shown = choice.short ?? choice.label;
        return (
          <label
            key={choice.value}
            className={selected ? "is-selected" : undefined}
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

/** A labelled one-of row: the label column lines up across rows. */
function ChoiceRow({ row }: { row: ListOptionChoiceRow }) {
  const id = useId();
  return (
    <div className="nav-list-options-row">
      <span id={id} className="nav-list-options-label">{row.label}</span>
      <Segments row={row} labelledBy={id} />
    </div>
  );
}

function SwitchRow({ toggle }: { toggle: ListOptionToggle }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={toggle.checked}
      className="nav-list-options-switch"
      onClick={toggle.onToggle}
    >
      <span className="nav-list-options-switch-label">{toggle.label}</span>
      <span className="switch" data-checked={toggle.checked ? "true" : "false"} aria-hidden="true">
        <span className="switch-track"><i /></span>
      </span>
    </button>
  );
}

function Heading({ id, children }: { id?: string; children: string }) {
  return <div id={id} className="nav-list-options-heading">{children}</div>;
}

/** The Quick actions checklist: headings, checkboxes, dividers and actions
 *  from the shared menu entries; choosing keeps the panel open. */
function QuickActionsList({ entries, onBack }: { entries: readonly MenuEntry[]; onBack: () => void }) {
  return (
    <div className="nav-list-options-drill">
      <button type="button" className="nav-list-options-item nav-list-options-back" onClick={onBack}>
        <Icon icon={ChevronLeftIcon} size="sm" />
        <span>{tr("sidebar.navigatorActions")}</span>
      </button>
      <div className="nav-list-options-divider" role="separator" />
      {entries.map((entry, index) => {
        if (entry === "separator") return <div key={`separator-${index}`} className="nav-list-options-divider" role="separator" />;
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
              className="nav-list-options-item"
              onClick={() => entry.onSelect()}
            >
              <span className={`nav-list-options-check${entry.checked ? " is-checked" : ""}`} aria-hidden="true">
                <Icon icon={CheckIcon} size="sm" />
              </span>
              <span>{entry.label}</span>
            </button>
          );
        }
        return (
          <button
            key={entry.id}
            type="button"
            disabled={entry.disabled}
            className="nav-list-options-item nav-list-options-item-plain"
            onClick={() => entry.onSelect()}
          >
            {entry.label}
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
  const projectSortId = useId();
  const sessionsId = useId();
  const shownId = useId();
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
        ariaLabel={tr("sidebar.listOptions")}
        initialFocus=".nav-list-options input:checked"
      >
        {view === "quick-actions" ? (
          <QuickActionsList entries={quickActions} onBack={() => setView("main")} />
        ) : (
          <div className="nav-list-options-grid">
            {layout && <ChoiceRow row={layout} />}
            <Heading id={projectSortId}>{tr("sidebar.sortProjects")}</Heading>
            <div className="nav-list-options-wide">
              <Segments row={projectSort} labelledBy={projectSortId} />
            </div>
            <Heading id={sessionsId}>{tr("sidebarprefs.sessions")}</Heading>
            <ChoiceRow row={grouping} />
            <ChoiceRow row={sessionSort} />
            {toggles.map((toggle) => <SwitchRow key={toggle.id} toggle={toggle} />)}
            {shown.length > 0 && <Heading id={shownId}>{tr("sidebar.showInList")}</Heading>}
            {shown.map((toggle) => <SwitchRow key={toggle.id} toggle={toggle} />)}
            <ChoiceRow row={dateRow} />
            {dateFilter.mode !== "all" && (
              <div className="nav-list-options-wide">
                <SessionDateFilterFields value={dateFilter} onChange={onDateFilterChange} />
              </div>
            )}
            <div className="nav-list-options-divider" role="separator" />
            <div className="nav-list-options-foot">
              <button
                type="button"
                className="nav-list-options-item"
                onClick={() => {
                  close();
                  select.onSelect();
                }}
              >
                {select.label}
              </button>
              {quickActions.length > 0 && (
                <button
                  type="button"
                  className="nav-list-options-item"
                  aria-haspopup="true"
                  onClick={() => setView("quick-actions")}
                >
                  <span>{tr("sidebar.navigatorActions")}</span>
                  <Icon icon={ChevronRightIcon} size="sm" />
                </button>
              )}
              {onReset && (
                <button type="button" className="nav-list-options-item nav-list-options-reset" onClick={onReset}>
                  {tr("sidebar.listOptionsReset")}
                </button>
              )}
            </div>
          </div>
        )}
      </Popover>
    </div>
  );
}
