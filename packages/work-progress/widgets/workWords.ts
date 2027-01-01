// How the page puts a work into words: money, time, where a helper stands, and
// the parts its thread falls into.
import { displaySessionTitle, fmtDuration } from "../../../apps/web/src/format.ts";
import { formatDate, formatNumber, tr } from "../../../apps/web/src/i18n/index.ts";
import { AT_WORK, type HelperState, type WorkAsk, type WorkDto, type WorkEntry, type WorkHelper } from "../src/work.ts";

const DAY = 24 * 60 * 60_000;
const dollars = (value: number, digits: number): string => formatNumber(value, {
  style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", minimumFractionDigits: 0, maximumFractionDigits: digits,
});

/** "51 $", "6.5 $", "0.07 $": as exact as its size needs. */
export const money = (value: number): string =>
  value > 0 && value < 0.01 ? `<${dollars(0.01, 2)}` : dollars(value, value >= 10 ? 0 : value >= 1 ? 1 : 2);

/** The sign stands before the sum in this language: "$51". */
export const dollarLeads = (): boolean => /^[\s\u061c\u200e\u200f]*\$/.test(money(1));

/** "1.8M tokens", with the language's own word for the million. */
export const tokenWords = (count: number): string =>
  tr("workprogress.tokens", { value: formatNumber(count, { notation: "compact", maximumFractionDigits: 1 }) });

/** Each spender's part of the line in percent; the smallest share one. */
export function gaugeParts(costs: readonly number[], all: number): number[] {
  const parts = costs.filter((cost) => cost > 0).map((cost) => (cost / all) * 100);
  const rest = parts.reduce((sum, part) => part < 1 ? sum + part : sum, 0);
  return [...parts.filter((part) => part >= 1), ...(rest ? [rest] : [])];
}

/** Whole minutes, at least one. */
export const lasted = (ms: number): string => fmtDuration(Math.max(1, Math.floor(ms / 60_000)) * 60_000);

/** How long a work has gone on, or how long it took once it rests; its days
 *  where hours say less. */
export function lengthWords({ startedAt, working, busy, entries }: WorkDto, now: number): string {
  if (working || busy) return now - startedAt < DAY ? lasted(now - startedAt) : tr("workprogress.since", { date: dayOf(startedAt, now) });
  const end = entries.reduce((last, entry) => entry.kind === "helper" ? Math.max(last, entry.at) : last, startedAt);
  return end - startedAt < DAY ? lasted(end - startedAt) : `${dayOf(startedAt, now)} – ${dayOf(end, now)}`;
}

const sameDay = (a: number, b: number): boolean => new Date(a).toDateString() === new Date(b).toDateString();

export const dayOf = (at: number, now: number): string => formatDate(at, {
  day: "numeric", month: "long", ...(new Date(at).getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }),
});

const clock = (at: number): string => formatDate(at, { hour: "numeric", minute: "2-digit" });

/** The time at a row's end: how long it has been at work, or when it ended.
 *  A row that stands under its day's name says the hour alone. */
export function whenOf(entry: WorkEntry, now: number): string {
  if (entry.kind === "helper" && AT_WORK.has(entry.state)) return lasted(now - entry.at);
  const dated = entry.kind === "helper" && entry.state === "apart" && !sameDay(entry.at, now);
  return dated ? formatDate(entry.at, { day: "numeric", month: "short" }) : clock(entry.at);
}

/** Where a helper stands, in a word or two. */
export function stateWord(state: HelperState): string {
  switch (state) {
    case "working": return tr("workprogress.state.working");
    case "asks": return tr("workprogress.state.asks");
    case "held": return tr("workprogress.state.held");
    case "failed": return tr("workprogress.state.failed");
    case "stopped": return tr("workprogress.state.stopped");
    case "dropped": return tr("workprogress.state.dropped");
    case "apart": return tr("workprogress.notMerged");
    case "merged": return tr("workprogress.state.merged");
    case "done": return tr("workprogress.done");
  }
}

/** The line under a helper's title: what it does or what came of it, and
 *  where that is not the whole story, how it stands. */
export function lineOf({ state, line }: WorkHelper): string | undefined {
  if (state === "failed" && line) return tr("workprogress.state.failedValue", { reason: line });
  return state === "working" || state === "apart" || state === "merged" || state === "done" ? line : stateWord(state);
}

/** What stands under a question: that it is an approval, who asks, and that
 *  there are more with it. */
export const askLine = ({ kind, from, more }: WorkAsk): string => [
  kind === "approval" && tr("sessionStatus.approvalRequired"),
  from && displaySessionTitle(from),
  more && tr("workprogress.askMore", { count: formatNumber(more) }),
].filter(Boolean).join(" · ");

export interface ThreadPart {
  id: string;
  title?: string;
  day?: string;
  entries: WorkEntry[];
}

/** Who is at work, what is not merged yet, and everything before it, each
 *  earlier day under its name. */
export function threadParts(entries: readonly WorkEntry[], now: number): ThreadPart[] {
  const isHelperIn = (test: (state: HelperState) => boolean) => (entry: WorkEntry): boolean => entry.kind === "helper" && test(entry.state);
  const working = entries.filter(isHelperIn((state) => AT_WORK.has(state)));
  const apart = entries.filter(isHelperIn((state) => state === "apart"));
  const parts: ThreadPart[] = [];
  if (working.length) parts.push({ id: "now", entries: working });
  if (apart.length) parts.push({ id: "apart", title: tr("workprogress.notMerged"), entries: apart });
  const before = parts.length > 0;
  let day = now;
  for (const entry of entries) {
    if (working.includes(entry) || apart.includes(entry)) continue;
    let part = parts.at(-1);
    const first = !part || part.id === "now" || part.id === "apart";
    if (first || !sameDay(entry.at, day)) {
      part = {
        id: `day-${new Date(entry.at).toDateString()}`,
        ...(first && before ? { title: tr("workprogress.ended") } : {}),
        ...(sameDay(entry.at, now) ? {} : { day: dayOf(entry.at, now) }),
        entries: [],
      };
      parts.push(part);
      day = entry.at;
    }
    part!.entries.push(entry);
  }
  return parts;
}
