import { useId } from "react";
import { tr } from "../../i18n/index.ts";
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
          value={value.from}
          max={value.to || undefined}
          onChange={(event) => onChange({ ...value, mode: "range", from: event.target.value })}
        />
      </label>
      <label className="session-date-filter-field ui-meta">
        <span>{tr("sidebar.toDate")}</span>
        <input
          type="date"
          value={value.to}
          min={value.from || undefined}
          onChange={(event) => onChange({ ...value, mode: "range", to: event.target.value })}
        />
      </label>
    </div>
  );
}

export default function SessionDateFilterControls({
  value,
  onChange,
}: {
  value: SessionDateFilter;
  onChange: (value: SessionDateFilter) => void;
}) {
  const name = useId();
  const selectMode = (mode: SessionDateFilterMode) => onChange(withSessionDateFilterMode(value, mode));

  return (
    <fieldset className="session-date-filter">
      <legend>{tr("sidebar.date")}</legend>
      <div className="session-date-filter-modes">
        {([
          ["all", tr("sidebar.allDates")],
          ["date", tr("sidebar.onDate")],
          ["range", tr("sidebar.dateRange")],
        ] as const).map(([mode, label]) => (
          <label key={mode} className={value.mode === mode ? "is-selected" : ""}>
            <input
              type="radio"
              name={name}
              value={mode}
              checked={value.mode === mode}
              onChange={() => selectMode(mode)}
            />
            <span>{label}</span>
          </label>
        ))}
      </div>
      <SessionDateFilterFields value={value} onChange={onChange} />
      {sessionDateFilterActive(value) && (
        <button
          type="button"
          className="session-date-filter-clear ui-meta"
          onClick={() => onChange(EMPTY_SESSION_DATE_FILTER)}
        >
          {tr("sidebar.clearDates")}
        </button>
      )}
    </fieldset>
  );
}
