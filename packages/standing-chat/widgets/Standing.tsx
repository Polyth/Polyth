// A conversation that never ends: one counterpart, one stream, time as the
// only axis. This is the frame every variant shares; who speaks, what its own
// entries look like and what may be done with them come from the variant
// (types.ts), the words and the days from its stream (stream.ts).
import {
  createElement, useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore,
} from "react";
import type { StandingEntryDto, StandingHitDto } from "@polyth/contracts/standing";
import { getLocale, subscribeLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import { sendMessage } from "../../../apps/web/src/init.ts";
import { useStore } from "../../../apps/web/src/store.ts";
import { primaryPointerIsFine, useShellMode } from "../../../apps/web/src/responsiveShell.ts";
import { motionIsReduced } from "../../../apps/web/src/motionPresence.ts";
import { useElementWidth } from "../../../apps/web/src/useElementWidth.ts";
import Sheet from "../../../apps/web/src/components/mobile/Sheet.tsx";
import type { ThreadWordsProps } from "../../../apps/web/src/components/composer/threadWords.ts";
import { useWindowBack } from "../../../apps/web/src/components/ui/windowBack.ts";
import { BackIcon, ChevronDownIcon, BranchIcon, CloseIcon, Icon, IconButton, Menu, MoreIcon, ReplyIcon, SearchIcon, useSidePage, type MenuEntry } from "../../../apps/web/src/components/ui/index.ts";
import { dayOf, shiftDay, startOfDay } from "../src/days.ts";
import { standingLabels } from "../src/labels.ts";
import { entryKey, withLive } from "../src/live.ts";
import type { StandingSpan } from "../src/telescope.ts";
import { useBackStep } from "./backStep.ts";
import { StandingPeek, type StandingPeeked } from "./Peek.tsx";
import { createActing, StandingProvider, type StandingContextValue } from "./context.ts";
import { StandingDock, type StandingAway } from "./Dock.tsx";
import { foldedDays } from "./folded.ts";
import { clearFound } from "./found.ts";
import { historyKeys, StandingHistoryPanel } from "./History.tsx";
import { useStandingHistory } from "./history.ts";
import { isStop } from "../src/stopWords.ts";
import type { MatterItem } from "./matters/groups.ts";
import { HoldStrip, HoldVoice, HoldWatch } from "./matters/HoldParts.tsx";
import { MatterEntry } from "./matters/MatterLine.tsx";
import { MatterList } from "./matters/MatterList.tsx";
import { matterGroups } from "./matters/groups.ts";
import { MatterPage } from "./matters/MatterPage.tsx";
import { useMatterPlace } from "./matters/place.ts";
import { MatterRing } from "./matters/MatterRing.tsx";
import { MattersProvider, tellMatter, useMatters } from "./matters/state.ts";
import { useOffline, whenOnline } from "./offline.ts";
import { StandingMishap } from "./pieces.tsx";
import type { StandingScroll, StandingScrollState, StandingSpot } from "./scroll.ts";
import { StandingPane, useVisible, type Landing } from "./Stream.tsx";
import type { StandingHistoryOptions, StandingKinds, StandingProps, StandingReturn, StandingSending, StandingTarget } from "./types.ts";
import { StandingSaid, StandingYou } from "./words.tsx";

const WORDS: StandingKinds = { you: { view: StandingYou }, them: { view: StandingSaid } };
const MATTERS: StandingKinds = { matter: { view: MatterEntry } };
const NONE: readonly StandingEntryDto[] = [];
/** From this width History stands beside the stream. In rem of the app's own root size. */
const WIDE_REM = 45;
/** The list of matters goes away for this long. */
const LEAVE_MS = 180;
/** The person left the app for longer than this: coming back is a new visit. */
const AWAY_MS = 5 * 60_000;
/** Words that were taken and brought no turn within this time: nothing more is expected. */
const EXPECT_MS = 20_000;
/** A matter that is known already does not wait longer than this for news of it. */
const NEWS_MS = 1_200;
/** An entry that is nowhere after this long is not in the stream. */
const LANDING_MS = 2_000;
const quietly = (work: Promise<unknown>): void => { work.catch(() => undefined); };

/** Words wait at most this long for what they stop. */
const HALT_MS = 3_000;

/** Where the reader was before the first jump. */
interface Before { spot: StandingSpot | null; open: ReadonlySet<string> }

export function Standing(props: StandingProps) {
  const {
    stream, who, headStart, talk, thinking, placeholder, status, waits, views, menu, history: options, today: arrange, awaits, lead, gist,
    entryActions, side, cards, field: own, maxLength, files: inbox, over, onOverBack, surfaces, empty, target, kind, tint, className,
    details, chats, bubbles = false, remember,
  } = props;
  const detailed = !!details;
  const latest = useRef(props);
  latest.current = props;
  const state = useSyncExternalStore(stream.subscribe, stream.getState);
  const locale = useSyncExternalStore(subscribeLocale, getLocale, getLocale);
  const zone = state.today ? state.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = state.today || dayOf(Date.now(), zone);
  const labels = standingLabels(locale, zone, today);
  const branches = !!props.matters && state.matters !== null;
  const kinds = useMemo<StandingKinds>(() => ({ ...WORDS, ...(branches ? MATTERS : {}), ...props.kinds }), [props.kinds, branches]);
  const projectId = useStore((store) => (talk.sessionId ? store.sessions.find((session) => session.id === talk.sessionId)?.projectId : undefined));
  const found = useMemo<StandingHistoryOptions | undefined>(() => (state.matters?.length && branches
    ? { ...options, chips: [...options?.chips ?? [], { id: "matters", label: props.matters?.title ?? tr("standing.matters.title"), kinds: ["matter"] }] }
    : options), [options, branches, !!state.matters?.length, props.matters?.title, locale]);
  const history = useStandingHistory(stream, today, kinds, found);

  const root = useRef<HTMLDivElement>(null);
  const width = useElementWidth(root);
  const phone = useShellMode() !== "wide";
  const [rem] = useState(() => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
  const beside = width === null || width >= WIDE_REM * rem;
  // What stands behind ⋯: one page, and the pages under it. Beside the conversation where there is room, else in its place.
  const isMore = (id: string): boolean => !!views?.more && (id === views.more || !!views.items.find((item) => item.id === id)?.tucked);
  const more = !!views && isMore(views.current) ? views.items.find(({ id }) => id === views.current)! : null;
  /** The view it was opened from: it leads back there. */
  const cameFrom = useRef<string | null>(null);
  if (views && !more) cameFrom.current = views.current;
  const from = views && (views.items.some(({ id }) => id === cameFrom.current) ? cameFrom.current! : views.items[0]!.id);
  const column = !!more && beside;
  const current = column ? from! : views?.current;
  const talking = !views || current === views.items[0]!.id;

  const scroll = useRef<StandingScroll | null>(null);
  const landing = useRef<Landing | null>(null);
  const [, draw] = useReducer((count: number) => count + 1, 0);
  const [place, setPlace] = useState<StandingScrollState>({ endHidden: false, day: null });

  // ---- today ----
  const [above, setAbove] = useState(false);
  const folds = useMemo(() => (bubbles && remember ? foldedDays(remember) : null), [bubbles, remember]);
  const page = state.entries.get(today) ?? NONE;
  const entries = useMemo(() => withLive(page, talk.live, state.outgoing), [page, talk.live, state.outgoing]);
  const shown = useMemo(() => arrange?.(entries) ?? entries, [arrange, entries]);
  const asked = talk.permissions.length + talk.questions.length + talk.secrets.length > 0;
  const [expecting, setExpecting] = useState(false);
  const answered = shown.findLast((entry) => entry.kind === "you" || entry.kind === "them")?.kind !== "you";
  useEffect(() => {
    if (!expecting) return;
    if (talk.working || answered) { setExpecting(false); return; }
    const timer = setTimeout(() => setExpecting(false), EXPECT_MS);
    return () => clearTimeout(timer);
  }, [expecting, talk.working, answered]);

  // What came below while the reader was further up.
  const told = useMemo(() => shown.filter((entry) => entry.kind !== "you" && kinds[entry.kind] && !kinds[entry.kind]!.quiet).map(entryKey), [shown, kinds]);
  const read = useRef(new Set<string>());
  useLayoutEffect(() => { if (!place.endHidden) read.current = new Set(told); }, [place.endHidden, told]);
  const news = place.endHidden ? told.filter((key) => !read.current.has(key)).length : 0;

  // ---- a visit ----
  const visible = useVisible();
  const hiddenAt = useRef<number | null>(null);
  useEffect(() => { quietly(stream.enter()); }, [stream]);
  // Whoever leaves the page has left the conversation: it opens at its newest again.
  useEffect(() => () => { stream.place = null; }, [stream]);
  useEffect(() => {
    if (!visible) { hiddenAt.current = Date.now(); return; }
    if (hiddenAt.current === null) return;
    const long = Date.now() - hiddenAt.current > AWAY_MS;
    hiddenAt.current = null;
    quietly(long ? stream.enter() : stream.refresh());
  }, [stream, visible]);
  const offline = useOffline();
  const wasOffline = useRef(offline);

  // ---- what branches off ----
  const [list, setList] = useState<"open" | "leaving" | null>(null);
  const listId = useId();
  const door = useRef<HTMLButtonElement>(null);
  const at = useMatterPlace((id) => branches && !!state.matters?.some((matter) => matter.id === id));
  /** The next words go to a matter, or begin one. */
  const [aim, setAim] = useState<{ matter: string } | "new" | null>(null);
  const [spoken, setSpoken] = useState(0);
  const matters = useMatters(stream, state.matters, props.matters, offline, list === "open" || (at.page !== null && !beside), beside, at, (item) => {
    if (at.page === item.matter.id) { setSpoken((n) => n + 1); return; }
    own?.chip?.onRemove();
    setAim({ matter: item.matter.id });
    focusField.current = true;
  }, state.notes);
  const paged = (at.page && matters?.byId.get(at.page)) || null;
  // Its neighbours stay in the order they had when it was opened, whatever is decided meanwhile.
  const row = useRef<readonly string[]>([]);
  if (!paged) row.current = [];
  else {
    const open = matterGroups(matters!.items).filter(({ turn }) => turn !== "over").flatMap(({ items }) => items.map(({ matter }) => matter.id));
    row.current = row.current.length ? [...row.current, ...open.filter((id) => !row.current.includes(id))] : open;
  }
  const seat = paged ? row.current.indexOf(paged.matter.id) : -1;
  const among = seat < 0 ? null : { number: seat + 1, total: row.current.length, before: row.current[seat - 1] ?? null, after: row.current[seat + 1] ?? null };
    // It goes back into its line before it is taken away.
  const [returns, setReturns] = useState<string | null>(null);
  const open = useRef<{ id: string; among: typeof among } | null>(null);
  if (paged) { open.current = { id: paged.matter.id, among }; if (returns) setReturns(null); }
  else if (open.current && !returns) {
    if (!beside && !motionIsReduced()) setReturns(open.current.id);
    else open.current = null;
  }
  const homeward = (!paged && returns && matters?.byId.get(returns)) || null;
  const onReturned = useCallback(() => { open.current = null; setReturns(null); }, []);
  const closePage = useCallback(() => at.close(), [at.close]);
  const left = useRef<string | null>(null);
  useLayoutEffect(() => {
    // Back on the line it was opened from.
    const was = left.current;
    left.current = paged?.matter.id ?? null;
    if (!was || paged || (document.activeElement && document.activeElement !== document.body && !document.activeElement.closest(".matter-page"))) return;
    const lines = [...root.current?.querySelectorAll<HTMLElement>(".matter") ?? []].filter((line) => line.dataset.of === was);
    (lines.find((line) => line.closest(".matters")) ?? lines.at(-1))?.querySelector<HTMLElement>(".matter-open")?.focus({ preventScroll: true });
  });
  const listed = talking && !!matters?.items.length ? list : null;
  const closeList = useCallback(() => {
    if (door.current?.closest(".standing")?.querySelector(".matters")?.contains(document.activeElement)) door.current.focus({ preventScroll: true });
    setList((was) => (was === "open" ? (motionIsReduced() ? null : "leaving") : was));
  }, []);
  useEffect(() => {
    if (list !== "leaving") return;
    const timer = setTimeout(() => setList(null), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [list]);
  useEffect(() => {
    if (wasOffline.current && !offline) quietly(stream.refresh());
    wasOffline.current = offline;
  }, [stream, offline]);
  useEffect(() => {
    if (state.phase !== "ready") return;
    const timer = setTimeout(() => quietly(stream.refresh()), Math.max(0, startOfDay(shiftDay(state.today, 1), state.timeZone) - stream.now()) + 1_000);
    return () => clearTimeout(timer);
  }, [stream, state.phase, state.today, state.timeZone]);

  // ---- the person's words ----
  /** What leaves stands still before anybody else hears the word. Of two it is not known which: both do. */
  const halt = (text: string, to?: MatterItem): Promise<unknown> => {
    const held = isStop(text) ? matters?.holds.held.filter(({ matter }) => !to || matter.id === to.matter.id) ?? [] : [];
    if (!held.length) return Promise.resolve();
    return Promise.race([Promise.all(held.map((item) => matters!.holds.act(item, "stop"))), new Promise((done) => setTimeout(done, HALT_MS))]);
  };
  const [draft, setDraft] = useState(stream.draft);
  stream.draft = draft;
  const [files, setFiles] = useState(stream.files);
  stream.files = files;
  const [hint, setHint] = useState<string | null>(null);
  const [questions, setQuestions] = useState(0);
  const field = useRef<HTMLTextAreaElement | null>(null);
  const focusField = useRef(false);
  const acting = useMemo(createActing, []);

  const say = useCallback((text: string, { attachments, deliver }: StandingSending = {}) => {
    const { talk: voice } = latest.current;
    if (!text.trim() && !attachments?.length) return;
    voice.warm();
    acting.set(null);
    closeList();
    setHint(null);
    setExpecting(true);
    void stream.say({ text, ...(attachments?.length ? { attachments } : {}) }, async (id) => {
      await whenOnline();
      // Taken back while it waited for the network.
      if (!stream.getState().outgoing.some((words) => words.id === id)) return;
      return deliver ? deliver(id) : latest.current.send(text, id, attachments);
    }).then((sent) => { if (!sent) setExpecting(false); });
    // The pressed answer is gone; the keyboard's place is the composer, a finger's is what was said.
    if (primaryPointerIsFine()) field.current?.focus({ preventScroll: true });
  }, [stream, acting, closeList]);

  const onRetry = useCallback(() => {
    const { talk: voice, retry } = latest.current;
    const words = stream.getState().entries.get(stream.getState().today)?.findLast((entry) => entry.kind === "you");
    voice.warm();
    setExpecting(true);
    const again = retry ? retry() : voice.sessionId && words
      ? sendMessage(words.text ?? "", undefined, undefined, {
        targetSessionId: voice.sessionId, hiddenUserMessage: true, ...(words.attachments?.length ? { attachments: words.attachments } : {}),
      })
      : Promise.resolve(false);
    again.then((done) => { if (done === false) setExpecting(false); }, () => setExpecting(false));
  }, [stream]);

  const talkingNow = useRef(talking);
  talkingNow.current = talking;
  const toConversation = useCallback(() => {
    if (!talkingNow.current) latest.current.views!.onChange(latest.current.views!.items[0]!.id);
  }, []);
  const compose = useCallback((next: { text?: string; hint?: string } = {}) => {
    toConversation();
    // History may have been covering the field (it lies beside it only where there is room).
    if (!beside) history.setOpen(false);
    if (next.text) setDraft((now) => (now.trim() ? `${now.trimEnd()}\n\n${next.text}` : next.text!));
    if (next.hint) setHint(next.hint);
    focusField.current = true;
    draw();
  }, [toConversation, beside]);
  useLayoutEffect(() => {
    if (!focusField.current || !field.current) return;
    focusField.current = false;
    field.current.focus({ preventScroll: true });
    field.current.setSelectionRange(field.current.value.length, field.current.value.length);
  });

  // ---- moving in time ----
  const [away, setAway] = useState<{ back: StandingReturn; day: string; index: number | null } | null>(null);
  const before = useRef<Before | null>(null);

  const jump = useCallback(async (to: StandingTarget, back?: StandingReturn, index: number | null = null) => {
    // Several jumps in a row lead back to where the first one began.
    if (back) before.current ??= { spot: scroll.current ? scroll.current.spot() : stream.place, open: stream.getState().open };
    toConversation();
    closeList();
    clearFound();
    if (!(await stream.reveal(to.day, to.part).catch(() => false))) return false;
    if (back) setAway({ back, day: to.day, index });
    return new Promise<boolean>((done) => {
      landing.current?.done(false);
      const goal: Landing = { target: to, done };
      landing.current = goal;
      setTimeout(() => {
        if (landing.current !== goal) return;
        landing.current = null;
        done(false);
      }, LANDING_MS);
      draw();
    });
  }, [stream, toConversation, closeList]);

  /** What the jumps had opened is folded again, and the reader is where they were before them, or at the end. */
  const endJumps = useCallback((toEnd = false) => {
    const from = before.current;
    before.current = null;
    clearFound();
    setAway(null);
    if (!from) return;
    const spot = toEnd ? null : from.spot;
    stream.refold(from.open);
    stream.place = spot && { ...spot, at: Date.now() };
    landing.current = null;
    returning.current = { ...from, spot };
  }, [stream]);
  const goBack = useCallback(() => {
    endJumps();
    away?.back.go();
  }, [endJumps, away]);
  const returning = useRef<Before | null>(null);
  // Once the parts a jump had opened are closed again.
  useLayoutEffect(() => {
    const to = returning.current;
    if (!to || !scroll.current) return;
    returning.current = null;
    if (!to.spot || !scroll.current.restore(to.spot)) scroll.current.follow();
  });

  const toLatest = (): void => {
    if (away) endJumps(true); else scroll.current?.toEnd();
    // The button goes with the press: the focus it had goes to the last message.
    const last = [...root.current!.querySelectorAll<HTMLElement>(".standing-stream [data-holds]")].at(-1);
    if (!last || !document.activeElement?.closest(".standing-pills")) return;
    last.tabIndex = -1;
    last.focus({ preventScroll: true });
  };

  const openHistory = useCallback((query?: string) => {
    if (query !== undefined) history.setQuery(query);
    history.setOpen(true);
  }, []);
  const toSearch = useMemo<StandingReturn>(() => ({ label: "", go: () => history.setOpen(true) }), []);
  const pick = (hit: StandingHitDto, index: number | null): void => {
    history.setPicked(index === null ? null : { id: hit.id, index });
    if (!beside) history.setOpen(false);
    quietly(jump({ day: hit.day, id: hit.id, words: hit.ranges.map(([from, to]) => hit.snippet.slice(from, to)) }, toSearch, index));
  };
  const visit = (to: StandingTarget): void => {
    if (!beside) history.setOpen(false);
    quietly(jump(to, toSearch));
  };
  const step = async (by: number): Promise<void> => {
    if (away?.index == null) return;
    const index = away.index + by;
    const hits = index < (history.found?.hits.length ?? 0) ? history.found!.hits : await history.more().catch(() => []);
    if (hits[index]) pick(hits[index], index);
  };

  // The owner sends the reader somewhere: a link, a notification, a page beside the stream.
  useEffect(() => { if (target) quietly(jump(target, target.back)); }, [target, jump]);

  // Or to the end: a notification is about the newest. What came with it may
  // still be on its way, so the end is kept until this reading is here.
  const ending = useRef<object | null>(props.latest ?? null);
  const newest = props.latest;
  useEffect(() => {
    if (!newest) return;
    const mine = ending.current = {};
    toConversation();
    closeList();
    at.close();
    if (!beside) history.setOpen(false);
    before.current = null;
    setAway(null);
    landing.current?.done(false);
    landing.current = null;
    stream.place = null;
    // Not drawn yet: it opens at the end by itself (StandingPane).
    scroll.current?.follow();
    draw();
    void stream.refresh().catch(() => undefined).then(() => {
      // After the drawing of what this reading brought.
      setTimeout(() => { if (ending.current === mine) ending.current = null; });
    });
  }, [newest]);

  // Or to a matter, or to the list of them: a notice. What is over by now is known only after a new reading.
  const show = props.matters?.show;
  const shows = useRef<object | null>(null);
  const [due, setDue] = useState<{ stream: StandingProps["stream"]; id: string | null } | null>(null);
  useEffect(() => () => { shows.current = null; }, [stream]);
  useEffect(() => {
    if (!show) return;
    const mine = shows.current = {};
    const id = show === "list" ? null : show.id;
    const known = !!stream.getState().matters?.some((matter) => id === null || matter.id === id);
    toConversation();
    if (!beside) history.setOpen(false);
    const news = stream.refresh().catch(() => undefined);
    void Promise.race([news, ...(known ? [new Promise((done) => setTimeout(done, NEWS_MS))] : [])]).then(() => {
      if (shows.current === mine) setDue({ stream, id });
    });
  }, [show]);
  useEffect(() => {
    if (!due) return;
    setDue(null);
    if (due.stream !== stream) return;
    const item = due.id === null ? undefined : matters?.byId.get(due.id);
    if (item && item.move.state !== "closed") { at.open(item.matter.id); return; }
    if (due.id !== null || !beside) at.close();
    if (due.id !== null || !matters?.items.length) { closeList(); scroll.current?.follow(); return; }
    acting.set(null);
    setList("open");
    door.current?.focus({ preventScroll: true });
  }, [due]);

  const hold = useCallback((element: Element) => scroll.current?.hold(element), []);
  const asking = useCallback(() => {
    setQuestions((n) => n + 1);
    return () => setQuestions((n) => n - 1);
  }, []);
  // The chat behind one message, whole, over the conversation.
  const [peeked, setPeeked] = useState<StandingPeeked | null>(null);
  const chatsNow = useRef(chats);
  chatsNow.current = chats;
  const whole = useCallback<StandingContextValue["whole"]>((entry) => {
    const sessionId = chatsNow.current?.of(entry);
    return sessionId ? (from, passage) => {
      acting.set(null);
      setPeeked({ entry, sessionId, from, ...(passage ? { passage } : {}) });
    } : null;
  }, [acting]);
  const chatField = !!own?.chat;
  const value = useMemo<StandingContextValue>(
    () => ({ stream, who, kinds, labels, projectId, say, compose, hint: setHint, jump: (to, back) => jump(to, back), openHistory, hold, asking, acting, whole, detailed, bubbles, chatField }),
    [stream, who, kinds, labels, projectId, say, compose, jump, openHistory, hold, asking, acting, whole, detailed, bubbles, chatField],
  );

  // ---- keys ----
  const covered = !!over;
  // The view beside the conversation lies over it, so the reader's place and the words begun stay.
  const main = useRef<HTMLDivElement>(null);
  const talkPage = useRef<HTMLDivElement>(null);
  const sidePage = useRef<HTMLDivElement>(null);
  const viewsAt = useRef<HTMLElement>(null);
  const aside = !!views?.beside && current === views.beside;
  const { moving, owns } = useSidePage({
    enabled: !!views?.beside && (talking || aside) && !covered && !paged && !listed && !history.open,
    open: aside,
    marker: { element: () => viewsAt.current, property: "--standing-at" },
    surface: () => main.current, first: () => talkPage.current, side: () => sidePage.current,
    onChange: (open) => { if (open) views!.onChange(views!.beside!); else toConversation(); },
  });
  useBackStep(covered, onOverBack);
  // ⋯ and its page. A page under it leads back to it, and it leads back to where it was opened.
  const moreSign = useRef<HTMLButtonElement>(null);
  const morePage = useRef<HTMLDivElement>(null);
  const closeMore = (): void => views!.onChange(more!.id === views!.more ? from! : views!.more!);
  const moreShown = !!more && !(column && (history.open || paged));
  const pressMore = (): void => {
    acting.set(null);
    closeList();
    if (moreShown) { views!.onChange(from!); return; }
    // What covers it goes; what was open in it is still open.
    history.setOpen(false);
    closePage();
    if (!more) views!.onChange(views!.more!);
  };
  const wasMore = useRef(more?.id ?? null);
  useLayoutEffect(() => {
    const was = wasMore.current;
    const now = more?.id ?? null;
    wasMore.current = now;
    if (was === now) return;
    const focused = document.activeElement;
    // The keyboard's place goes with the page, unless it is already somewhere else.
    if (focused && focused !== document.body && focused.isConnected && !morePage.current?.contains(focused)) return;
    if (now && now !== views!.more) morePage.current?.querySelector<HTMLElement>(".standing-more-back")?.focus({ preventScroll: true });
    else if (now && was) [...morePage.current?.querySelectorAll<HTMLElement>("[data-leads]") ?? []].find((row) => row.dataset.leads === was)?.focus();
    else if (was) moreSign.current?.focus({ preventScroll: true });
  });
  const close = useRef<(() => boolean) | null>(null);
  close.current = () => {
    if (acting.get()) { acting.set(null); return true; }
    if (paged) { closePage(); return true; }
    if (listed === "open") { closeList(); return true; }
    if (more && (!column || morePage.current?.contains(document.activeElement) || document.activeElement === moreSign.current)) { closeMore(); return true; }
    if (away && talking) { goBack(); return true; }
    return false;
  };
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent): void => {
      const page = root.current;
      if (!page?.isConnected || page.getClientRects().length === 0 || event.defaultPrevented) return;
      const inside = page.contains(document.activeElement) || document.activeElement === document.body;
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.code === "KeyF" && inside && !covered) {
        // The second press is the browser's own search.
        if (document.activeElement?.closest(".standing-history")) return;
        event.preventDefault();
        openHistory();
        requestAnimationFrame(() => page.querySelector<HTMLInputElement>(".standing-history input")?.focus());
      } else if (event.key === "Escape" && inside && close.current?.()) {
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openHistory, covered]);
  useEffect(() => {
    // Escape inside a question of a matter: it is the page's, not the card's.
    const page = root.current!;
    const onEscape = (): void => { close.current?.(); };
    page.addEventListener("matter-escape", onEscape);
    return () => page.removeEventListener("matter-escape", onEscape);
  }, []);
  const lent = useWindowBack(paged && !beside ? closePage : listed === "open" ? closeList : more && !column ? closeMore : away && talking ? goBack : !talking ? toConversation : null);

  // ---- the page ----
  const aimed = aim && aim !== "new" ? matters?.byId.get(aim.matter) : undefined;
  const aims = !!matters && (aim === "new" || !!aimed);
  // The owner's own way for these words and this one exclude each other.
  const ownChip = !!own?.chip;
  const hadChip = useRef(ownChip);
  useEffect(() => {
    if (ownChip && !hadChip.current) setAim(null);
    // What the field asked for goes with the way it was asked for.
    if (!ownChip && hadChip.current) setHint(null);
    hadChip.current = ownChip;
  }, [ownChip]);
  const [missed, setMissed] = useState(false);
  const branch = tr(matters?.informal ? "standing.aim.new.informal" : "standing.aim.new");
  const menuOf = (): ThreadWordsProps["menu"] => {
    if (!matters) return own?.menu;
    const entry: MenuEntry = {
      id: "matter", icon: BranchIcon, label: branch, ...(files.length ? { disabled: true, detail: tr("standing.aim.noFiles") } : {}),
      onSelect: () => { own?.chip?.onRemove(); setAim("new"); focusField.current = true; draw(); },
    };
    return { label: own?.menu?.label ?? tr("standing.aim.menu"), entries: [entry, ...own?.menu?.entries ?? []] };
  };
  const toMatter = (text: string): void => {
    const to = aimed;
    const with_ = files;
    setDraft(""); setFiles([]); setAim(null); setMissed(false);
    void (to ? halt(text, to).then(() => tellMatter(to, text, with_)) : stream.startMatter(text)).then(() => stream.refresh().catch(() => undefined), () => {
      // Nothing is lost: the words come back to the field with where they were to go.
      setDraft((now) => (now.trim() ? `${text}\n\n${now}` : text));
      setFiles(with_); setAim(to ? { matter: to.matter.id } : "new"); setMissed(true);
    });
  };
  const input: ThreadWordsProps = {
    value: draft, onChange: setDraft, inputRef: field, label: placeholder,
    placeholder: hint ?? (questions > 0 ? tr("standing.ownWords") : placeholder),
    ...(maxLength ? { maxLength } : {}),
    ...(inbox ? { files: { ...inbox, ...(aim === "new" ? { off: tr("standing.aim.noFiles") } : {}), value: files, onChange: setFiles, dropOn: root } } : {}),
    ...(menuOf() ? { menu: menuOf()! } : {}), ...(own?.lastSent ? { lastSent: own.lastSent } : {}),
    chip: aims
      ? { icon: aimed ? ReplyIcon : BranchIcon, label: aimed?.matter.title ?? branch, removeLabel: tr("standing.aim.off"), onRemove: () => { setAim(null); setMissed(false); } }
      : own?.chip ?? null, disabled: own?.disabled ?? false,
    onSend: (text) => {
      if (aims) { toMatter(text); return; }
      const how = own?.take?.(text, files);
      setDraft("");
      setFiles([]);
      setMissed(false);
      if (how?.aside) {
        const with_ = files;
        how.aside().catch(() => { setDraft((now) => (now.trim() ? `${text}\n\n${now}` : text)); setFiles(with_); setMissed(true); });
        return;
      }
      const words = files.length ? { attachments: files, ...how } : how;
      if (isStop(text) && matters?.holds.held.length) void halt(text).then(() => say(text, words));
      else say(text, words);
    },
  };
  const hits = history.found?.hits.length ?? 0;
  const bar: StandingAway | null = away && {
    label: away.back.label || tr(history.open ? "standing.goBack" : "standing.toSearch"),
    onBack: goBack,
    date: labels.date(away.day),
    ...(away.index === null ? {} : {
      among: {
        number: away.index + 1, total: history.total,
        earlier: away.index + 1 < hits || history.found?.before ? () => void step(1) : null,
        later: away.index > 0 ? () => void step(-1) : null,
      },
    }),
  };
  const closeHistory = (): void => history.setOpen(false);
  const onKeyDown = historyKeys(history, pick, closeHistory);
  const sheet = history.open && phone && !beside;
  const panel = history.open && (
    <StandingHistoryPanel
      history={history} state={state} today={today} options={found} gist={gist} onPick={pick} {...(sheet ? {} : { onKeyDown })}
      onDay={(day) => visit({ day })} onPart={(span: StandingSpan) => visit({ day: span.days.at(-1)!.day, part: span.key })}
    />
  );
  const historyTitle = tr("standing.history");
  // Signs share the name's line: where it is short, search is the menu's first word.
  const signs = !!views?.items.every(({ icon }) => icon);
  const tucked = signs && !beside;
  // There the head floats over the stream, as every chat's does on a phone: two islands of the shell's glass.
  const islands = tucked;
  const island = islands ? " ui-glass-island ui-glass-island--chrome" : "";
  const shownViews = views?.items.filter((item) => !item.tucked) ?? [];
  const tuckedViews = views?.items.filter((item) => item.tucked) ?? [];
  const entriesOfMenu: readonly MenuEntry[] = [
    ...(tucked ? [{ id: "search", label: historyTitle, icon: SearchIcon, onSelect: () => openHistory() } satisfies MenuEntry] : []),
    ...tuckedViews.map(({ id, label, icon, detail }): MenuEntry => ({
      id: `view-${id}`, label, ...(icon ? { icon } : {}), ...(detail ? { detail } : {}), onSelect: () => views!.onChange(id),
    })),
    ...(tuckedViews.length && menu?.length ? ["separator" as const] : []),
    ...menu ?? [],
  ];
  const opened = views?.more ? undefined : tuckedViews.find(({ id }) => id === views!.current);
  const working = (talk.working || expecting) && !asked;
  // The live line tells it at the end of today; from anywhere else the name does.
  const doing = working && (!talking || place.endHidden) ? talk.doing ?? thinking : null;
  // Who waits comes before what is on the way, and both before the owner's own words.
  const yours = matters?.items.filter(({ move }) => move.turn === "you").length ?? 0;
  const busy = matters?.items.filter(({ move }) => move.turn === "it").length ?? 0;
  // Said shorter where the name has little room: who waits, then only how many.
  const counts = [
    ...(yours ? [{ long: tr(matters!.informal ? "standing.matters.countYou.informal" : "standing.matters.countYou", { count: yours }), short: tr("standing.matters.countShort", { count: yours }) }] : []),
    ...(busy ? [{ long: tr(yours ? "standing.matters.countAlso" : "standing.matters.countIt", { count: busy }), short: null }] : []),
  ];
  const words = offline ? tr("standing.offline") : waits && status ? status : doing ?? (counts.length ? (
    <>
      <span data-short={counts[0]!.short ?? undefined}><span>{counts[0]!.long}</span></span>
      {counts[1] && <span className="standing-status-more">, {counts[1].long}</span>}
    </>
  ) : status);
  // What the mark does: one look, five ways to be.
  const [listens, setListens] = useState(false);
  const life = offline ? "rest" : working ? (talk.writing !== null || talk.writes ? "write" : "read") : listens ? "listen" : asked || yours > 0 ? "wait" : "rest";
  const hasMatters = !!matters?.items.length;
  // A view from the menu has no sign of its own in the head: its name stands under who it is about.
  const line = opened && !offline && !(waits && status) ? opened.label : words ?? (hasMatters ? matters!.title : undefined);
  // In the islands there are signs alone; these two are said nowhere else.
  const says = offline || !!opened;
  const onPage = paged ?? homeward;
  const pageOf = (wide: boolean) => (onPage && wide === beside ? (
    <MatterPage
      item={onPage} matters={matters!} among={paged ? among : open.current?.among ?? null} returns={!paged} onReturned={onReturned} beside={beside} lent={lent} spoken={spoken} onBack={closePage} onTurn={at.turn}
      back={listed === "open" && !beside ? matters!.title : views?.items[0]!.label ?? tr("standing.page.back")}
    />
  ) : null);
  // Its own first line says where a page under ⋯ leads back to.
  const moreContent = more && (
    <>
      {more.id !== views!.more && (
        <div className="standing-more-head">
          {!lent && <IconButton size="lg" className="standing-more-back" icon={BackIcon} label={tr("common.back")} onClick={closeMore} />}
          <h2>{more.label}</h2>
        </div>
      )}
      {views!.render(more.id, column)}
    </>
  );
  const inked = !offline && (waits ? !!status : !doing && yours > 0);
  const toAwaited = awaits ? () => void jump({ day: awaits.day ?? today, id: awaits.id }) : undefined;
  const leads = !offline && waits && status ? awaits?.inStatus : undefined;
  return (
    <StandingProvider value={value}>
      <MattersProvider value={matters}>
      <div ref={root} className={`standing${className ? ` ${className}` : ""}`} data-kind={kind} data-bubbles={bubbles || undefined} data-tint={tint} data-list={listed ?? undefined} data-islands={islands || undefined}
        data-life={life} data-still={(talking && place.endHidden) || undefined}
        onFocus={(event) => { if ((event.target as Element).closest(".standing-compose, .matter-dock")) setListens(true); }}
        onBlur={(event) => { if (!(event.relatedTarget as Element | null)?.closest?.(".standing-compose, .matter-dock")) setListens(false); }}
      >
        <header className="standing-head" inert={covered || (!!paged && !beside)}>
          <div className="standing-head-inner" data-views={views ? (signs ? "icons" : "") : undefined}>
            <div className={`standing-id${island}`}>
              {headStart}
              <div className="standing-who" data-door={hasMatters || undefined}>
                <span className="standing-ringed">{createElement(who.mark, { working })}{matters && <MatterRing items={matters.items} />}</span>
                <div className="standing-titles" data-says={says || undefined}>
                  <h1 className="standing-name">{who.name}</h1>
                  {line && (
                    <p className="standing-status" data-waits={inked || undefined} data-leads={!!leads || undefined}>
                      {leads ? <button type="button" title={status} onClick={toAwaited}><span data-short={leads}><span dir="auto">{line}</span></span></button> : line}{hasMatters && <Icon icon={ChevronDownIcon} size="sm" />}
                    </p>
                  )}
                </div>
                {hasMatters && (
                  <button
                    ref={door} type="button" className="standing-door" aria-label={matters!.title} aria-expanded={listed === "open"}
                    aria-controls={listed ? listId : undefined}
                    onClick={() => {
                      if (listed === "open") { closeList(); return; }
                      toConversation();
                      acting.set(null);
                      setList("open");
                    }}
                  />
                )}
              </div>
            </div>
            <div className={`standing-signs${island}`}>
              {views && (
                <nav ref={viewsAt} className="standing-views" aria-label={views.label} data-at={more && !column ? shownViews.length : shownViews.findIndex(({ id }) => id === current)} data-moving={moving || undefined}>
                  {islands && shownViews.length === 2 && <span className="standing-flow" aria-hidden="true" />}
                  {shownViews.map(({ id, label, icon, marked }) => (
                    <button
                      key={id} type="button" className="standing-view" data-guide={`view:${id}`} aria-current={id === current ? "page" : undefined} data-marked={marked || undefined}
                      {...(icon ? { "aria-label": label, title: label } : {})} onClick={() => views.onChange(id)}
                    >{icon ? <Icon icon={icon} size="lg" /> : label}</button>
                  ))}
                </nav>
              )}
              <div className="standing-actions" data-marked={tuckedViews.some(({ marked }) => marked) || undefined}>
                {!tucked && <IconButton size="lg" icon={SearchIcon} label={historyTitle} aria-expanded={history.open} onClick={() => history.setOpen(!history.open)} />}
                {views?.more ? (
                  <IconButton
                    ref={moreSign} size="lg" className="standing-more-sign" data-guide="view:more" icon={MoreIcon} label={views.items.find(({ id }) => id === views.more)!.label}
                    aria-expanded={moreShown} onClick={pressMore}
                  />
                ) : !!entriesOfMenu.length && (
                  <Menu label={tr("standing.more")} entries={entriesOfMenu} align="end">
                    {(trigger) => <IconButton size="lg" icon={MoreIcon} label={tr("standing.more")} {...trigger} />}
                  </Menu>
                )}
              </div>
            </div>
          </div>
        </header>
        <div className="standing-body" inert={covered || (!!paged && !beside)}>
          <div ref={main} className="standing-main widget-conversation" inert={!!panel && !sheet && !beside} data-moving={moving || undefined} {...owns}>
            {(talking || aside) && (
              <div ref={talkPage} className="standing-talk" inert={!talking}>
                <div className="standing-stage">
                <div className="standing-under" inert={listed === "open"}>
                <StandingPane
                  state={state} today={today} shown={shown} talk={talk} thinking={thinking} lead={lead} gist={gist} empty={empty} awaits={awaits}
                  asked={asked} expecting={expecting} scroll={scroll} landing={landing} ending={ending} onPlace={setPlace} onAbove={setAbove} place={place} onRetry={onRetry} folds={folds}
                />
                </div>
                {listed && (
                  <MatterList
                    id={listId} matters={matters!} leaving={listed === "leaving"}
                    onOlder={() => { closeList(); history.setChip("matters"); openHistory(""); }}
                  />
                )}
                </div>
                <StandingDock
                  latest={!listed && place.endHidden} news={news} onLatest={toLatest} away={bar}
                  awaited={awaits && toAwaited && above && !listed && !away ? { label: awaits.label, onGo: toAwaited } : null}
                  talk={talk} cards={missed ? <>{cards}<StandingMishap>{tr("standing.notSent")}</StandingMishap></> : cards} input={input} config={own?.chat?.config} entryActions={entryActions} details={details}
                />
              </div>
            )}
            {(aside || moving) && (
              <div key="beside" ref={sidePage} className="standing-scroll standing-side-page" inert={!aside}><div className="standing-column standing-page">{views!.render(views!.beside!, false)}</div></div>
            )}
            {!talking && !aside && (
              <div key={current} className="standing-scroll" ref={more ? morePage : undefined}><div className="standing-column standing-page" data-more={!!more || undefined}>{more ? moreContent : views!.render(current!, false)}</div></div>
            )}
          </div>
          {panel && !sheet ? (
            <aside className="standing-side" aria-label={tr("standing.historyTitle")}>
              <div className="standing-side-head">
                <h2 className="standing-side-title">{tr("standing.historyTitle")}</h2>
                <IconButton size="lg" icon={CloseIcon} label={tr("common.close")} onClick={closeHistory} />
              </div>
              {panel}
            </aside>
          ) : pageOf(true) ?? (column ? (
            <aside key={more!.id} ref={morePage} className="standing-side" data-more aria-label={more!.label}>{moreContent}</aside>
          ) : side && (
            <aside className="standing-side" data-own aria-label={side.title}>
              <div className="standing-side-head">
                <h2 className="standing-side-title">{side.title}</h2>
                {side.onClose && <IconButton size="lg" icon={CloseIcon} label={tr("common.close")} onClick={side.onClose} />}
              </div>
              {side.content}
            </aside>
          ))}
        </div>
        {sheet && (
          <Sheet
            title={tr("standing.historyTitle")} size="tall" className="standing-sheet" onClose={closeHistory}
            search={{ value: history.query, onChange: history.setQuery, placeholder: tr("standing.search.placeholder"), ariaLabel: tr("standing.search.label"), onKeyDown }}
          >{panel}</Sheet>
        )}
        {pageOf(false)}
        {matters && branches && (
          <>
            {matters.holds.watched.map((item) => <HoldWatch key={item.matter.id} item={item} />)}
            <HoldVoice matters={matters} time={{ labels, timeZone: state.timeZone, today: state.today }} />
            <HoldStrip matters={matters} root={root} time={{ labels, timeZone: state.timeZone, today: state.today }} />
          </>
        )}
        {over}
        {peeked && chats && (
          <StandingPeek
            key={`${peeked.sessionId}:${peeked.entry.id}`} peeked={peeked} onOpen={chats.open} onClose={() => setPeeked(null)}
            when={tr("standing.matter.dayAt", { day: labels.short(dayOf(peeked.entry.at, zone)), time: labels.time(peeked.entry.at) })}
          />
        )}
        {surfaces}
      </div>
      </MattersProvider>
    </StandingProvider>
  );
}
