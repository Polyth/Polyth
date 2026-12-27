// The coach's page: one standing conversation (`@polyth/standing-chat`) with
// the coach's own entries in it, and beside it the Path and what the coach
// knows. Everything that is read, sent or written down on this page is here;
// what an entry looks like is in `stream/`.
import {
  Standing, useStanding, useStandingTalk, type StandingAction, type StandingMattersProps, type StandingProps, type StandingReturn, type StandingStream, type StandingTarget,
} from "@polyth/standing-chat/widgets";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import type { WebPackageHost } from "@polyth/web-sdk";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AboutPage } from "./AboutPage.tsx";
import { doctorLabels, doctorNote } from "./aboutModel.ts";
import { beginningKinds, useBeginning } from "./beginning.tsx";
import { CalendarsPanel } from "./CalendarsForm.tsx";
import { ChatsList } from "./ChatsList.tsx";
import { CoachMark } from "./CoachMark.tsx";
import type { CoachEntry } from "./coachScope.ts";
import { Sheet } from "./CoachSheets.tsx";
import { coachLocalDateKey, coachLocalEpoch } from "./coachTime.ts";
import { buildDayFeed, type DayFeed, type FeedRow } from "./dayFeed.ts";
import { useCalendarEvents, useConversations, useDayTicks, useMinute, usePendingProposals } from "./dayHooks.ts";
import { landOn } from "./landOn.ts";
import { parseCoachIntent, type CoachIntent } from "./packageIntent.ts";
import type { CoachPageProps } from "./pages.ts";
import type { CoachUi } from "./parts.tsx";
import { PathPage } from "./PathPage.tsx";
import { BookmarkIcon } from "./pieceIcons.ts";
import { PracticeRun } from "./PracticeRun.tsx";
import { RemindersForm, useReminders } from "./RemindersForm.tsx";
import {
  buildPlan, clearRun, createRun, isTrivial, loadRun, putAside, resultInput, runSource, saveRun, type RunOutcome, type RunPlan, type RunState,
} from "./runModel.ts";
import { waitsText } from "./path/waits.ts";
import { hush } from "./runSignal.ts";
import { useCoach } from "./store.ts";
import { CoachStreamProvider, type CoachStreamValue } from "./stream/context.ts";
import { coachHistory, coachKinds } from "./stream/kinds.tsx";
import { blankStatus, coachStatus, fellSilent, nextReminder } from "./stream/status.ts";
import {
  agendaOf, arrangeToday, dayHolds, keepFacts, mayStart, OFFER_ID, offerOf, placeOfItem, recordedItems, type KeptFacts,
} from "./stream/today.ts";
import { withMinutes } from "./stream/wording.ts";
import { currentLocale, t } from "./strings.ts";
import { answersLine } from "./talkApi.ts";

type ViewId = "talk" | "path" | "about";
type SheetId = "reminders" | "calendars" | "chats";
interface Draft { text?: string; hint?: string }

const NO_FACTS: KeptFacts = { entries: new Map(), fates: new Map(), were: new Map() };
const NOTHING: readonly StandingEntryDto[] = [];
const NO_ROWS: ReadonlyMap<string, FeedRow> = new Map();
const kindOf = (row: FeedRow): "routine" | "commitment" => (row.kind === "routine" ? "routine" : "commitment");
const openRows = (feed: DayFeed): FeedRow[] => [...feed.earlier, ...feed.timed, ...feed.anytime];

/** Hands a draft from outside the canvas to the canvas's own field, and tells what did not work above it. */
function Handover({ draft, onTaken, speak, notice }: {
  draft: Draft | null; onTaken(): void; speak: { current: ((text: string) => void) | null }; notice: string | null;
}) {
  const { compose, say } = useStanding();
  useEffect(() => { speak.current = (text) => say(text); return () => { speak.current = null; }; }, [say, speak]);
  const again = useRef(0);
  useEffect(() => {
    if (!draft) return;
    compose(draft);
    onTaken();
    // A menu that has just closed takes the focus to its button a frame later.
    again.current = requestAnimationFrame(() => { again.current = requestAnimationFrame(() => compose()); });
  }, [draft, compose, onTaken]);
  useEffect(() => () => cancelAnimationFrame(again.current), []);
  return notice ? <p className="standing-note coach-notice" role="status">{notice}</p> : null;
}

