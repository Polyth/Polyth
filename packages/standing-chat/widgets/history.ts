// What the reader looks for in the whole conversation, kept while the panel is
// closed: the way back from a result finds the same words, the same results
// and the same place among them.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StandingHitDto, StandingSearchDto } from "@polyth/contracts/standing";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import { monthOf } from "../src/days.ts";
import { namedTime, type NamedTime } from "../src/when.ts";
import type { StandingQuery } from "./source.ts";
import type { StandingStream } from "./stream.ts";
import type { StandingHistoryOptions, StandingKinds } from "./types.ts";

const TYPED_MS = 200;
const NOTHING = { key: "", phase: "ready" as const, found: null };

export interface StandingChip { id: string; label: string; kinds?: readonly string[] }

type Found = Pick<StandingSearchDto, "hits" | "kinds" | "before" | "apart" | "close">;

export interface StandingHistory {
  open: boolean;
  setOpen(open: boolean): void;
  query: string;
  setQuery(query: string): void;
  chips: readonly StandingChip[];
  chip: string;
  setChip(id: string): void;
  /** A time the words name, and whether the results are narrowed to it. */
  time: NamedTime | null;
  narrowed: boolean;
  setNarrowed(on: boolean): void;
  /** What is shown for: null while nothing is asked. */
  asked: StandingQuery | null;
  phase: "ready" | "busy" | "failed";
  found: Found | null;
  /** How many there are of the chosen kind; null when nothing was counted. */
  total: number | null;
  /** Read older ones; all that are found by then. */
  more(): Promise<readonly StandingHitDto[]>;
  again(): void;
  /** The calendar's page. */
  month: string;
  setMonth(month: string): void;
  /** The result the stream was last brought to, and how far the list was scrolled then. */
  picked: { id: string; index: number } | null;
  setPicked(picked: { id: string; index: number } | null): void;
  scrolled: { current: number };
}

/** "у листопаді" leaves its "у" behind; it is no word to look for. */
const withoutPreposition = (rest: string): string => rest.replace(/(?:^|\s)\p{L}{1,2}$/u, "").trim();

export function useStandingHistory(stream: StandingStream, today: string, kinds: StandingKinds, options: StandingHistoryOptions = {}): StandingHistory {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [chip, setChip] = useState("all");
  const [narrowed, setNarrowed] = useState(true);
  const [month, setMonth] = useState<string | null>(null);
  const [picked, setPicked] = useState<StandingHistory["picked"]>(null);
  const [result, setResult] = useState<{ key: string; phase: StandingHistory["phase"]; found: Found | null }>(NOTHING);
  const [attempt, setAttempt] = useState(0);
  const scrolled = useRef(0);

  const locale = getLocale();
  const chips = useMemo<StandingChip[]>(() => [
    { id: "all", label: tr("standing.search.all") },
    { id: "mine", label: tr("standing.search.mine"), kinds: ["you"] },
    ...(options.chips ?? []),
  ], [options.chips, locale]);
  const words = query.trim();
  const time = useMemo(() => {
    const named = words ? namedTime(words, today, locale, {
    today: tr("standing.time.today"), yesterday: tr("standing.time.yesterday"),
    lastWeek: tr("standing.time.lastWeek"), lastMonth: tr("standing.time.lastMonth"),
  }) : null;
    return named && { ...named, rest: withoutPreposition(named.rest) };
  }, [words, today, locale]);
  // Its days may be older than what has been read so far.
  const since = open ? time?.from : undefined;
  useEffect(() => { if (since) stream.readBack(since).catch(() => undefined); }, [stream, since]);
  const chosen = chips.find(({ id }) => id === chip)?.kinds;
  const within = time && narrowed ? time : null;
  const asked = useMemo<StandingQuery | null>(() => {
    // Only a time was named: its days are shown, and what holds its name as a word.
    const q = within && (within.rest || chosen) ? within.rest : words;
    if (!q && !chosen) return null;
    return { q, ...(chosen ? { kinds: chosen } : {}), ...(within && q !== words ? { from: within.from, to: within.to } : {}) };
  }, [words, chosen, within?.from, within?.to, within?.rest]);
  const key = asked ? JSON.stringify(asked) : "";

  const running = useRef<AbortController | null>(null);
  const typed = useRef("");
  useEffect(() => {
    // Opened again on the same question: its results are still here.
    if (!open || (result.key === key && result.phase === "ready")) return;
    running.current?.abort();
    if (!asked) { setResult(NOTHING); return; }
    const control = new AbortController();
    running.current = control;
    // What is typed waits for the next letter; a chosen filter answers at once.
    const wait = typed.current === asked.q ? 0 : TYPED_MS;
    typed.current = asked.q;
    // The last results stay until there are new ones.
    setResult((last) => ({ ...last, phase: "busy" }));
    setPicked(null);
    const timer = setTimeout(() => {
      stream.search(asked, control.signal).then(
        (found) => { if (!control.signal.aborted) setResult({ key, phase: "ready", found }); },
        () => { if (!control.signal.aborted) setResult({ key, phase: "failed", found: null }); },
      );
    }, wait);
    return () => { clearTimeout(timer); control.abort(); };
  }, [open, key, attempt]);

  const { found } = result;
  const known = useCallback((hits: readonly StandingHitDto[]) => hits.filter((hit) => kinds[hit.kind]), [kinds]);
  const more = useCallback(async () => {
    if (!asked || !found?.before) return known(found?.hits ?? []);
    const next = await stream.search({ ...asked, before: found.before });
    const hits = [...found.hits, ...next.hits];
    setResult((last) => (last.found?.before === found.before ? { ...last, found: { ...next, kinds: found.kinds, hits } } : last));
    return known(hits);
  }, [asked, found, stream, known]);

  // An entry this canvas cannot show cannot be looked at either.
  const shown = useMemo(() => found && {
    ...found, hits: known(found.hits), kinds: Object.fromEntries(Object.entries(found.kinds).filter(([kind]) => kinds[kind])),
  }, [found, known, kinds]);

  return {
    open, setOpen, query, chips, chip, narrowed, setNarrowed, time, asked, more, picked, setPicked, scrolled,
    setQuery: (next) => { setQuery(next); setNarrowed(true); if (next.trim() !== words) scrolled.current = 0; },
    setChip: (id) => { setChip(id); scrolled.current = 0; },
    phase: result.phase,
    found: key && result.key ? shown : null,
    total: asked?.q && result.key === key ? countOf(shown, chosen) : null,
    again: () => setAttempt((n) => n + 1),
    month: month ?? monthOf(today),
    setMonth,
  };
}

/** How many of the found ones a filter would leave. */
export const countOf = (found: Pick<StandingSearchDto, "kinds"> | null, kinds: readonly string[] | undefined): number =>
  Object.entries(found?.kinds ?? {}).reduce((sum, [kind, n]) => sum + (!kinds || kinds.includes(kind) ? n : 0), 0);
