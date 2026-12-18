import { useId, useState, type ReactNode } from "react";
import type { CoachHomeDto, CoachPathDto, CoachProposalDto } from "./api.ts";
import { CoachHero, WeekStrip } from "./CoachCard.tsx";
import { GoalLine, TodayAside, primaryMeasured } from "./GoalLine.tsx";
import { FromCoachCard } from "./FromCoachCard.tsx";
import { focalOf, type DayFeed } from "./dayFeed.ts";
import { NextUpCard } from "./NextUpCard.tsx";
import ProposalCard from "./ProposalCard.tsx";
import { ChevronDownGlyph, ChevronRightGlyph } from "./glyphs.tsx";
import { QuietAdd } from "./QuietAdd.tsx";
import { t } from "./strings.ts";
import { ThreadRow, type DayCtx, type RowSection } from "./ThreadRow.tsx";

/** `skip` leaves one row out (it is the Next-up card) without shifting the others' indexes. */
function Rows({ rows, ctx, section, skip }: { rows: DayFeed["timed"]; ctx: DayCtx; section: RowSection; skip?: string | null }) {
  return <>{rows.map((row, index) => row.key === skip ? null : <ThreadRow key={row.key} row={row} ctx={ctx} section={section} index={index} />)}</>;
}

function Fold({ label, open, onToggle, id }: { label: string; open: boolean; onToggle(): void; id: string }) {
  return <button type="button" className="coach-day-row coach-day-add" aria-expanded={open} aria-controls={id} onClick={onToggle}>
    <span className="coach-day-mark" aria-hidden="true"><span className="coach-day-glyph coach-day-ink">
      {open ? <ChevronDownGlyph size={16} /> : <ChevronRightGlyph size={16} />}
    </span></span>
    <span className="coach-day-title">{label}</span>
  </button>;
}

/** `Add a task`: a quiet row that opens one inline field and creates for today. */
function AddRow({ ctx, friendlyError }: { ctx: DayCtx; friendlyError(action: string, cause: unknown): string }) {
  return <QuietAdd
    ui={ctx.ui}
    friendlyError={friendlyError}
    row={t("coach.day.addTask")}
    placeholder={t("coach.today.addPlaceholder")}
    submitLabel={t("coach.today.add")}
    failLabel={t("coach.error.addAction")}
    create={(title) => ctx.api.createCommitment({ title, plannedFor: Date.now() })}
    after={() => ctx.client.refresh()}
  />;
}

const Cap = ({ children, dim = false }: { children: ReactNode; dim?: boolean }) =>
  <h3 className={`coach-day-cap${dim ? " coach-day-cap--dim" : ""}`}>{children}</h3>;

/**
 * The day (SPEC "Day order"): earlier days, today's caption, timed rows with
 * events, anytime, add, done, upcoming, check-in. The page and the side pane
 * render this one list; `variant` only drops what a pane has no room for.
 */