/** The question that is open now, if the coach has asked one and waits. */
function openQuestion(entries: readonly StandingEntryDto[]): StandingEntryDto | undefined {
  return entries.findLast((entry) => (entry.kind === "ask" && entry.data?.state === "open")
    || (entry.kind === "them" && Array.isArray(entry.data?.replies) && entry.data.replies.length > 0));
}

/** The first plan while it waits to be started, on whichever day it was offered. */
function waitingPlan(entries: ReadonlyMap<string, readonly StandingEntryDto[]>): StandingTarget & { id: string } | undefined {
  for (const [day, list] of entries) {
    const plan = list.findLast((entry) => entry.kind === "plan" && entry.data?.state === "waiting");
    if (plan) return { day, id: plan.id };
  }
  return undefined;
}

const noWindow = (): boolean => false;

export default function CoachPage({ entry, ui, friendlyError, openSettings, openProvider, resource, onResourceDone, useWindowBack = noWindow }: {
  entry: CoachEntry;
  ui: CoachUi;
  friendlyError(action: string, cause: unknown): string;
  openSettings(): void;
  /** Opens a calendar provider's own settings (its source id is its package id). */
  openProvider?(sourceId: string): void;
  /** What the page is asked for from outside, once, and how to say that it was done. */
  resource?: string | null;
  onResourceDone?(): void;
  /** `host.ui.useWindowBack`: the same hook for the life of the page; an older host has none. */
  useWindowBack?: NonNullable<WebPackageHost["ui"]["useWindowBack"]>;
}) {
  const { api, client, stream, projectId } = entry;
  const snapshot = useCoach(client);
  const { home, thread } = snapshot;
  const state = useSyncExternalStore(stream.subscribe, stream.getState, stream.getState);
  const said = state.entries.get(state.today) ?? NOTHING;
  const beginning = useBeginning({ entry, stream });
  const locale = currentLocale();
  const now = useMinute(stream.now);
  const failed = !home && snapshot.status === "error";
  /** The plan is agreed: the day, the menu and the other pages are here. */
  const agreed = !beginning.active && home?.profile.onboardingState === "complete";
  // Until the day is read the page is taken for whole, so that nothing moves when it is.
  const whole = agreed || (!beginning.active && !home);
  const timeZone = home?.profile.timeZone || state.timeZone;
  const today = home?.date ?? coachLocalDateKey(now, timeZone);

  const [view, setView] = useState<ViewId>("talk");
  const [target, setTarget] = useState<StandingProps["target"]>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [notice, setNotice] = useState<{ about: string; text: string } | null>(null);
  const [sheet, setSheet] = useState<SheetId | null>(null);
  // The navigator's menu marks the section in sight.
  const here = sheet === "chats" ? "chats" : view;
  useEffect(() => { entry.place.set(here); }, [entry, here]);
  useEffect(() => () => entry.place.set(null), [entry]);
  const [facts, setFacts] = useState<KeptFacts>(NO_FACTS);
  const tell = useCallback((about: string, text: string) => setNotice({ about, text }), []);
  const speak = useRef<((text: string) => void) | null>(null);
  const taken = useCallback(() => setDraft(null), []);

  // ---- the voice ----
  const known = useRef(thread);
  known.current = thread;
  useEffect(() => {
    void api.thread?.().then(({ sessionId }) => { if (sessionId && !known.current) client.noteThread(sessionId); }, () => undefined);
  }, [api, client]);
  useEffect(() => { if (agreed) void api.reportLocale?.(locale).catch(() => undefined); }, [api, locale, agreed]);
  const voice = useStandingTalk(stream, thread ?? null);
  const talk = useMemo(() => (beginning.doing ? { ...voice, doing: beginning.doing } : voice), [voice, beginning.doing]);
  // An answer may have moved the day: a task set down, a practice held.
  const spoke = useRef(voice.working);
  useEffect(() => {
    if (spoke.current && !voice.working) void client.refresh();
    spoke.current = voice.working;
  }, [client, voice.working]);

  const written = useCallback(async (at?: number) => {
    const day = at === undefined ? undefined : coachLocalDateKey(at, stream.getState().timeZone);
    await Promise.all([stream.refresh(day).catch(() => undefined), client.refresh()]);
  }, [stream, client]);
  const toLine: CoachStreamValue["toLine"] = useCallback((line) => {
    setView("talk");
    setNotice(null);
    line.then(async ({ id, day }) => {
      await written();
      setTarget({ day, id });
    }).catch(() => tell("", t("coach.stream.notDone")));
  }, [written, tell]);

  // ---- the day ----
  const [calendars, setCalendars] = useState(0);
  const events = useCalendarEvents(api, home?.date, whole && home?.calendar?.enabled === true, calendars);
  /** Tasks put off here: the server leaves them out of the day, the person may still think better of it. */
  const [skipped, setSkipped] = useState(NO_ROWS);
  const [declined, setDeclined] = useState<string | null>(null);
  const [saved, setSaved] = useState<RunState | null>(null);
  /** A finished practice on its way to the book; it stays here when it could not be written down. */
  const [finished, setFinished] = useState<{ plan: RunPlan; state: RunState; outcome?: RunOutcome; failed: boolean } | null>(null);
  const [run, setRun] = useState<{ plan: RunPlan; state: RunState } | null>(null);
  const ticks = useDayTicks(client, home?.date, {
    failed: (row, how) => tell(row.key, t(how === "tick" ? "coach.day.tickFailed" : "coach.day.undoFailed", { title: row.title })),
    written: () => { void written(); },
  });
  const feed = useMemo(() => {
    if (!home) return null;
    const day = buildDayFeed({ home, events, now, holds: ticks.holds });
    const open = new Set(openRows(day).map(({ id }) => id));
    return { ...day, declined: [...day.declined, ...[...skipped.values()].filter(({ id }) => !open.has(id))] };
  }, [home, events, now, ticks.holds, skipped, locale]);
  useEffect(() => { setSkipped(NO_ROWS); setDeclined(null); setNotice(null); }, [today]);

  const rowOf = (id: string): FeedRow | undefined => feed && [...openRows(feed), ...feed.declined].find((row) => row.id === id && !row.done) || undefined;
  const planOf = (id: string): RunPlan | null => {
    const row = rowOf(id);
    const source = row && runSource(row);
    return source ? buildPlan(source) : null;
  };
  // What was left half-way is on the device: read again whenever the day is.
  useEffect(() => { if (home) setSaved(loadRun(projectId, { today: home.date, plan: planOf })); }, [home, projectId]);

  const sending = finished && !finished.failed ? finished.state.itemId : null;
  const [sought, setSought] = useState<CoachStreamValue["day"]["sought"]>(null);
  const day = useMemo<CoachStreamValue["day"]>(() => {
    const here = { ticked: ticks.ticked, declined };
    const offer = whole && feed ? offerOf(feed, saved, sending ? { ...here, ticked: new Set([...ticks.ticked, sending]) } : here) : null;
    const parts = whole && feed ? agendaOf({ feed, offer, recorded: recordedItems(said), here, now, timeZone }) : [];
    return {
      now, timeZone, today, home, failed, offer, sought, notice, saved, proposals: [],
      parts: sending ? parts.map((part) => ({ ...part, rows: part.rows.filter(({ id }) => id !== sending) })) : parts,
      unrecorded: finished?.failed === true && offer?.row.id === finished.state.itemId,
    };
  }, [now, timeZone, today, home, failed, whole, feed, saved, sending, finished, ticks.ticked, declined, said, notice, sought]);
  const waiting = usePendingProposals(api, whole && (home?.suggestionCount ?? 0) > 0, home?.revision);
  // One that stands in today's conversation is answered there.
  const proposals = useMemo(() => {
    const shown = new Set(said.map((item) => item.data?.proposalId));
    return (waiting ?? []).filter(({ id, status }) => status === "pending" && !shown.has(id));
  }, [waiting, said]);

  // ---- a practice ----
  /** Says why, when it may not go on. */
  const rests = (row: FeedRow, mode: "full" | "easy"): boolean => {
    if (!row.health || mayStart(row, mode)) return false;
    const { reviewOn: _, ...why } = row.health;
    tell("", waitsText(why, today, String));
    return true;
  };
  const begin = (row: FeedRow, mode: "full" | "easy"): void => {
    const source = runSource(row);
    if (!source) return;
    // The one way in, for the day, a reminder and a link: what rests is not started from any of them.
    if (rests(row, mode)) return;
    setNotice(null);
    const plan = buildPlan(source);
    setRun({ plan, state: createRun(plan, today, Date.now(), mode) });
  };
  const record = async (plan: RunPlan, result: RunState, outcome?: RunOutcome): Promise<void> => {
    setRun(null);
    setNotice(null);
    setFinished({ plan, state: result, ...(outcome ? { outcome } : {}), failed: false });
    try {
      const reply = await api.recordResult(resultInput(plan, result, Date.now(), outcome));
      clearRun(projectId);
      setSaved(null);
      await written();
      setTarget({ day: stream.getState().today, id: `practice:${reply.result.id}` });
      setFinished(null);
    } catch {
      // Kept as one that waits, so that leaving the page does not lose it either.
      setSaved(saveRun(projectId, { ...result, finished: false, runningSince: null }, Date.now()));
      setFinished({ plan, state: result, ...(outcome ? { outcome } : {}), failed: true });
    }
  };
  const later = (): void => {
    hush();
    const kept = loadRun(projectId, { today, plan: planOf });
    // As the practice's own way out does: nothing is kept of nothing.
    if (kept && !isTrivial(kept, Date.now())) setSaved(saveRun(projectId, putAside(kept, Date.now()), Date.now()));
    else { clearRun(projectId); setSaved(null); }
    setRun(null);
  };
  // Held meanwhile, on another device or by the coach: the open practice is put aside.
  useEffect(() => {
    const row = run && rowOf(run.plan.itemId);
    if (row && rests(row, run.state.mode)) later();
  }, [home]);
  // The window's Back closes the practice before the page; Escape is the practice's own.
  useWindowBack(run ? later : null);

  const decline: CoachStreamValue["decline"] = (row, reason) => {
    setNotice(null);
    const offered = day.offer?.row.id === row.id;
    void (async () => {
      let ok: boolean;
      if (row.kind === "routine") ok = await client.resolveRoutine(row.id, "skip", reason);
      else ok = await api.skipCommitment(row.id, reason).then(() => true, () => false);
      if (!ok) { tell(row.key, t("coach.stream.notDone")); return; }
      if (saved?.itemId === row.id) { clearRun(projectId); setSaved(null); }
      if (offered) setDeclined(row.id);
      if (row.kind === "task") setSkipped((rows) => new Map(rows).set(row.id, { ...row, declined: true }));
      await written();
    })();
  };
  const bringBack: CoachStreamValue["bringBack"] = (row) => {
    void (async () => {
      const ok = row.kind === "routine" ? await client.untickRoutine(row.id) : await api.reopenCommitment(row.id).then(() => true, () => false);
      if (!ok) { tell(row.key, t("coach.stream.notDone")); return; }
      setDeclined(null);
      setSkipped((rows) => new Map([...rows].filter(([id]) => id !== row.id)));
      await written();
    })();
  };
  const toggle: CoachStreamValue["toggle"] = (row) => {
    if (!feed) return;
    setNotice(null);
    const section = (["earlier", "timed", "anytime"] as const).find((name) => feed[name].some(({ key }) => key === row.key)) ?? "anytime";
    ticks.toggle(row, { section, index: Math.max(0, feed[section].findIndex(({ key }) => key === row.key)) });
  };

  // ---- asked for from outside ----
  const [wish, setWish] = useState<CoachIntent | null>(null);
  /** The item looked for a second time, after the day was read again. */
  const again = useRef<string | null>(null);
  const landing = useRef<() => void>(undefined);
  useEffect(() => () => landing.current?.(), []);
  /** The matter a notice leads to, or their list: handed over once. */
  const [shown, setShown] = useState<StandingMattersProps["show"]>(undefined);
  useEffect(() => { if (shown) setShown(undefined); }, [shown]);
  const openIntent = useCallback((intent: string) => setWish(parseCoachIntent(intent) ?? null), []);
  useEffect(() => {
    if (!resource) return;
    openIntent(resource);
    onResourceDone?.();
  }, [resource]);
  const done = (): void => setWish(null);
  useEffect(() => {
    if (!wish || state.phase === "loading" || (!home && !failed)) return;
    done();
    if (wish.kind === "compose") { setView("talk"); setDraft({}); return; }
    if (!whole && wish.kind !== "today") return;
    if (wish.kind === "path" || wish.kind === "about") { setView(wish.kind); return; }
    setView("talk");
    landing.current?.();
    if (wish.kind === "chats") setSheet("chats");
    if (wish.kind === "matters") setShown(wish.id ? { id: wish.id } : "list");
    const place = wish.kind === "item" ? placeOfItem(wish.id, day, said) : undefined;
    if (wish.kind === "item" && !place && again.current !== wish.id) {
      again.current = wish.id;
      void written().catch(() => undefined).then(() => setWish(wish));
      return;
    }
    again.current = null;
    if (wish.kind === "item" && place) {
      setSought({ id: wish.id });
      setTarget({ day: state.today, id: place });
      // The conversation knows no day without words, yet the plan of such a day is there.
      if (!state.days.some(({ day: spoken }) => spoken === state.today)) landing.current = landOn(place);
    } else if (wish.kind === "today" || wish.kind === "item") {
      const last = said.at(-1);
      setTarget({ day: state.today, ...(last ? { id: last.id } : {}) });
    }
    // A notice can be ahead of the page: what it names is read first when it is not here yet.
    const bring = async (day: string, id: string): Promise<void> => {
      if (!stream.getState().entries.get(day)?.some((entry) => entry.id === id)) await stream.refresh(day).catch(() => undefined);
      setTarget({ day, id });
    };
    if (wish.kind === "moment" || wish.kind === "line") void bring(wish.day, `${wish.kind}:${wish.id}`);
    if (wish.kind === "week") {
      const { weekId } = wish;
      const latest = home?.latestWeek;
      const built = weekId && weekId !== latest?.id ? api.week?.(weekId) : Promise.resolve(latest);
      void built?.then((week) => week ? bring(coachLocalDateKey(week.createdAt, state.timeZone), `week:${week.id}`) : undefined)
        .catch(() => tell("", t("coach.stream.notDone")));
    }
    if (wish.kind === "run") {
      const row = rowOf(wish.routineId);
      if (row && runSource(row)) begin(row, wish.mode); else tell("", t("coach.stream.proposal.expired"));
    }
  }, [wish, state.phase, home, failed, whole]);

  // ---- "how is it now?", still without its answer ----
  // It stands first in the day and the page opens at the end of it: opened by itself, the page begins there.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || state.phase !== "ready" || !home) return;
    opened.current = true;
    const asked = said.find((entry) => entry.data?.review === true && Array.isArray(entry.data.replies));
    if (asked && !resource && !wish) setTarget({ day: state.today, id: asked.id });
  }, [state.phase, home]);

  // Asked again on a new day: a day that stayed open under the reader gives its copy up.
  const asking = said.find((entry) => entry.data?.review === true)?.id;
  useEffect(() => {
    if (!asking) return;
    for (const [day, entries] of state.entries) {
      if (day !== state.today && entries.some((entry) => entry.data?.review === true)) void stream.refresh(day).catch(() => undefined);
    }
  }, [asking]);

  // ---- the first plan, left for another day ----
  const plan = beginning.active ? waitingPlan(state.entries) : undefined;
  /** The day the reader was brought to it: once is enough. */
  const brought = useRef("");
  useEffect(() => {
    if (!beginning.active || state.phase !== "ready" || brought.current === state.today || !state.days.some(({ day }) => day < state.today)) return;
    brought.current = state.today;
    const bring = (to: StandingTarget | undefined): void => { if (to && to.day < state.today) setTarget(to); };
    if (plan) { bring(plan); return; }
    // Its day may be folded away: while the plan is not agreed, the only one there is waits.
    void stream.search({ q: "", kinds: ["plan"] }).then(({ hits: [hit] }) => bring(hit && { day: hit.day, id: hit.id }), () => undefined);
  }, [stream, beginning.active, state.phase, state.today, state.days, plan?.id]);

  // ---- the other pages ----
  const wayBack = (from: "path" | "about"): StandingReturn => ({ label: t(`coach.stream.back.${from}`), go: () => setView(from) });
  const pageProps = (from: "path" | "about"): CoachPageProps => ({
    api, client, ui, friendlyError,
    open: (to: StandingTarget) => setTarget({ ...to, back: wayBack(from) }),
    ask: (topic) => toLine(api.talk.ask(topic)),
    release: (itemId) => toLine(api.talk.release(itemId)),
    write: (words) => { setView("talk"); setDraft(words); },
    changed: () => { void written(); },
  });

  // ---- what stands around the words ----
  const reminders = useReminders(api, friendlyError, whole);
  const chats = useConversations(api, sheet === "chats");
  const question = openQuestion(said);
  const asks = voice.questions.length + voice.permissions.length + voice.secrets.length > 0 || (!!question && question.id === said.findLast(({ kind }) => kind !== "fact")?.id);
  const recent = useMemo(() => [...state.entries].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([, entries]) => entries), [state.entries]);
  // Blank words hold the place until the day and the hours are read.
  const unread = !failed && (!home || (!reminders.data && !reminders.failed));
  const status = beginning.status ?? (whole && unread ? blankStatus(now, timeZone) : whole ? coachStatus({
    asks, reminder: nextReminder(home, now), reminders: reminders.data, silent: fellSilent(recent), now, timeZone,
  }) : undefined);

  const anchor = useRef<HTMLSpanElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const show = (which: SheetId): void => {
    opener.current = root.current?.querySelector<HTMLElement>(".standing-actions > :last-child") ?? null;
    if (which === "reminders") reminders.reload();
    setSheet(which);
  };
  const sheetProps = (which: SheetId) => ({
    ui, open: sheet === which, anchorRef: anchor, returnFocusRef: opener,
    onOpenChange: (open: boolean) => setSheet(open ? which : null),
  });
  const forDoctor = async (): Promise<void> => {
    setView("talk");
    try {
      const note = doctorNote(await api.about.read(), { today, labels: doctorLabels(timeZone) });
      if (note) await navigator.clipboard.writeText(note);
      tell("", t(note ? "coach.menu.doctorCopied" : "coach.menu.doctorNothing"));
    } catch { tell("", t("coach.menu.doctorFailed")); }
  };
  const settings = { id: "settings", label: t("coach.menu.settings"), onSelect: openSettings };
  const menu = whole ? [
    { id: "add", label: t("coach.menu.add"), onSelect: () => { setView("talk"); setDraft({ hint: t("coach.menu.addHint") }); } },
    { id: "reminders", label: t("coach.menu.reminders"), onSelect: () => show("reminders") },
    { id: "calendars", label: t("coach.menu.calendars"), onSelect: () => show("calendars") },
    "separator" as const,
    { id: "doctor", label: t("coach.menu.doctor"), onSelect: () => void forDoctor() },
    { id: "chats", label: t("coach.menu.chats"), onSelect: () => show("chats") },
    settings,
  ] : [settings];

  const words = useMemo(() => ({
    who: { name: t("coach.view.name"), you: t("coach.view.you"), mark: CoachMark },
    kinds: { ...coachKinds(), ...beginningKinds },
    history: coachHistory(),
  }), [locale]);
  const arrange = useCallback((entries: readonly StandingEntryDto[]) => {
    const own = new Map([...facts.entries].filter(([, { at }]) => coachLocalDateKey(at, state.timeZone) === state.today));
    return arrangeToday(keepFacts(entries, { entries: own, fates: facts.fates }), {
      offer: day.offer !== null, agenda: failed || (whole && feed !== null && (dayHolds(feed) || proposals.length > 0)),
      ticked: ticks.ticked, start: coachLocalEpoch(state.today || today, 0, state.timeZone),
    });
  }, [facts, state.today, state.timeZone, today, day.offer, failed, whole, feed, proposals, ticks.ticked]);
  const remember = useCallback((item: StandingEntryDto): readonly StandingAction[] => (item.kind === "you" && item.text?.trim() ? [{
    id: "remember", label: t("coach.stream.remember"), icon: BookmarkIcon,
    run: () => speak.current?.(t("coach.stream.rememberAsk", { text: item.text!.trim() })),
  }] : []), []);

  const value: CoachStreamValue = {
    api, client, ui, facts, tell, written, toLine, openIntent, decline, bringBack, toggle,
    day: { ...day, proposals },
    keep: (item, fate) => setFacts((kept) => {
      const fates = new Map(kept.fates);
      if (fate?.how) fates.set(fate.id, fate.how); else if (fate) fates.delete(fate.id);
      return { entries: new Map(kept.entries).set(item.id, item), fates, were: fate?.was ? new Map(kept.were).set(fate.id, fate.was) : kept.were };
    }),
    start: begin,
    resume: () => { const plan = saved && planOf(saved.itemId); if (plan) setRun({ plan, state: saved }); },
    enough: () => { const plan = saved && planOf(saved.itemId); if (plan) void record(plan, saved); },
    done: (row) => {
      const plan = planOf(row.id);
      if (plan) void record(plan, { ...createRun(plan, today, Date.now()), runningSince: null, done: plan.steps.map(() => true) }, "done");
    },
    recordAgain: () => { if (finished) void record(finished.plan, finished.state, finished.outcome); },
    hurts: (row) => toLine(api.talk.hurts({ itemKind: kindOf(row), itemId: row.id })),
    release: (itemId) => toLine(api.talk.release(itemId)),
    follow: (sessionId) => client.noteThread(sessionId),
    openGoal: () => setView("path"),
  };

  // The stream waits for the day, so that both are laid out at once. All else of it
  // (the draft, the place read to) stays the stream's own.
  const hold = useRef(true);
  hold.current &&= !failed && (!home || !waiting);
  const paced = useMemo((): StandingStream => {
    const waiting = { ...stream.getState(), phase: "loading" as const };
    const getState = () => (hold.current ? waiting : stream.getState());
    return new Proxy(stream, { get: (whose, key) => (key === "getState" ? getState : Reflect.get(whose, key)) });
  }, [stream]);

  const matters = { open: (id: string) => { void client.openChat(id); }, title: t("coach.matters.title"), informal: true, ...(shown ? { show: shown } : {}) };
  const offered = day.offer;
  return (
    <CoachStreamProvider value={value}>
      <div className="coach-page" ref={root}>
        <Standing
          stream={paced} kind="coach" who={words.who} kinds={words.kinds} history={words.history} talk={talk}
          thinking={t("coach.stream.thinking")} placeholder={t("coach.stream.placeholder")}
          files={{ projectId }} matters={matters}
          send={async (text, id, attachments) => {
            // Their own words answer a question asked in set words: no model is needed for it.
            if (!attachments?.length && question?.kind === "them" && answersLine(question.data, text)) {
              await api.talk.answer({ line: question.data.line, text: text.trim(), clientId: id });
              await written();
              return;
            }
            const reply = await client.sendThread(text, id, attachments);
            // They answer the coach's question about them as well.
            if (question?.kind === "ask") await api.about.closeAsk(String(question.data?.askId), "answered").catch(() => undefined);
            return reply;
          }}
          {...(status ? { status } : {})} waits={asks} menu={menu} today={arrange} entryActions={remember} target={target}
          awaits={offered && (offered.state === "waiting" || offered.state === "halfway") ? { id: OFFER_ID, label: withMinutes(t("coach.stream.kind.practice"), offered.row.minutes) }
            : plan ? { id: plan.id, label: t("coach.beginning.kicker") } : null}
          cards={<Handover draft={draft} onTaken={taken} speak={speak} notice={notice?.about === "" ? notice.text : null} />}
          empty={<p className="standing-lead">{t("coach.stream.empty")}</p>}
          {...(whole ? {
            views: {
              label: t("coach.view.label"), current: view, onChange: (id: string) => setView(id as ViewId),
              items: [{ id: "talk", label: t("coach.view.talk") }, { id: "path", label: t("coach.view.path") }, { id: "about", label: t("coach.view.about") }],
              render: (id: string) => (id === "path" ? <PathPage {...pageProps("path")} /> : <AboutPage {...pageProps("about")} />),
            },
          } : {})}
          onOverBack={later}
          over={run && (
            <PracticeRun
              ui={ui} projectId={projectId} plan={run.plan} start={run.state}
              onLeave={(left) => { setSaved(left); setRun(null); }}
              onFinish={(result, outcome) => void record(run.plan, result, outcome)}
              onHurts={(left) => {
                const step = run.plan.steps[left.index]?.title;
                setSaved(left);
                setRun(null);
                toLine(api.talk.hurts({ itemKind: run.plan.kind, itemId: run.plan.itemId, ...(step ? { step } : {}) }));
              }}
            />
          )}
        />
        <span className="coach-anchor" ref={anchor} />
        <Sheet {...sheetProps("reminders")} title={t("coach.menu.reminders")}><RemindersForm state={reminders} ui={ui} projectName={home?.projectName} /></Sheet>
        <Sheet {...sheetProps("calendars")} title={t("coach.menu.calendars")}>
          <CalendarsPanel
            api={api} ui={ui} friendlyError={friendlyError} day={home?.date} {...(openProvider ? { openProvider } : {})}
            onSaved={() => { setCalendars((count) => count + 1); void client.refresh(); }}
          />
        </Sheet>
        <Sheet {...sheetProps("chats")} title={t("coach.menu.chats")}>
          <ChatsList
            client={client} ui={ui} today={today} timeZone={timeZone} loaded={chats.loaded}
            conversations={(chats.data?.conversations ?? []).filter(({ sessionId }) => sessionId !== thread)}
          />
        </Sheet>
      </div>
    </CoachStreamProvider>
  );
}
