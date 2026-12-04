// The session date filter: the compact list-options menu's footer (compact
// drawer and phone) and the day/range fields the desktop panel reuses. It is
// drawn with the host's pieces (a menu separator and heading, the `.seg`
// segmented control, `.ui-input` fields, a menu row), so every theme paints
// it as it paints menus and Settings; styles.css keeps only its layout.
import { useId } from "react";
import { tr } from "../../i18n/index.ts";
import Separator from "../ui/Separator.tsx";
import {
  EMPTY_SESSION_DATE_FILTER,
  sessionDateDaysAgoInputValue,
  sessionDateFilterActive,
  sessionDateInputValue,
  type SessionDateFilter,
  type SessionDateFilterMode,
} from "../../sessionDates.ts";

/** The filter in another mode; a day or range starts from today or the last
 *  week when it has none yet. */
export function withSessionDateFilterMode(value: SessionDateFilter, mode: SessionDateFilterMode): SessionDateFilter {
  if (mode === "date") return { ...value, mode, date: value.date || sessionDateInputValue(Date.now()) };
  if (mode === "range") {
    return {
      ...value,
      mode,
      from: value.from || sessionDateDaysAgoInputValue(6),
      to: value.to || sessionDateInputValue(Date.now()),
    };
  }
  return { ...value, mode };
}

/** The day, or the from/to pair, of a filter that is not "All dates". */
export function SessionDateFilterFields({
  value,
  onChange,
}: {
  value: SessionDateFilter;
  onChange: (value: SessionDateFilter) => void;
}) {
  if (value.mode === "date") {
    return (
      <label className="session-date-filter-field ui-meta">
        <span>{tr("sidebar.date")}</span>
        <input
          type="date"
          className="ui-input ui-input--sm"
          value={value.date}
          onChange={(event) => onChange({ ...value, mode: "date", date: event.target.value })}
        />
      </label>
    );
  }
  if (value.mode !== "range") return null;
  return (
    <div className="session-date-filter-range">
      <label className="session-date-filter-field ui-meta">
        <span>{tr("sidebar.fromDate")}</span>
        <input
          type="date"
          className="ui-input ui-input--sm"
          value={value.from}
          max={value.to || undefined}
          onChange={(event) => onChange({ ...value, mode: "range", from: event.target.value })}
        />
      </label>
      <label className="session-date-filter-field ui-meta">
        <span>{tr("sidebar.toDate")}</span>
        <input
          type="date"
          className="ui-input ui-input--sm"
          value={value.to}
          min={value.from || undefined}
          onChange={(event) => onChange({ ...value, mode: "range", to: event.target.value })}
        />
      </label>
    </div>
  );
}

const MODES = [
  ["all", "sidebar.allDates"],
  ["date", "sidebar.onDate"],
  ["range", "sidebar.dateRange"],
] as const;

export default function SessionDateFilterControls({
  value,
  onChange,
}: {
  value: SessionDateFilter;
  onChange: (value: SessionDateFilter) => void;
}) {
  const name = useId();
  const headingId = useId();
  const selectMode = (mode: SessionDateFilterMode) => onChange(withSessionDateFilterMode(value, mode));

  return (
    <>
      <Separator />
      <div className="session-date-filter">
        {/* As Menu draws a heading; it names the radio group. */}
        <div id={headingId} className="ui-menu-heading" aria-hidden="true">
          <span className="ui-menu-heading-label ui-ellipsis">{tr("sidebar.date")}</span>
        </div>
        {/* Native radios, so arrows move the choice, inside `.seg` labels. */}
        <div className="seg seg--fill" role="radiogroup" aria-labelledby={headingId}>
          {MODES.map(([mode, key]) => (
            <label key={mode} className={value.mode === mode ? "on" : undefined}>
              <input
                type="radio"
                name={name}
                value={mode}
                checked={value.mode === mode}
                onChange={() => selectMode(mode)}
              />
              <span>{tr(key)}</span>
            </label>
          ))}
        </div>
        <SessionDateFilterFields value={value} onChange={onChange} />
        {sessionDateFilterActive(value) && (
          <button
            type="button"
            className="ui-menu-item"
            onClick={() => onChange(EMPTY_SESSION_DATE_FILTER)}
          >
            <span className="ui-menu-item-copy"><span className="ui-menu-item-label">{tr("sidebar.clearDates")}</span></span>
          </button>
        )}
      </div>
    </>
  );
}
