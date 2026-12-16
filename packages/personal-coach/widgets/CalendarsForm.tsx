// Which calendars the day is planned around. One block per source the server
// lists, with its accounts as checkable rows; each change saves at once and
// rolls back with a plain-words message. Calendars are read-only: nothing here
// writes to them. Account names are shown only to this person, as plain text.
import { useCallback, useEffect, useRef, useState } from "react";
import type { CoachCalendarOfferDto, CoachCalendarsDto, CoachCalendarDayDto } from "./api.ts";
import type { CoachJourneyApi } from "./journeyApi.ts";
import type { CoachUi } from "./parts.tsx";
import { CheckGlyph } from "./glyphs.tsx";
import { t } from "./strings.ts";

type Chosen = { sourceId: string; accountId: string };
const same = (a: Chosen, b: Chosen): boolean => a.sourceId === b.sourceId && a.accountId === b.accountId;

export interface CalendarsState {
  data: CoachCalendarsDto | null;
  failed: boolean;
  problem: string;
  /** Accounts the day could not read (their grant ran out or the source is down). */
  lost: readonly Chosen[];
  reload(): void;
  toggle(pick: Chosen): void;
  setAll(on: boolean): void;
}

/** One GET /calendars (+ one day read for the lost accounts) per open; saves are optimistic with rollback. */
export function useCalendars(
  api: Pick<CoachJourneyApi, "calendars" | "selectCalendars" | "calendarEvents">,
  friendlyError: (action: string, cause: unknown) => string,
  day: string | undefined,
  onSaved: () => void,
): CalendarsState {
  const [data, setData] = useState<CoachCalendarsDto | null>(null);
  const [failed, setFailed] = useState(false);
  const [problem, setProblem] = useState("");
  const [lost, setLost] = useState<readonly Chosen[]>([]);
  const current = useRef<CoachCalendarsDto | null>(null);
  current.current = data;
  const alive = useRef(true);
  const flight = useRef(false);
  const remembered = useRef<Chosen[]>([]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const readLost = useCallback(() => {
    api.calendarEvents(day).then((read: CoachCalendarDayDto) => { if (alive.current) setLost(read.unavailable ?? []); })
      .catch(() => { /* the list stays as it was */ });
  }, [api, day]);
  const reload = useCallback(() => {
    if (flight.current) return;
    flight.current = true;
    api.calendars()
      .then((next) => { if (alive.current) { setData(next); setFailed(false); readLost(); } })
      .catch(() => { if (alive.current && !current.current) setFailed(true); })
      .finally(() => { flight.current = false; });
  }, [api, readLost]);
  useEffect(() => { reload(); }, [reload]);

  const save = (next: Chosen[]) => {
    const before = current.current;
    if (!before) return;
    setProblem("");
    const optimistic = { ...before, selected: next.map((item) => ({ ...item })) };
    setData(optimistic);
    current.current = optimistic;
    api.selectCalendars(next)
      .then((saved) => { if (alive.current) { setData(saved); readLost(); } onSaved(); })
      .catch((cause) => {
        if (!alive.current) return;
        setData(before);
        setProblem(friendlyError(t("coach.calendars.saveFailed"), cause));
      });
  };
  const picks = (): Chosen[] => (current.current?.selected ?? []).map(({ sourceId, accountId }) => ({ sourceId, accountId }));
  const toggle = (pick: Chosen) => {
    const now = picks();
    save(now.some((item) => same(item, pick)) ? now.filter((item) => !same(item, pick)) : [...now, pick]);
  };
  const setAll = (on: boolean) => {
    if (!current.current) return;
    if (!on) { remembered.current = picks(); save([]); return; }
    const offered = current.current.available.flatMap((source) => source.accounts.map((account) => ({ sourceId: source.sourceId, accountId: account.id })));
    const back = remembered.current.filter((pick) => offered.some((item) => same(item, pick)));
    save(back.length ? back : offered);
  };
  return { data, failed, problem, lost, reload, toggle, setAll };
}

function Source({ source, state, ui, first, openProvider }: {
  source: CoachCalendarOfferDto;
  state: CalendarsState;
  ui: CoachUi;
  first: boolean;
  openProvider?: ((sourceId: string) => void) | undefined;
}) {
  const { Button } = ui;
  const chosen = state.data?.selected ?? [];
  const expired = state.lost.some((pick) => pick.sourceId === source.sourceId);
  const connected = source.accounts.length > 0;
  const status = source.unavailable ? t("coach.calendars.unreachable")
    : !connected ? t("coach.calendars.notConnected")
    : expired ? t("coach.calendars.signInAgain")
    : t("coach.calendars.connected");
  const warn = source.unavailable || expired;
  const gone = chosen.filter((pick) => pick.sourceId === source.sourceId && pick.missing);
  const action = source.unavailable
    ? <button type="button" className="coach-day-inlinebtn" onClick={state.reload}>{t("coach.workspace.retry")}</button>
    : !connected && openProvider
      ? <Button {...(first ? {} : { variant: "ghost" as const })} onClick={() => openProvider(source.sourceId)}>{t("coach.calendars.connect")}</Button>
      : expired && openProvider
        ? <button type="button" className="coach-day-inlinebtn" onClick={() => openProvider(source.sourceId)}>{t("coach.calendars.signIn")}</button>
        : null;
  return <section className="coach-cal-source" aria-label={source.label}>
    <div className="coach-cal-head">
      <div className="coach-cal-names">
        <span className="coach-cal-name">{source.label}</span>
        <span className="coach-cal-status" data-warn={warn || undefined}>{status}</span>
      </div>
      {action}
    </div>
    {!source.unavailable && source.accounts.map((account) => {
      const on = chosen.some((pick) => same(pick, { sourceId: source.sourceId, accountId: account.id }));
      return <button
        key={account.id}
        type="button"
        role="checkbox"
        aria-checked={on}
        className="coach-cal-account"
        onClick={() => state.toggle({ sourceId: source.sourceId, accountId: account.id })}
      >
        <span className="coach-cal-account-name">{account.label}</span>
        <span className="coach-cal-check" aria-hidden="true">{on && <CheckGlyph size={16} />}</span>
      </button>;
    })}
    {gone.map((pick) => <div key={pick.accountId} className="coach-cal-account coach-cal-gone">
      <span className="coach-cal-account-name">{t("coach.calendars.gone")}</span>
      <button type="button" className="coach-day-inlinebtn" onClick={() => state.toggle(pick)}>{t("coach.calendars.remove")}</button>
    </div>)}
  </section>;
}

export function CalendarsForm({ state, ui, openProvider }: {
  state: CalendarsState;
  ui: CoachUi;
  openProvider?: (sourceId: string) => void;
}) {
  const Switch = ui.Switch;
  const { data } = state;
  if (!data) {
    return <div className="coach-cal">
      {state.failed
        ? <p className="coach-rem-line" role="alert">
            {t("coach.calendars.loadFailed")}{" "}
            <button type="button" className="coach-day-inlinebtn" onClick={state.reload}>{t("coach.workspace.retry")}</button>
          </p>
        : <p className="coach-rem-line" role="status">{t("coach.settings.loading")}</p>}
    </div>;
  }
  const noneConnected = (source: CoachCalendarOfferDto) => !source.unavailable && source.accounts.length === 0;
  const firstEmpty = data.available.find(noneConnected)?.sourceId;
  const on = data.selected.length > 0;
  const hasAccounts = data.available.some((source) => source.accounts.length > 0);
  return <div className="coach-cal">
    {data.available.length === 0 && <p className="coach-rem-line">{t("coach.calendars.none")}</p>}
    {data.available.map((source) => (
      <Source key={source.sourceId} source={source} state={state} ui={ui} first={source.sourceId === firstEmpty} openProvider={openProvider} />
    ))}
    {hasAccounts && <div className="coach-rem-master coach-cal-show">
      <div className="coach-rem-master-text">
        <span id="coach-cal-show" className="coach-rem-title">{t("coach.calendars.show")}</span>
        <span className="coach-rem-hint">{t("coach.calendars.showHint")}</span>
      </div>
      {Switch && <Switch checked={on} labelledBy="coach-cal-show" onChange={(next: boolean) => state.setAll(next)} />}
    </div>}
    {state.problem && <p className="coach-rem-line" role="alert">{state.problem}</p>}
  </div>;
}

/** The sheet's body: loads when it opens, not before. */
export function CalendarsPanel({ api, ui, friendlyError, day, onSaved, openProvider }: {
  api: Pick<CoachJourneyApi, "calendars" | "selectCalendars" | "calendarEvents">;
  ui: CoachUi;
  friendlyError(action: string, cause: unknown): string;
  day: string | undefined;
  onSaved(): void;
  openProvider?: (sourceId: string) => void;
}) {
  const state = useCalendars(api, friendlyError, day, onSaved);
  return <CalendarsForm state={state} ui={ui} {...(openProvider ? { openProvider } : {})} />;
}
