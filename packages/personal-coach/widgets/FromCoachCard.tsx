import { useRef, useState, type KeyboardEvent } from "react";
import type { CoachOutreachCardDto } from "./api.ts";
import { CoachMark } from "./CoachCard.tsx";
import { CircleCheckGlyph, ClockGlyph, NotebookPenGlyph } from "./glyphs.tsx";
import { formatClockTime } from "./dayFeed.ts";
import type { DayCtx } from "./ThreadRow.tsx";
import { t } from "./strings.ts";

/**
 * What the coach wrote first today, as items of the thread: the morning
 * question (four options), the evening summary and its actions, the weekly
 * note and the after-skip and silence cards, with the same buttons the
 * notification carries. A press goes through the one server handler; once any
 * surface answered, the card shrinks to the outcome line until the day ends.
 */
export function FromCoachCard({ cards, ctx, friendlyError, reflection }: {
  cards: readonly CoachOutreachCardDto[];
  ctx: DayCtx;
  friendlyError(action: string, cause: unknown): string;
  /** The person's one line about today (`home.today.reflection`). */
  reflection?: { text: string; at: number } | undefined;
}) {
  const { Button } = ctx.ui;
  const [busy, setBusy] = useState<string | null>(null);
  // Answers given here, shown before the next refresh carries them.
  const [local, setLocal] = useState<Readonly<Record<string, string>>>({});
  if (cards.length === 0) return null;

  const press = (card: CoachOutreachCardDto, actionId: string) => {
    if (busy) return;
    setBusy(card.id);
    ctx.api.outreachAction(card.id, actionId).then((outcome) => {
      if (outcome.status === "stale") setLocal((now) => ({ ...now, [card.id]: outcome.message ?? t("coach.outreach.stale") }));
      else if (outcome.message) setLocal((now) => ({ ...now, [card.id]: outcome.message! }));
      else setLocal((now) => ({ ...now, [card.id]: "" }));
      // In the app a Start opens the run directly.
      if (outcome.open?.intent) ctx.openIntent?.(outcome.open.intent);
      void ctx.client.refresh();
    }).catch((cause) => {
      ctx.say(friendlyError(t("coach.reminders.saveFailed"), cause));
    }).finally(() => setBusy(null));
  };

  const eveningCard = cards.some((card) => card.kind === "evening");
  const kicker = (card: CoachOutreachCardDto) => {
    const time = formatClockTime(card.at, ctx.timeZone);
    return card.kind === "morning" ? t("coach.thread.morning", { time })
      : card.kind === "evening" ? t("coach.thread.evening", { time })
      : card.kind === "weekly" ? t("coach.thread.weekly", { time })
      : t("coach.today.fromCoach", { time });
  };
  return <>
    {cards.map((card) => {
      const line = local[card.id] ?? card.answered?.message;
      const answered = line !== undefined || card.answered !== undefined;
      // An answer with nothing to say (the run opened) leaves no card behind.
      if (answered && !line) return null;
      const moods = card.kind === "morning";
      const items = card.kind === "evening" && card.evening && card.evening.items.length > 0 ? card.evening : undefined;
      return <article key={card.id} className="coach-thread-item coach-from-card" data-kind={card.kind} data-answered={answered || undefined} aria-label={card.title}>
        <span className="coach-thread-col" aria-hidden="true"><CoachMark size={20} /></span>
        <div className="coach-thread-body">
          <span className="coach-from-kicker">{kicker(card)}</span>
          {answered
            ? <p className="coach-from-line" role="status">{line}</p>
            : <>
                {!items && <strong className="coach-from-title">{card.title}</strong>}
                {items
                  ? <>
                      <ul className="coach-evening" aria-label={t("coach.evening.itemsAria")}>
                        {items.items.map((item, index) => <li key={index} className="coach-evening-item" data-state={item.state}>
                          <span className="coach-evening-mark" aria-hidden="true">{item.state === "done" ? <CircleCheckGlyph size={20} /> : <ClockGlyph size={20} />}</span>
                          <span className="coach-evening-title">{item.title}</span>
                          {item.detail && <span className="coach-evening-detail">{item.detail}</span>}
                        </li>)}
                      </ul>
                      {items.leftCount > 0 && <p className="coach-evening-offer">{t("coach.moment.evening.offer")}</p>}
                    </>
                  : card.body && <span className="coach-from-body">{card.body}</span>}
                {moods
                  ? <MoodGroup label={card.title} actions={card.actions} busy={busy !== null} onPick={(actionId) => press(card, actionId)} />
                  : <div className="coach-from-actions">
                      {card.actions.map((action, index) => (
                        <Button
                          key={action.id} type="button" variant={index === 0 ? "primary" : "ghost"}
                          disabled={busy !== null} onClick={() => press(card, action.id)}
                        >{action.title}</Button>
                      ))}
                    </div>}
              </>}
        </div>
      </article>;
    })}
    {eveningCard && <DayLine ctx={ctx} saved={reflection?.text} friendlyError={friendlyError} />}
  </>;
}

