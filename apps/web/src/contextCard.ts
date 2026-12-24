// What the context card says: what fills the chat's memory, and how often the
// older messages were shortened. The data is asked for when the card opens.
import { useEffect, useState } from "react";
import { CONTEXT_GROUPS, type ContextBreakdown, type ContextGroup, type MemoryShortenedDto, type MemoryShortenedReason } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { formatDate, getLocale, tr, type TranslationKey } from "./i18n/index.ts";
import type { ContextGauge } from "./reduce.ts";
import { useStore } from "./store.ts";

export type ContextRowId = ContextGroup | "free";
export interface ContextRow { id: ContextRowId; tokens: number }
export interface ContextPicture {
  used: number;
  limit: number | undefined;
  percent: number | null;
  /** Null while nothing is known beyond the total. */
  rows: ContextRow[] | null;
}

/** Rows show one decimal of a thousand; counting in that step keeps them adding
 *  up to the shown total exactly. */
const STEP = 100;
const NAMED = CONTEXT_GROUPS.filter((group) => group !== "other");

/** Biggest first, then what nobody can name, then the free space. The gauge may
 *  have moved on since the count; that difference is unnamed too. */
export function contextPicture(gauge: ContextGauge, breakdown: ContextBreakdown | null): ContextPicture {
  const limit = gauge.contextTokens && gauge.contextTokens > 0 ? gauge.contextTokens : undefined;
  if (!breakdown) return { used: gauge.inputTokens, limit, percent: gauge.percent, rows: null };
  const total = Math.max(gauge.inputTokens, breakdown.totalTokens);
  const step = total < 1_000 ? 1 : STEP;
  const used = Math.round(total / step) * step;
  const named = NAMED.map((id) => ({ id, tokens: Math.floor(breakdown.groups[id] / step) * step }));
  // The nearest step for each row, as long as the rows still fit the total.
  let left = used - named.reduce((sum, row) => sum + row.tokens, 0);
  for (const row of [...named].sort((a, b) => (breakdown.groups[b.id] - b.tokens) - (breakdown.groups[a.id] - a.tokens))) {
    if (left < step || breakdown.groups[row.id] - row.tokens < step / 2) break;
    row.tokens += step;
    left -= step;
  }
  const rows: ContextRow[] = [...named.sort((a, b) => breakdown.groups[b.id] - breakdown.groups[a.id]), { id: "other", tokens: left }];
  if (limit !== undefined) rows.push({ id: "free", tokens: Math.max(0, limit - used) });
  return {
    used,
    limit,
    percent: limit === undefined ? gauge.percent : total === gauge.inputTokens ? gauge.percent : Math.min(100, Math.round((total / limit) * 100)),
    rows,
  };
}

/** The breakdown of an open card. `waiting` keeps its place while it is counted;
 *  a failure is simply no breakdown. A new count follows a finished turn and a
 *  compaction; the server keeps the answer in between. */
export function useContextBreakdown(sessionId: string): { breakdown: ContextBreakdown | null; waiting: boolean } {
  const ready = useStore((state) => state.runtimeFeatures[sessionId]?.contextBreakdown === true);
  const session = useStore((state) => state.sessions.find((item) => item.id === sessionId));
  const compactedAt = session?.contextWindow?.compaction?.lastAt ?? 0;
  const working = session?.status === "working";
  const [answer, setAnswer] = useState<{ of: string; breakdown: ContextBreakdown | null } | null>(null);
  const of = `${sessionId}:${compactedAt}`;
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    void api.contextBreakdown(sessionId, controller.signal).catch(() => null).then((breakdown) => {
      if (!controller.signal.aborted) setAnswer({ of, breakdown });
    });
    return () => controller.abort();
  }, [ready, sessionId, of, working]);
  const current = answer?.of === of ? answer : null;
  return { breakdown: current?.breakdown ?? null, waiting: ready && !current };
}

const lastShortened = new Map<string, MemoryShortenedDto>();
const flights = new Map<string, Promise<MemoryShortenedDto | null>>();
/** One request for a press and the card it opens. */
export function loadMemoryShortened(sessionId: string): Promise<MemoryShortenedDto | null> {
  const running = flights.get(sessionId);
  if (running) return running;
  const flight = api.memoryShortened(sessionId).catch(() => null).then((answer) => {
    if (answer) {
      if (lastShortened.size >= 50) lastShortened.clear();
      lastShortened.set(sessionId, answer);
    }
    return answer;
  }).finally(() => flights.delete(sessionId));
  flights.set(sessionId, flight);
  return flight;
}

/** The last answer shows at once and is then checked again. */
export function useMemoryShortened(sessionId: string): MemoryShortenedDto | null {
  const session = useStore((state) => state.sessions.find((item) => item.id === sessionId));
  const compactedAt = session?.contextWindow?.compaction?.lastAt;
  const [answer, setAnswer] = useState(() => lastShortened.get(sessionId) ?? null);
  useEffect(() => {
    let live = true;
    void loadMemoryShortened(sessionId).then((next) => { if (live && next) setAnswer(next); });
    return () => { live = false; };
  }, [sessionId, compactedAt]);
  return answer;
}

const REASON_KEYS: Record<MemoryShortenedReason, TranslationKey> = {
  compacted: "chatmemory.reasonCompacted",
  process: "chatmemory.reasonProcess",
  copy: "chatmemory.reasonCopy",
  project: "chatmemory.reasonProject",
  agent: "chatmemory.reasonAgent",
  rewind: "chatmemory.reasonRewind",
};

export function shortenedText(shortened: MemoryShortenedDto, now = Date.now()): { title: string; detail: string; hint: string | null } | null {
  const { count, last } = shortened;
  if (count < 1 || !last) return null;
  const form = new Intl.PluralRules(getLocale()).select(count);
  const title = tr(form === "one" ? "chatmemory.shortened.one" : form === "few" ? "chatmemory.shortened.few" : form === "many" ? "chatmemory.shortened.many" : "chatmemory.shortened.other", { count });
  const reason = tr(REASON_KEYS[last.reason] ?? REASON_KEYS.process);
  const clock = { hour: "2-digit", minute: "2-digit" } as const;
  const detail = new Date(last.at).toDateString() === new Date(now).toDateString()
    ? tr("chatmemory.shortenedToday", { time: formatDate(last.at, clock), reason })
    : tr("chatmemory.shortenedOn", { date: formatDate(last.at, { day: "numeric", month: "short", ...clock }), reason });
  // The agent wrote a compaction's summary itself. Only a replaced conversation
  // is worth repeating what matters.
  return { title, detail, hint: last.reason === "compacted" ? null : tr("chatmemory.shortenedHint") };
}
