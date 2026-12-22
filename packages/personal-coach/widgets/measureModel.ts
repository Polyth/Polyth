// Where everything of a measure's chart stands: pure geometry over real days.
// The component supplies its own width and the size of its text, so words are
// never scaled and a label that would cover another one is moved or left out.
import { daysBetween, endOfMonth, monthOf, shiftMonth } from "@polyth/standing-chat";
import { formatNumber } from "./runModel.ts";
import { currentLocale } from "./strings.ts";
import { unitFor } from "./units.ts";

const NBSP = "\u00a0";

/** "6,5 км": a number never parts from its unit. */
export function measured(value: number, unit?: string): string {
  const locale = currentLocale();
  const word = unitFor(unit, value, locale);
  const number = formatNumber(value, locale).replace(/^-/, "\u2212");
  return word ? `${number}${NBSP}${word}` : number;
}

export interface ChartPoint { day: string; value: number }
export interface Spot { x: number; y: number }
export interface ChartLabel extends Spot { text: string; anchor: "start" | "middle" | "end" }
interface Box { left: number; right: number; top: number; bottom: number }

export interface ChartInput {
  points: readonly ChartPoint[];
  target?: number;
  until?: string;
  ahead?: ChartPoint;
  width: number;
  height: number;
  /** Text sizes in px: the values, and the dates with the goal's name. */
  text: number;
  small: number;
  /** Width of a text in px, at one of the two sizes. */
  measure(text: string, size: number): number;
  value(value: number): string;
  /** The goal's name: "ціль 10 км". */
  goal?: string;
  date(day: string): string;
  month(month: string): string;
}

export interface ChartLayout {
  points: Array<ChartPoint & Spot>;
  line: string;
  ahead: string | null;
  goalY: number | null;
  first: ChartLabel | null;
  last: ChartLabel;
  goal: ChartLabel | null;
  dates: ChartLabel[];
  /** The days are far enough apart to be seen one by one. */
  dots: boolean;
}

/** One result a day: the one written last is the day's. */
export function byDay(points: readonly ChartPoint[]): ChartPoint[] {
  const days = new Map<string, ChartPoint>();
  for (const point of points) days.set(point.day, point);
  return [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

const crosses = (a: Box, b: Box): boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** Whether a line runs through a box, looked at every few pixels. */
function under(box: Box, line: readonly Spot[]): boolean {
  for (let i = 0; i + 1 < line.length; i += 1) {
    const a = line[i]!;
    const b = line[i + 1]!;
    const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 3));
    for (let k = 0; k <= steps; k += 1) {
      const x = a.x + ((b.x - a.x) * k) / steps;
      const y = a.y + ((b.y - a.y) * k) / steps;
      if (x > box.left && x < box.right && y > box.top && y < box.bottom) return true;
    }
  }
  return false;
}

const boxOf = (label: ChartLabel, width: number, size: number): Box => {
  const left = label.x - (label.anchor === "start" ? 0 : label.anchor === "end" ? width : width / 2);
  return { left, right: left + width, top: label.y - size * 0.85, bottom: label.y + size * 0.3 };
};

const round = (value: number): number => Math.round(value * 10) / 10;

