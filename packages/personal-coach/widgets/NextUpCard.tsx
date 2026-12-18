import { useId, useState } from "react";
import type { WebMenuTriggerProps } from "@polyth/web-sdk";
import { coachMove, type CoachMoveRequest } from "./coachTime.ts";
import type { FeedRow } from "./dayFeed.ts";
import { nb } from "./dayFeed.ts";
import { stepAmount } from "./planModel.ts";
import { runnable, runSource } from "./runModel.ts";
import { t, tn } from "./strings.ts";
import { EllipsisGlyph, PlayGlyph } from "./glyphs.tsx";
import { useRowActions, type DayCtx } from "./ThreadRow.tsx";

const CHIPS = 3;

/** The one thing to do next: its steps, Done (the screen's one filled button), the easy version and Later. */
export function NextUpCard({ row, ctx }: {
  row: FeedRow;
  ctx: DayCtx;
}) {
  const { Button, Menu, IconButton } = ctx.ui;
  const { entries, form } = useRowActions(row, ctx, "anytime");
  const [open, setOpen] = useState(false);
  const [checked, setChecked] = useState<ReadonlySet<number>>(new Set());
  const listId = useId();
  const steps = row.steps ?? [];
  // The minutes sit in the kicker; the meta line counts the steps.
  const meta = [steps.length ? tn("coach.next.metaSteps", steps.length) : ""].filter(Boolean);
  const kicker = row.time
    ? row.minutes ? t("coach.next.kickerMin", { time: nb(row.time), minutes: row.minutes }) : t("coach.next.kicker", { time: nb(row.time) })
    : row.minutes ? t("coach.next.kickerNoTimeMin", { minutes: row.minutes }) : t("coach.next.kickerNoTime");
  const isTask = row.kind === "task";
  const done = row.done;
  const runner = ctx.runner;
  const source = runSource(row);
  const canRun = !!source && runnable(source);
  const paused = runner && canRun ? runner.paused(row) : null;
  const easyLabel = row.easy ? t("coach.next.easy", { minutes: row.easy.minutes }) : "";
  const move = (request: CoachMoveRequest) => {
    const target = coachMove(ctx.timeZone, request, row.dueAt === undefined ? {} : { dueAt: row.dueAt });
    void ctx.client.move(row.id, target).then((result) => {
      if (!result.ok) ctx.say(t("coach.day.moveFailed"));
      else if (result.reminderCleared) ctx.say(t("coach.day.reminderCleared"));
    });
  };
  const finish = () => { if (runner) runner.finishNow(row, "done"); else ctx.ticks.tick(row, "timed", 0); };
  // With a run to start, Done and Later live in the menu; without one Done stays the filled button.
  const primaryIsDone = !(paused || (canRun && runner));
  const menu = [
    ...(primaryIsDone ? [] : [{ id: "done", label: t("coach.next.done"), disabled: done, onSelect: finish }]),
    ...(isTask ? [
      { id: "later", label: t("coach.day.laterToday"), disabled: done, onSelect: () => move("later") },
      { id: "tomorrow", label: t("coach.day.tomorrow"), disabled: done, onSelect: () => move("tomorrow") },
    ] : []),
    ...entries,
  ];
  return <article className="coach-thread-item coach-next" data-done={done || undefined} aria-label={row.title}>
    <span className="coach-thread-col" aria-hidden="true"><span className="coach-next-bead" /></span>
    <div className="coach-thread-body">
    <span className="coach-next-kicker">{kicker}</span>
    <strong className="coach-next-title">{row.title}</strong>
    {meta.length > 0 && <span className="coach-next-meta">{nb(meta.join(""))}</span>}
    {steps.length > 0 && <>
      <ul className="coach-next-chips" aria-label={t("coach.next.stepsAria")}>
        {steps.slice(0, CHIPS).map((step, index) => <li key={index}>{step.title}</li>)}
        {steps.length > CHIPS && <li>{t("coach.next.moreSteps", { n: steps.length - CHIPS })}</li>}
      </ul>
      <button type="button" className="coach-plan-link" aria-expanded={open} aria-controls={listId} onClick={() => setOpen(!open)}>
        {open ? t("coach.next.hideSteps") : t("coach.next.showSteps")}
      </button>
      {open && <ol id={listId} className="coach-next-steps">
        {steps.map((step, index) => <li key={index}>
          <label>
            <input
              type="checkbox" checked={checked.has(index)}
              aria-label={step.title}
              onChange={() => setChecked((cur) => { const next = new Set(cur); if (next.has(index)) next.delete(index); else next.add(index); return next; })}
            />
            <span>{step.title}</span>
            {stepAmount(step) && <span className="coach-plan-amount">{stepAmount(step)}</span>}
          </label>
          {step.cue && <em>{step.cue}</em>}
        </li>)}
      </ol>}
    </>}
    <div className="coach-next-actions">
      {paused
        ? <Button type="button" variant="primary" disabled={done} onClick={() => runner!.resume(row)}>
            <PlayGlyph size={16} />{t("coach.run.continue", { n: Math.min(paused.index + 1, steps.length || 1), total: steps.length || 1 })}
          </Button>
        : canRun && runner
          ? <>
              <Button type="button" variant="primary" disabled={done} onClick={() => runner.start(row, "full")}><PlayGlyph size={16} />{t("coach.run.start")}</Button>
              {row.easy && <Button type="button" variant="quiet" disabled={done} onClick={() => runner.start(row, "easy")}>{easyLabel}</Button>}
            </>
          : <>
              <Button type="button" variant="primary" disabled={done} onClick={finish}>{t("coach.next.done")}</Button>
              {row.easy && <Button type="button" variant="quiet" disabled={done} onClick={() => runner ? runner.finishNow(row, "easy") : ctx.ticks.tick(row, "timed", 0, { variant: "easy" })}>{easyLabel}</Button>}
            </>}
      <Menu label={row.title} title={row.title} entries={menu} align="end" phonePresentation="popover">
        {(trigger: WebMenuTriggerProps) => <IconButton {...trigger} icon={EllipsisGlyph} size="lg" variant="ghost" label={t("coach.day.moreOptions")} className="coach-next-more" />}
      </Menu>
    </div>
    {form}
    </div>
  </article>;
}
