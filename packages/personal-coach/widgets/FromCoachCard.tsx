import { useState } from "react";
import type { CoachOutreachCardDto } from "./api.ts";
import { formatClockTime } from "./dayFeed.ts";
import type { DayCtx } from "./ThreadRow.tsx";
import { t } from "./strings.ts";

/**
 * «Від коуча»: what the coach wrote first today, with the same buttons the
 * notification carries. A press goes through the one server handler; once any
 * surface answered, the card shrinks to the outcome line until the day ends.
 */
export function FromCoachCard({ cards, ctx, friendlyError }: {
  cards: readonly CoachOutreachCardDto[];
  ctx: DayCtx;
  friendlyError(action: string, cause: unknown): string;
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

  return <section className="coach-from" aria-label={t("coach.workspace.title")}>
    {cards.map((card) => {
      const line = local[card.id] ?? card.answered?.message;
      const answered = line !== undefined || card.answered !== undefined;
      // An answer with nothing to say (the run opened) leaves no card behind.
      if (answered && !line) return null;
      return <article key={card.id} className="coach-from-card" data-answered={answered || undefined} aria-label={card.title}>
        <span className="coach-from-kicker">{t("coach.today.fromCoach", { time: formatClockTime(card.at, ctx.timeZone) })}</span>
        {answered
          ? <p className="coach-from-line" role="status">{line}</p>
          : <>
              <strong className="coach-from-title">{card.title}</strong>
              <span className="coach-from-body">{card.body}</span>
              <div className="coach-from-actions">
                {card.actions.map((action, index) => (
                  <Button
                    key={action.id} type="button" variant={index === 0 ? "primary" : "ghost"}
                    disabled={busy !== null} onClick={() => press(card, action.id)}
                  >{action.title}</Button>
                ))}
              </div>
            </>}
      </article>;
    })}
  </section>;
}
