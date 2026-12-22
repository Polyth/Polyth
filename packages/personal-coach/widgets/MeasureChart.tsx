import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { dayOf, standingLabels, type StandingLabels } from "@polyth/standing-chat";
import { StandingLink, useStandingOptional } from "@polyth/standing-chat/widgets";
import { chartLayout, measured, nearest, type ChartLabel } from "./measureModel.ts";
import type { MeasureChartProps } from "./pages.ts";
import { currentLocale, t } from "./strings.ts";

interface Room { width: number; height: number; text: number; small: number; family: string }
const FIRST: Room = { width: 360, height: 136, text: 14.7, small: 12, family: "sans-serif" };

/** The drawing's own room and text sizes, also after the reader has changed them. */
function useRoom(plot: RefObject<HTMLDivElement | null>): Room {
  const [room, setRoom] = useState(FIRST);
  useLayoutEffect(() => {
    const element = plot.current;
    if (!element) return;
    const read = (): void => {
      const ruler = element.querySelector("svg text");
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const next: Room = {
        width: box.width || FIRST.width, height: box.height || FIRST.height,
        text: parseFloat(style.fontSize) || FIRST.text, small: parseFloat(ruler ? getComputedStyle(ruler).fontSize : "") || FIRST.small,
        family: style.fontFamily || FIRST.family,
      };
      setRoom((now) => ((Object.keys(next) as Array<keyof Room>).some((key) => now[key] !== next[key]) ? next : now));
    };
    read();
    // The plot is as tall as nine lines of its text, so a new text size is a new height.
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, [plot]);
  return room;
}

let pen: CanvasRenderingContext2D | null | undefined;
function widthOf(text: string, size: number, family: string): number {
  if (pen === undefined) try { pen = document.createElement("canvas").getContext("2d"); } catch { pen = null; }
  if (!pen?.measureText) return text.length * size * 0.58;
  // Values are set heavier than dates; the heavier width is safe for both.
  pen.font = `600 ${size}px ${family}`;
  return pen.measureText(text).width;
}

export function useLabels(): StandingLabels {
  const context = useStandingOptional();
  if (context) return context.labels;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return standingLabels(currentLocale(), zone, dayOf(Date.now(), zone));
}

const Word = ({ of, className }: { of: ChartLabel | null; className?: string }) =>
  of && <text className={className} x={of.x} y={of.y} textAnchor={of.anchor}>{of.text}</text>;

export function MeasureChart({ points, unit, target, until, ahead, summary, onDay }: MeasureChartProps): ReactNode {
  const labels = useLabels();
  const plot = useRef<HTMLDivElement>(null);
  const room = useRoom(plot);
  const [picked, setPicked] = useState<string | null>(null);
  const layout = useMemo(() => chartLayout({
    points, target, until, ahead, width: room.width, height: room.height, text: room.text, small: room.small,
    measure: (text, size) => widthOf(text, size, room.family), value: (value) => measured(value, unit),
    goal: target === undefined ? undefined : t("coach.measure.goal", { value: measured(target, unit) }),
    date: labels.date, month: (month) => labels.within({ unit: "month", start: `${month}-01`, end: `${month}-01` }),
  }), [points, target, until, ahead, unit, room, labels]);
  if (!layout) return null;

  const count = layout.points.length;
  const at = layout.points.findIndex((point) => point.day === picked);
  const spot = at < 0 ? null : layout.points[at]!;
  const pick = (index: number): void => setPicked(layout.points[index]!.day);
  const pickAt = (event: PointerEvent<HTMLDivElement>): void => pick(nearest(layout.points, event.clientX - event.currentTarget.getBoundingClientRect().left));
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const from = at < 0 ? count - 1 : at;
    const to = event.key === "ArrowRight" || event.key === "ArrowUp" ? from + 1 : event.key === "ArrowLeft" || event.key === "ArrowDown" ? from - 1
      : event.key === "Home" ? 0 : event.key === "End" ? count - 1 : null;
    if (to === null) return;
    event.preventDefault();
    const next = Math.min(count - 1, Math.max(0, to));
    pick(next);
    event.currentTarget.querySelectorAll("button")[next]?.focus();
  };
  const said = (point: { day: string; value: number }): string => t("coach.measure.day", { day: labels.date(point.day), value: measured(point.value, unit) });

  return (
    <div className="coach-chart">
      {/* Its line is kept while nothing is picked, so that picking moves nothing. */}
      <p className="coach-chart-day" aria-live="polite">
        {spot && (onDay ? <StandingLink onClick={() => onDay(spot.day)}>{said(spot)}</StandingLink> : said(spot))}
      </p>
      <div
        ref={plot} className="coach-chart-plot" onKeyDown={onKeyDown} onPointerDown={pickAt}
        onPointerMove={(event) => { if (event.pointerType === "mouse" || event.buttons) pickAt(event); }}
      >
        <svg width={room.width} height={room.height} role="img" aria-label={summary}>
          {layout.goalY !== null && <line className="coach-chart-goal" x1={0} x2={room.width} y1={layout.goalY} y2={layout.goalY} />}
          {layout.ahead && <path className="coach-chart-ahead" d={layout.ahead} />}
          <path className="coach-chart-line" d={layout.line} />
          {layout.points.map((point, index) => (layout.dots || index === count - 1) && (
            <circle key={point.day} className="coach-chart-dot" data-last={index === count - 1 || undefined} cx={point.x} cy={point.y} r={index === count - 1 ? 5 : 2.5} />
          ))}
          {spot && <circle className="coach-chart-picked" cx={spot.x} cy={spot.y} r={6} />}
          {layout.dates.map((label) => <Word key={label.text} of={label} />)}
          <Word of={layout.goal} />
          <Word of={layout.first} className="coach-chart-value" />
          <Word of={layout.last} className="coach-chart-value coach-chart-now" />
        </svg>
        <div className="coach-chart-days" role="group" aria-label={t("coach.measure.days")}>
          {layout.points.map((point, index) => (
            <button
              key={point.day} type="button" tabIndex={index === (at < 0 ? count - 1 : at) ? 0 : -1} style={{ left: point.x, top: point.y }}
              aria-label={onDay ? t("coach.measure.dayOpen", { said: said(point) }) : said(point)}
              onFocus={() => pick(index)} onClick={() => { pick(index); onDay?.(point.day); }}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