export function TodayFeed({ ctx, home, feed, variant, friendlyError, onStarter, startersBusy = false, onOpenSheet, proposals = [], path, onOpenPath, celebrate }: {
  ctx: DayCtx;
  home: CoachHomeDto;
  feed: DayFeed;
  variant: "page" | "side";
  friendlyError(action: string, cause: unknown): string;
  /** Send a starter sentence to the coach (page only). */
  onStarter?: (text: string) => void;
  /** A starter is being sent: the starters are inert. */
  startersBusy?: boolean;
  /** The first-run line opens the reminders or the calendars sheet. */
  onOpenSheet?: (which: "reminders" | "calendars") => void;
  /** Pending suggestions (page): compact cards under the Next-up card. */
  proposals?: readonly CoachProposalDto[];
  /** The goal path for the wide aside's chart and regularity. */
  path?: CoachPathDto | null;
  /** The goal line and the aside open the Path tab. */
  onOpenPath?: () => void;
  /** The ring just closed / the milestone just crossed (`useCelebrations`). */
  celebrate?: { ring: boolean; mark: number | null };
}) {
  const [doneOpen, setDoneOpen] = useState(false);
  const [upOpen, setUpOpen] = useState(false);
  const doneId = useId();
  const upId = useId();
  const more = Math.max(0, home.today.total - home.today.actions.length);

  if (feed.firstRun && variant === "page" && onStarter) {
    return <div className="coach-day coach-day--first">
      <Cap>{t("coach.workspace.title")}</Cap>
      <p className="coach-day-greet">{t("coach.day.firstRunLine")}</p>
      <div className="coach-day-starters" aria-busy={startersBusy || undefined}>
        {(["coach.day.starterPlan", "coach.day.starterGoal", "coach.day.starterHabit"] as const).map((key) => (
          <button key={key} type="button" className="coach-day-start" disabled={startersBusy} aria-busy={startersBusy || undefined} onClick={() => onStarter(t(key))}>{t(key)}</button>
        ))}
      </div>
      <AddRow ctx={ctx} friendlyError={friendlyError} />
      {onOpenSheet && <p className="coach-day-optional">
        <span>{t("coach.day.optional")}</span>
        <button type="button" className="coach-day-inlinebtn" onClick={() => onOpenSheet("reminders")}>{t("coach.day.optionalReminders")}</button>
        <span aria-hidden="true">·</span>
        <button type="button" className="coach-day-inlinebtn" onClick={() => onOpenSheet("calendars")}>{t("coach.day.optionalCalendar")}</button>
      </p>}
    </div>;
  }

  const page = variant === "page";
  const focal = page ? focalOf(feed) : null;
  const skip = focal?.row.key ?? null;
  const list = <div className="coach-day">
    {feed.earlier.length > 0 && <>
      <Cap>{t("coach.day.earlier", { count: feed.earlier.length })}</Cap>
      <Rows rows={feed.earlier} ctx={ctx} section="earlier" />
    </>}
    <Cap>{feed.count.total === 0 ? t("coach.tab.today") : t("coach.day.todayCount", { done: feed.count.done, total: feed.count.total })}</Cap>
    {feed.overloaded && <p className="coach-day-line">
      {t("coach.day.overloaded")}{" "}
      {ctx.ask && <button type="button" className="coach-day-inlinebtn" onClick={() => ctx.ask?.(t("coach.day.overloadedPrompt"))}>{t("coach.day.overloadedAction")}</button>}
    </p>}
    {!page && feed.emptyDay && <>
      <p className="coach-day-line">{t("coach.day.nothingPlanned")}</p>
      {onStarter && <button type="button" className="coach-day-start" disabled={startersBusy} aria-busy={startersBusy || undefined} onClick={() => onStarter(t("coach.day.starterPlan"))}>{t("coach.day.planWithCoach")}</button>}
    </>}
    {!page && feed.allDone && <p className="coach-day-line">{t("coach.day.allDone")}</p>}
    <Rows rows={feed.timed} ctx={ctx} section="timed" skip={skip} />
    {feed.anytime.some((r) => r.key !== skip) && <>
      <Cap dim>{t("coach.day.anytime")}</Cap>
      <Rows rows={feed.anytime} ctx={ctx} section="anytime" skip={skip} />
    </>}
    {more > 0 && <p className="coach-day-line">{t("coach.today.moreCount", { count: more })}</p>}
    <AddRow ctx={ctx} friendlyError={friendlyError} />
    {feed.done.length > 0 && <>
      <Fold id={doneId} label={t("coach.day.done", { count: feed.done.length })} open={doneOpen} onToggle={() => setDoneOpen(!doneOpen)} />
      {doneOpen && <div id={doneId}><Rows rows={feed.done} ctx={ctx} section="done" /></div>}
    </>}
    {feed.upcoming.length > 0 && <>
      <Fold id={upId} label={t("coach.day.upcoming", { count: home.upcoming.total > feed.upcoming.length ? home.upcoming.total : feed.upcoming.length })} open={upOpen} onToggle={() => setUpOpen(!upOpen)} />
      {upOpen && <div id={upId}><Rows rows={feed.upcoming} ctx={ctx} section="upcoming" /></div>}
    </>}
  </div>;
  if (!page) return list;
  const easy = (row: NonNullable<typeof focal>) => ctx.ticks.tick(row.row, row.section, row.index, { variant: "easy" });
  const goal = primaryMeasured(home.activeGoals);
  const strip = home.weekAhead?.length ? home.weekAhead : home.week;
  return <div className="coach-today">
    <div className="coach-today-main">
      <CoachHero
        home={home} feed={feed} timeZone={ctx.timeZone} celebrating={celebrate?.ring === true}
        onEasy={() => { if (focal) easy(focal); }}
        {...(onStarter ? { onPlan: () => onStarter(t("coach.day.starterPlan")) } : {})}
      />
      {goal && <GoalLine goal={goal} mark={celebrate?.mark ?? null} onOpen={() => onOpenPath?.()} />}
      {strip && strip.length > 0 && <div className="coach-today-week"><WeekStrip week={strip} {...(home.weekAhead?.length ? { today: home.date } : {})} /></div>}
      {((home.fromCoach?.length ?? 0) > 0 || focal) && <div className="coach-thread">
        <FromCoachCard cards={home.fromCoach ?? []} ctx={ctx} friendlyError={friendlyError} reflection={home.today.reflection} />
        {focal && <NextUpCard row={focal.row} ctx={ctx} />}
      </div>}
      {proposals.length > 0 && <section className="coach-today-proposals" aria-label={t("coach.today.suggestions")}>
        {proposals.map((p) => (
          <ProposalCard key={p.id} proposalId={p.id} api={ctx.api} client={ctx.client} ui={ctx.ui} friendlyError={friendlyError}
            {...(ctx.ask ? { ask: ctx.ask } : {})} />
        ))}
      </section>}
      {list}
    </div>
    <TodayAside goal={goal} path={path ?? null} week={home.week} weekAhead={home.weekAhead} today={home.date} timeZone={ctx.timeZone} onOpen={() => onOpenPath?.()} />
  </div>;
}
