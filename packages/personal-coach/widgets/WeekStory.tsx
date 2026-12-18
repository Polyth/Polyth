import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { CoachApi, CoachWeekCardDto, CoachWeekDto } from "./api.ts";
import { CoachMark } from "./CoachCard.tsx";
import { dayMonth, weekdayName, weekRange } from "./pathModel.ts";
import { formatValue } from "./planModel.ts";
import type { CoachUiProps } from "./parts.tsx";
import { DayDots, deltaText } from "./weekParts.tsx";
import { t } from "./strings.ts";

type Card = CoachWeekCardDto;

function Sparkline({ series }: { series: { value: number }[] }) {
  if (series.length < 2) return null;
  const lo = Math.min(...series.map((p) => p.value));
  const hi = Math.max(...series.map((p) => p.value));
  const x = (i: number) => 4 + (i / (series.length - 1)) * 312;
  const y = (v: number) => 6 + (1 - (v - lo) / (hi - lo || 1)) * 60;
  const line = series.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join("");
  return <svg className="coach-story-spark" viewBox="0 0 320 72" aria-hidden="true" focusable="false">
    <path className="coach-path-area" d={`${line}L316,72L4,72Z`} />
    <path className="coach-path-line" d={line} />
    <circle className="coach-path-now" cx={x(series.length - 1)} cy={y(series[series.length - 1]!.value)} r="4.5" />
  </svg>;
}

function CardBody({ card }: { card: Card }) {
  switch (card.id) {
    case "days": return <>
      <span className="coach-story-kicker">{t("coach.story.days")}</span>
      <p className="coach-story-huge">{card.practiceDays}<small> {t("coach.story.of", { n: card.plannedDays })}</small></p>
      <p className="coach-story-sub">{t("coach.story.daysSub")}</p>
      <DayDots days={card.days} size="lg" />
      {card.phrase && <p className="coach-story-say">{card.phrase}</p>}
    </>;
    case "goal": {
      const delta = deltaText({ unit: card.unit, delta: card.delta });
      return <>
        <span className="coach-story-kicker">{t("coach.story.goal", { title: card.title })}</span>
        <p className="coach-story-huge">{delta ?? t("coach.story.noChange")}</p>
        <p className="coach-story-sub">{card.label}{card.start !== null && card.end !== null ? ` · ${formatValue(card.start)} → ${formatValue(card.end)}` : ""}</p>
        <Sparkline series={card.series} />
        <p className="coach-story-say">{t("coach.story.goalTarget", { target: formatValue(card.target, card.unit) })}</p>
      </>;
    }
    case "best": return <>
      <span className="coach-story-kicker">{t("coach.story.best")}</span>
      {card.day
        ? <p className="coach-story-huge coach-story-huge--word">{weekdayName(new Date(`${card.day.dateKey}T12:00:00Z`).getUTCDay())}</p>
        : null}
      {card.day && <p className="coach-story-sub">{dayMonth(card.day.dateKey)} · {t("coach.story.bestDone", { n: card.day.done })}</p>}
      {card.practice && <p className="coach-story-say">{t("coach.story.bestPractice", { title: card.practice.title, n: card.practice.doneDays })}</p>}
    </>;
    case "observation": return <>
      <span className="coach-story-kicker">{t("coach.story.noticed")}</span>
      <p className="coach-story-say coach-story-say--lead">{card.text}</p>
    </>;
    case "focus": {
      const first = card.proposals[0];
      return <>
        <span className="coach-story-kicker">{t("coach.story.next")}</span>
        <p className="coach-story-say coach-story-say--title">{first ? first.summary : t("coach.story.noFocus")}</p>
        {first?.reason && <p className="coach-story-sub coach-story-sub--body">{first.reason}</p>}
        {card.proposals.length > 0 && <ul className="coach-story-sum">
          {card.proposals.map((p) => <li key={p.id} data-status={p.status ?? "pending"}>
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M5 12l5 5 9-10" /></svg>
            <span>{p.summary}</span>
          </li>)}
        </ul>}
      </>;
    }
  }
}

/**
 * The week as a story: full screen, one card at a time (the server's cards), segments on top.
 * Right side / → next, left side / ← back, Esc / X / a swipe down closes. The last card offers
 * the focus proposals: Accept (once), Change (they open in Path) and Discuss with the coach.
 */