export function chartLayout(input: ChartInput): ChartLayout | null {
  const { width, text, small, measure } = input;
  const points = byDay(input.points);
  if (!points.length || width <= 0) return null;
  const axis = small * 1.9;
  const pad = 6;
  // Room for a value above the highest point and below the lowest.
  const top = text * 1.15 + 10;
  const bottom = input.height - axis - text * 1.15 - 9;

  const start = points[0]!.day;
  const lastPoint = points[points.length - 1]!;
  let end = input.until && input.until > lastPoint.day ? input.until : lastPoint.day;
  if (!input.until && input.ahead && input.ahead.day > end) end = input.ahead.day;
  const span = daysBetween(start, end);
  const x = (day: string): number => (span ? pad + (daysBetween(start, day) / span) * (width - 2 * pad) : width / 2);

  // A dotted way past the end of the axis stops where the axis does.
  let ahead = input.ahead && input.ahead.day > lastPoint.day ? input.ahead : undefined;
  if (ahead && ahead.day > end) {
    const share = daysBetween(lastPoint.day, end) / daysBetween(lastPoint.day, ahead.day);
    ahead = share > 0 ? { day: end, value: lastPoint.value + (ahead.value - lastPoint.value) * share } : undefined;
  }
  const values = [...points.map((point) => point.value), ...(input.target === undefined ? [] : [input.target]), ...(ahead ? [ahead.value] : [])];
  const low = Math.min(...values);
  const high = Math.max(...values);
  const y = (value: number): number => (high === low ? (top + bottom) / 2 : top + ((high - value) / (high - low)) * (bottom - top));

  const spots = points.map((point) => ({ ...point, x: round(x(point.day)), y: round(y(point.value)) }));
  const lastSpot = spots[spots.length - 1]!;
  const firstSpot = spots[0]!;
  const path = (line: readonly Spot[]): string => line.map((spot, i) => `${i ? "L" : "M"}${spot.x} ${spot.y}`).join("");
  const aheadLine = ahead ? [lastSpot, { x: round(x(ahead.day)), y: round(y(ahead.value)) }] : null;
  const goalY = input.target === undefined ? null : round(y(input.target));

  // --- words: the last value matters most, then the goal, then the first one ---
  const taken: Box[] = [];
  const goalLine = goalY === null ? [] : [{ x: 0, y: goalY }, { x: width, y: goalY }];
  const lines = [spots, goalLine, aheadLine ?? []];
  const place = (words: string, size: number, wanted: ChartLabel[], limit: number): ChartLabel | null => {
    const wide = measure(words, size);
    let best: { label: ChartLabel; cost: number; box: Box } | null = null;
    wanted.forEach((label, order) => {
      // Kept inside the drawing: the anchor gives way, not the words.
      const box = boxOf(label, wide, size);
      const shift = box.left < 0 ? -box.left : box.right > width ? width - box.right : 0;
      const moved = { ...label, x: round(label.x + shift) };
      const at = { ...box, left: box.left + shift, right: box.right + shift };
      let cost = order;
      if (taken.some((other) => crosses({ ...at, left: at.left - 4, right: at.right + 4 }, other))) cost += 1000;
      if (at.top < 0 || at.bottom > input.height - axis + small * 0.4) cost += 300;
      for (const line of lines) if (under(at, line)) cost += 100;
      if (!best || cost < best.cost) best = { label: moved, cost, box: at };
    });
    const found = best as { label: ChartLabel; cost: number; box: Box } | null;
    if (!found || found.cost >= limit) return null;
    taken.push(found.box);
    return found.label;
  };
  const above = text * 0.3 + 9;
  const below = text * 0.85 + 9;
  // Beside its dot, or a little further off when the line itself runs there.
  const around = (spot: Spot, words: string, anchors: ReadonlyArray<ChartLabel["anchor"]>): ChartLabel[] => [0, 0.5, 1, 1.5, 2].flatMap((off) => [-above - off * text, below + off * text]).flatMap((dy) =>
    anchors.map((anchor) => ({ text: words, anchor, x: spot.x + (anchor === "start" ? -pad : anchor === "end" ? pad : 0), y: round(spot.y + dy) })));
  const lastText = input.value(lastPoint.value);
  const last = place(lastText, text, around(lastSpot, lastText, aheadLine || !span ? ["middle", "end"] : ["end", "middle"]), Infinity)!;
  // The picked and the last point keep their dot clear of words.
  taken.push({ left: lastSpot.x - 6, right: lastSpot.x + 6, top: lastSpot.y - 6, bottom: lastSpot.y + 6 });
  let goal: ChartLabel | null = null;
  if (goalY !== null && input.goal) {
    const words = input.goal;
    goal = place(words, small, ([["start", 0], ["end", width]] as const).flatMap(([anchor, at]) =>
      [goalY - 6, goalY + small + 3].map((dy) => ({ text: words, anchor, x: at, y: round(dy) }))), 1000);
  }
  const firstText = input.value(points[0]!.value);
  const first = spots.length > 1 ? place(firstText, text, around(firstSpot, firstText, ["start"]), 100) : null;

  // --- dates: the ends, the last result, months between ---
  const dates: ChartLabel[] = [];
  const used: Box[] = [];
  const line = round(input.height - small * 0.35);
  const date = (words: string, at: number, anchor: ChartLabel["anchor"]): void => {
    const wide = measure(words, small);
    const free = boxOf({ text: words, x: at, y: line, anchor }, wide, small);
    const shift = free.left < 0 ? -free.left : free.right > width ? width - free.right : 0;
    const box = { ...free, left: free.left + shift, right: free.right + shift };
    if (used.some((other) => crosses({ ...box, left: box.left - 12, right: box.right + 12 }, other))) return;
    used.push(box);
    dates.push({ text: words, x: round(at + shift), y: line, anchor });
  };
  if (span) {
    date(input.date(start), 0, "start");
    date(input.date(end), width, "end");
    if (lastPoint.day !== end) date(input.date(lastPoint.day), lastSpot.x, "middle");
    // A month's name stands under its middle. Years, once months are too many to name.
    const months: Array<{ name: string; from: string; to: string }> = [];
    if (span > 900) {
      for (let year = Number(start.slice(0, 4)); year <= Number(end.slice(0, 4)); year += 1) months.push({ name: String(year), from: `${year}-01-01`, to: `${year}-12-31` });
    } else {
      for (let month = monthOf(start); month <= monthOf(end); month = shiftMonth(month, 1)) months.push({ name: input.month(month), from: `${month}-01`, to: endOfMonth(month) });
    }
    const whole = months.filter(({ from, to }) => from >= start && to <= end);
    const widest = Math.max(0, ...whole.map(({ name }) => measure(name, small))) + 16;
    const apart = whole.length > 1 ? (width - 2 * pad) / (span / (daysBetween(whole[0]!.from, whole[1]!.from) || 1)) : width;
    const every = [1, 2, 3, 4, 6, 12].find((step) => step * apart >= widest) ?? 12;
    whole.forEach(({ name, from, to }, index) => { if (index % every === 0) date(name, (x(from) + x(to)) / 2, "middle"); });
  } else date(input.date(start), width / 2, "middle");

  return {
    points: spots, line: spots.length > 1 ? path(spots) : "", ahead: aheadLine && path(aheadLine), goalY, first, last, goal,
    dates: dates.sort((a, b) => a.x - b.x),
    dots: spots.length < 2 || (lastSpot.x - firstSpot.x) / (spots.length - 1) >= 12,
  };
}

/** The day nearest to a place on the plot. */
export function nearest(points: readonly Spot[], x: number): number {
  let best = 0;
  points.forEach((point, index) => { if (Math.abs(point.x - x) < Math.abs(points[best]!.x - x)) best = index; });
  return best;
}

/** Further from everything known so far than half of that range: worth one question, never a refusal. */
export function unusual(value: number, known: ReadonlyArray<number | undefined>): boolean {
  const all = known.filter((item): item is number => item !== undefined);
  if (all.length < 2) return false;
  const low = Math.min(...all);
  const high = Math.max(...all);
  const slack = (high - low) / 2;
  return slack > 0 && (value > high + slack || value < low - slack);
}