/** The four moods as one radio group: a roving tab stop, arrows move, a press answers. */
function MoodGroup({ label, actions, busy, onPick }: { label: string; actions: CoachOutreachCardDto["actions"]; busy: boolean; onPick(actionId: string): void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const move = (event: KeyboardEvent, index: number) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    refs.current[(index + step + actions.length) % actions.length]?.focus();
  };
  return <div className="coach-moods" role="radiogroup" aria-label={label}>
    {actions.map((action, index) => (
      <button
        key={action.id} ref={(el) => { refs.current[index] = el; }} type="button" role="radio" className="coach-mood-chip"
        aria-checked={picked === action.id} tabIndex={index === 0 ? 0 : -1} disabled={busy}
        onKeyDown={(event) => move(event, index)} onClick={() => { setPicked(action.id); onPick(action.id); }}
      >{action.title}</button>
    ))}
  </div>;
}

const LINE_MAX = 280;

/** «Один рядок про день»: an underlined field that saves the person's line for today and shows it back. */
function DayLine({ ctx, saved, friendlyError }: { ctx: DayCtx; saved: string | undefined; friendlyError(action: string, cause: unknown): string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [kept, setKept] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const current = kept ?? saved ?? "";
  const value = draft ?? current;
  const dirty = value.trim() !== "" && value.trim() !== current;
  const save = () => {
    const text = value.trim();
    if (!text || text === current || busy || !ctx.api.saveDayLine) return;
    setBusy(true);
    ctx.api.saveDayLine(text).then((result) => {
      setKept(result.text ?? text); setDraft(null);
      void ctx.client.refresh();
    }).catch((cause) => ctx.say(friendlyError(t("coach.evening.line.failed"), cause))).finally(() => setBusy(false));
  };
  if (!ctx.api.saveDayLine) return null;
  const { Button } = ctx.ui;
  return <article className="coach-thread-item coach-dayline" aria-label={t("coach.evening.line.title")}>
    <span className="coach-thread-col" aria-hidden="true"><NotebookPenGlyph size={20} /></span>
    <div className="coach-thread-body">
      <label className="coach-from-kicker" htmlFor="coach-dayline-input">{t("coach.evening.line.title")}</label>
      <input
        id="coach-dayline-input" className="coach-dayline-input" type="text" value={value} maxLength={LINE_MAX}
        placeholder={t("coach.evening.line.placeholder")} disabled={busy}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); save(); } }}
      />
      <span className="coach-dayline-foot">
        {dirty
          ? <Button type="button" variant="quiet" disabled={busy} onClick={save}>{t("coach.evening.line.save")}</Button>
          : current !== "" && <span className="coach-from-line" role="status">{t("coach.evening.line.saved")}</span>}
      </span>
    </div>
  </article>;
}