export function WeekStory({ api, ui, weekId, onClose, onChange, onDiscuss }: {
  api: CoachApi;
  ui: CoachUiProps["ui"];
  weekId: string;
  onClose(): void;
  /** Opens the week's proposals for editing (the Path). */
  onChange(): void;
  /** Opens the conversation the discussion started in. */
  onDiscuss(sessionId: string): void;
}) {
  const [week, setWeek] = useState<CoachWeekDto | null>(null);
  const [failed, setFailed] = useState(false);
  const [index, setIndex] = useState(0);
  const [dir, setDir] = useState<"next" | "back">("next");
  const [outcome, setOutcome] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState<"" | "accept" | "discuss">("");
  const root = useRef<HTMLDivElement | null>(null);
  const sending = useRef(false);
  const swipe = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    let live = true;
    setFailed(false);
    void (api.week ? api.week(weekId) : Promise.reject(new Error("no weeks")))
      .then((next) => { if (live) { setWeek(next); setAccepted(next.acceptedAt !== undefined); if (next.acceptedAt !== undefined) setOutcome(t("coach.story.acceptedAlready")); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [api, weekId]);
  useEffect(() => { root.current?.focus(); }, [week]);

  const count = week?.cards.length ?? 0;
  const go = useCallback((delta: 1 | -1) => {
    setIndex((i) => {
      const next = Math.min(Math.max(i + delta, 0), Math.max(count - 1, 0));
      if (next !== i) setDir(delta === 1 ? "next" : "back");
      return next;
    });
  }, [count]);

  const accept = async () => {
    if (sending.current || accepted) return;
    sending.current = true; setBusy("accept"); setOutcome("");
    try {
      const result = await api.acceptWeek!(weekId);
      setAccepted(true);
      setOutcome(result.accepted.length > 0 ? t("coach.story.acceptedN", { n: result.accepted.length }) : t("coach.story.acceptedNone"));
    } catch { setOutcome(t("coach.story.acceptFailed")); } finally { sending.current = false; setBusy(""); }
  };
  const discuss = async () => {
    if (busy === "discuss") return;
    setBusy("discuss"); setOutcome("");
    try {
      const reply = await api.discussWeek!(weekId);
      onDiscuss(reply.sessionId);
    } catch { setOutcome(t("coach.story.discussFailed")); setBusy(""); }
  };

  const onKey = (event: React.KeyboardEvent) => {
    if (event.key === "Tab" && root.current) {
      // Focus stays inside the story: Tab wraps from the last control to the first and back.
      const nodes = [...root.current.querySelectorAll<HTMLElement>("button:not([disabled]), [href], input, [tabindex]:not([tabindex='-1'])")];
      const first = nodes[0];
      const lastNode = nodes[nodes.length - 1];
      const active = document.activeElement;
      if (!first || !lastNode) { event.preventDefault(); root.current.focus(); }
      else if (event.shiftKey && (active === first || active === root.current)) { event.preventDefault(); lastNode.focus(); }
      else if (!event.shiftKey && active === lastNode) { event.preventDefault(); first.focus(); }
    } else if (event.key === "Escape") { event.preventDefault(); onClose(); }
    else if (event.key === "ArrowRight") { event.preventDefault(); go(1); }
    else if (event.key === "ArrowLeft") { event.preventDefault(); go(-1); }
  };
  const down = (event: ReactPointerEvent) => { swipe.current = { x: event.clientX, y: event.clientY }; };
  const up = (event: ReactPointerEvent) => {
    const start = swipe.current; swipe.current = null;
    if (!start) return;
    const dy = event.clientY - start.y;
    if (dy > 90 && dy > Math.abs(event.clientX - start.x) * 1.5) onClose();
  };

  const card = week?.cards[index];
  const last = !!week && index === count - 1;
  const focus = card?.id === "focus" ? card : undefined;
  const pending = focus ? focus.proposals.filter((p) => (p.status ?? "pending") === "pending").length : 0;
  const { Button } = ui;
  return <div
    ref={root} className="coach-story" role="dialog" aria-modal="true" aria-label={week ? t("coach.story.label", { range: weekRange(week.from, week.to) }) : t("coach.story.loading")}
    tabIndex={-1} onKeyDown={onKey} onPointerDown={down} onPointerUp={up} onPointerCancel={() => { swipe.current = null; }}
  >
    <div className="coach-story-segs" aria-hidden="true">
      {Array.from({ length: week ? count : 5 }, (_, i) => <i key={i} data-on={week && i <= index ? "" : undefined} />)}
    </div>
    <div className="coach-story-top">
      <span className="coach-story-who"><CoachMark size={16} />{week ? weekRange(week.from, week.to) : ""}</span>
      <button type="button" className="coach-story-x" aria-label={t("coach.story.close")} onClick={onClose}>
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </div>
    {failed && <div className="coach-story-body"><p className="coach-story-say" role="alert">{t("coach.week.loadFailed")}</p></div>}
    {!failed && !week && <div className="coach-story-body" aria-busy="true"><p className="coach-story-sub" role="status">{t("coach.day.loading")}</p></div>}
    {week && <p className="coach-story-pos" role="status" aria-live="polite">{t("coach.story.position", { n: index + 1, total: count })}</p>}
    {card && <div className="coach-story-body" key={index} data-dir={dir}><CardBody card={card} /></div>}
    {week && <>
      <button type="button" className="coach-story-tap coach-story-tap--back" aria-label={t("coach.story.back")} disabled={index === 0} onClick={() => go(-1)} />
      <button type="button" className="coach-story-tap coach-story-tap--next" aria-label={t("coach.story.next2")} disabled={last} onClick={() => go(1)} />
    </>}
    {last && focus && <div className="coach-story-foot">
      {outcome && <p className="coach-story-outcome" role="status">{outcome}</p>}
      {pending > 0 && !accepted && <Button type="button" variant="primary" busy={busy === "accept"} disabled={busy !== ""} onClick={() => void accept()}>{t("coach.story.accept")}</Button>}
      {focus.proposals.length > 0 && <Button type="button" variant="quiet" disabled={busy !== ""} onClick={onChange}>{t("coach.story.change")}</Button>}
      <Button type="button" variant="ghost" busy={busy === "discuss"} disabled={busy !== ""} onClick={() => void discuss()}>{t("coach.story.discuss")}</Button>
    </div>}
    {week && !last && <p className="coach-story-hint" aria-hidden="true">{t("coach.story.hint")}</p>}
  </div>;
}
