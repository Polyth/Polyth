// The page of one matter: what it brought, and the place where the person's
// move can be made. The result stands still while the state changes: whatever
// comes and goes with a state is below it. The field takes any words, whole.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FocusEvent } from "react";
import { api } from "@polyth/session/web-api";
import { isLiveStatus, useBackgroundSessionFeed } from "../../../../apps/web/src/backgroundSessionFeed.ts";
import { tr } from "../../../../apps/web/src/i18n/index.ts";
import { MarkdownDoc, TextWithChats } from "../../../../apps/web/src/markdown.tsx";
import { primaryPointerIsFine } from "../../../../apps/web/src/responsiveShell.ts";
import { lastSeq, useSessionModel, useStore } from "../../../../apps/web/src/store.ts";
import { copyText } from "../../../../apps/web/src/utils.ts";
import LeanComposer from "../../../../apps/web/src/components/LeanComposer.tsx";
import {
  ArrowDownIcon, ArrowUpIcon, BackIcon, ChatIcon, CloseIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, BellIcon, BellOffIcon, CopyIcon, Icon, IconButton, Menu, MoreIcon,
  StopIcon, UndoIcon, type MenuEntry,
} from "../../../../apps/web/src/components/ui/index.ts";
import { dayOf } from "../../src/days.ts";
import { webLink } from "../../src/resultKinds.ts";
import { useStanding } from "../context.ts";
import { StandingMishap, StandingWait } from "../pieces.tsx";
import { useVisible } from "../Stream.tsx";
import { matterSteps, matterTalk, type MatterWords } from "./chat.ts";
import type { MatterItem } from "./groups.ts";
import { LateStep } from "./LateStep.tsx";
import { visitWords } from "./VisitView.tsx";
import { MatterSign } from "./MatterLine.tsx";
import { permissionWords } from "./ask.ts";
import { MatterNeed, yesTo } from "./MatterNeed.tsx";
import { CancelHold, earlyRead, holdNote, LeavingSay, leavingWords, OutgoingCard, refuseWords, useOutgoingContent, waitingWords } from "./HoldParts.tsx";
import { useOutgoing, useSlow } from "./holds.ts";
import { isHeld } from "../../src/leaving.ts";
import { actOf, hasNumbers, isSent, isThisLetter, nameOf } from "../../src/outgoing.ts";
import { isStop } from "../../src/stopWords.ts";
import { refreshBackgroundSession } from "../../../../apps/web/src/init.ts";
import { followPull, growMatter, lineInView, standing, type Growth } from "./grow.ts";
import { moveMatter } from "./motion.ts";
import { PressAct, PressButton } from "./press.tsx";
import { drawable, useMatterResults } from "./results.ts";
import { sayOf, trTo, type MatterTime } from "./say.ts";
import type { MatterAct, Matters } from "./state.ts";
import { objects, viewOf } from "./views.tsx";

/** Of the last talk, before the rest is asked for. */
const LAST_TALK = 4;
/** Longer than this a sentence would make a second line under the name. */
const ONE_LINE = 40;
const nothing = (): void => undefined;

interface Outgoing extends MatterWords { failed: boolean }

/** One line under the name in every state, so that the result below never moves by a line. */
function headOf(item: MatterItem, time: MatterTime, informal: boolean, picks: boolean): string {
  const { state } = item.move;
  // What it asks stands above the options themselves, when a line holds it.
  if (picks) return item.matter.line && item.matter.line.length <= ONE_LINE ? item.matter.line : trTo(informal, "standing.page.pick");
  if (state === "question") return trTo(informal, "standing.page.asks");
  const said = sayOf(item, time, informal);
  if (said.length <= ONE_LINE) return said;
  const short: Partial<Record<typeof state, string>> = {
    result: trTo(informal, "standing.page.ready"), working: tr("standing.matters.it"), waiting: trTo(informal, "standing.matter.waiting"),
    wakes: tr("standing.matter.wakes"), closed: tr("standing.matter.closed"), done: tr("standing.matter.done"), nothing: tr("standing.matter.nothing"), late: tr("standing.page.late"),
  };
  return short[state] ?? said;
}

/** Whether any of it is in view: a panel that is folded away shows nothing. */
function useOnScreen(of: { readonly current: Element | null }): boolean {
  const [seen, setSeen] = useState(typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined" || !of.current) return;
    const eye = new IntersectionObserver((all) => setSeen(!!all.at(-1)?.isIntersecting));
    eye.observe(of.current);
    return () => eye.disconnect();
  }, [of]);
  return seen;
}

export function MatterPage({ item, matters, among, returns, onReturned, back, beside, lent, onBack, onTurn, spoken }: {
  item: MatterItem;
  matters: Matters;
  /** Its number among the open ones, and its neighbours. */
  among: { number: number; total: number; before: string | null; after: string | null } | null;
  /** It is on its way back into its line; it can still be called back. */
  returns: boolean;
  onReturned(): void;
  /** Where Back leads: "Розмова". */
  back: string;
  /** The stream is seen next to it. */
  beside: boolean;
  /** The window draws Back itself. */
  lent: boolean;
  onBack(): void;
  onTurn(id: string): void;
  /** Grows when the person asked for the field. */
  spoken: number;
}) {
  const { stream, labels, who, projectId } = useStanding();
  const { matter, move, session } = item;
  const { id, sessionId } = matter;
  const { state, turn } = move;
  const { timeZone, today } = stream.getState();
  const time: MatterTime = { labels, timeZone, today };
  const visible = useVisible();
  const page = useRef<HTMLElement>(null);
  const feed = useBackgroundSessionFeed(visible ? sessionId : null, session);
  const model = useSessionModel(sessionId);
  const projectRoot = useStore((store) => store.projectRegistry.projects.find((project) => project.id === (session?.projectId ?? projectId))?.path ?? null);
  const note = matters.notes.get(id);
  const results = useMatterResults(stream, item, note?.edit);
  const { versions, newest, draft, behind } = results;

  // ---- which version ----
  const [shown, setShown] = useState<string | null>(null);
  const newestId = newest?.id;
  // A new version comes over the one that is looked at.
  useEffect(() => { setShown(null); }, [newestId]);
  const index = shown === null ? versions.length - 1 : versions.findIndex((one) => one.id === shown);
  const result = versions[index] ?? newest;
  const older = !!result && result.id !== newestId;
  const { words, answer } = useMemo(() => matterTalk(model.messages, matter.asked), [model.messages, model.version, matter.asked]);
  const steps = useMemo(() => matterSteps(model.messages, projectRoot), [model.messages, model.version, projectRoot]);
  /** What it declared, or its last words when it declared nothing. */
  const told = results.phase === "ready" && !newest && turn !== "it" && state !== "question" ? answer : null;
  const known = (kind: string): boolean => !!viewOf(kind, matters.views);
  const base = result ? drawable(result, known) : told ? { kind: "document", value: { text: told.text } } : null;
  const penned = !older && !!draft && !!base && draft.kind === result?.kind;
  const value = penned ? draft.value : base?.value;
  const view = base && viewOf(base.kind, matters.views);

  // ---- looked at ----
  // Read as an open chat is: only what is really on the screen, up to where it
  // has come to rest, and each new version as it comes.
  const onScreen = useOnScreen(page);
  const seq = useStore(() => lastSeq(sessionId));
  const point = isLiveStatus(session) ? `${sessionId}:${newestId ?? ""}` : `${sessionId}:${seq}`;
  const read = useRef("");
  const looks = visible && onScreen && !returns && seq > 0 && results.phase === "ready";
  useEffect(() => {
    if (!looks || read.current === point) return;
    read.current = point;
    api.markSessionRead(sessionId, lastSeq(sessionId)).catch(() => { if (read.current === point) read.current = ""; });
  }, [looks, point, sessionId]);

  // ---- what leaves it ----
  const { holds } = matters;
  const leaving = holds.of(id);
  const went = holds.went(id);
  const held = isHeld(leaving);
  const { shown: whole, old, again: readWhole } = useOutgoing(sessionId, leaving);
  // What the log tells of it stands at once; what its numbers mean comes into its place.
  const early = useMemo(() => (leaving && !whole && (leaving.state === "open" || isHeld(leaving)) ? earlyRead(leaving, model.messages) : null), [leaving, whole, model.messages]);
  const full = useOutgoingContent(whole, time);
  const first = useOutgoingContent(early, time, !!early && hasNumbers(early.tool, early.input!));
  const before = useOutgoingContent(whole?.before ?? null, time);
  const content = full ?? first;
  // The letter above is the very one that goes: it stands once.
  const letter = !!newest && !older && !draft && newest.kind === "letter";
  const same = !!content && !!newest && !older && !draft && isThisLetter(content, newest.value);
  /** Something of it waits for a press, runs, or has just gone. */
  const waits = leaving?.state === "open" || leaving?.state === "stopped";
  const unread = !!whole?.failed;
  /** Whether a letter of its own is the one that stands here is not known yet: nothing is drawn that may go again. */
  const drawn = whole ? !!content && !same && (!unread || content.facts.length > 0) : waits && !same && !(letter && isSent(leaving!.tool));
  const slow = useSlow(waits && (!whole || old));

  // ---- the choice ----
  const [picking, setPicking] = useState<string | null | undefined>(undefined);
  useEffect(() => { setPicking(undefined); }, [newestId, id]);
  const isOptions = base?.kind === "options";
  const chosen = isOptions ? (picking === undefined ? (typeof value?.chosen === "string" ? value.chosen : null) : picking) : null;
  const pending = state === "question" ? model.messages.find((message) => message.kind === "question" && message.status === "pending") : undefined;
  const items = isOptions ? objects(value?.items) : [];
  // The options are the answers to its question: they stand once.
  const picks = isOptions && !older && !chosen && pending?.kind === "question" && pending.questions.length === 1
    && (Array.isArray(pending.questions[0]!.options) ? pending.questions[0]!.options : []).length > 0
    && (pending.questions[0]!.options as unknown[]).every((option) => items.some((one) => one.title === (typeof option === "string" ? option : (option as { label?: unknown } | null)?.label)));
  /** One place at one time: it is booked by the matter, on a word of the person. */
  const isVisit = base?.kind === "visit";
  const condition = isVisit ? value?.condition : chosen ? items.find((one) => one.id === chosen)?.condition : undefined;

  // ---- what did not go through, and what words did not do ----
  const [fault, setFault] = useState<string | null>(null);
  const wants = model.permissions.find(({ status }) => status === "pending");
  const [byButton, setByButton] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setFault(null); setByButton(false); }, [id, state]);
  useEffect(() => { setProblem(null); }, [id, draft?.value]);
  const doing = async (work: () => Promise<unknown>, failed = tr("standing.matter.notKept")): Promise<boolean> => {
    setFault(null);
    setBusy(true);
    try { await work(); return true; } catch { setFault(failed); return false; } finally { setBusy(false); }
  };

  const tell = async (text: string): Promise<void> => {
    // Before any model hears them.
    if (held && isStop(text)) await holds.act(item, "stop");
    await matters.tell(item, text);
    stream.refresh().catch(nothing);
  };
  const choose = (option: string): void => {
    const name = String(items.find((one) => one.id === option)?.title ?? "");
    // Another one than was said before is a new thing they say.
    const before = typeof newest?.value.chosen === "string" && newest.value.chosen !== option;
    const says = before ? tr("standing.page.rather", { name }) : name;
    setPicking(option);
    void doing(async () => {
      const { said } = await results.choose(option, says);
      if (!said) await tell(says);
      // Their words stand on the page as soon as the chat has them.
      else await refreshBackgroundSession(sessionId).catch(nothing);
    }).then((done) => { if (!done) setPicking(undefined); });
  };
  const keep = (): void => {
    const wrong = view?.problem?.(value!) ?? null;
    if (wrong) { setProblem(wrong); return; }
    void doing(() => results.keep(), tr(behind ? "standing.matter.notKept" : "standing.result.notSaved"));
  };
  const act = (what: MatterAct): Promise<boolean> => doing(() => matters.act(item, what));

  // ---- the person's words ----
  const [outgoing, setOutgoing] = useState<readonly Outgoing[]>([]);
  useEffect(() => { setOutgoing([]); }, [id]);
  // Until its chat has them; the same words said twice stand twice.
  const underway = outgoing.filter((one) => !words.some(({ who: by, text, at }) => by === "you" && text.trim() === one.text.trim() && at >= one.at - 60_000));
  const deliver = (one: Outgoing): void => {
    setOutgoing((all) => [...all.filter((other) => other.id !== one.id), { ...one, failed: false }]);
    if (state === "permission" && !held) setByButton(true);
    tell(one.text).catch(() => setOutgoing((all) => all.map((other) => (other.id === one.id ? { ...other, failed: true } : other))));
  };
  const field = useRef<HTMLTextAreaElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const send = (text: string): void => {
    stream.note(id, { words: "" });
    deliver({ id: crypto.randomUUID(), who: "you", text, at: stream.now(), failed: false });
    requestAnimationFrame(() => end.current?.scrollIntoView({ block: "nearest" }));
    if (primaryPointerIsFine()) field.current?.focus({ preventScroll: true });
  };

  // ---- an agreed moment, and an answer from outside ----
  const [late, setLate] = useState(false);
  const [heard, setHeard] = useState(false);
  useEffect(() => { setLate(false); setHeard(false); }, [id, state]);
  const say = (text: string): void => deliver({ id: crypto.randomUUID(), who: "you", text, at: stream.now(), failed: false });
  const hear = (): void => { setHeard(true); field.current?.focus({ preventScroll: true }); };
  const saying = underway.some(({ failed }) => !failed);
  const onDay = state === "planned" && dayOf(move.at!, timeZone) === today && (!leaving || leaving.state === "gone");

  // ---- the keyboard's place ----
  const inside = useRef(false);
  const onFocus = (): void => { inside.current = true; };
  const onBlur = (event: FocusEvent): void => { if (event.relatedTarget) inside.current = event.currentTarget.contains(event.relatedTarget); };
  useLayoutEffect(() => {
    // The control that was pressed gave way to another state: its matter keeps the keyboard.
    // So does one that has just gone out: the last of the versions, the first of the matters.
    const active = document.activeElement;
    if (inside.current && (active === document.body || (active instanceof HTMLElement && active.matches(":disabled:not([aria-busy])") && page.current?.contains(active)))) heading.current?.focus({ preventScroll: true });
  });
  // ---- out of its line and back into it ----
  const growth = useRef<Growth | null>(null);
  const pulled = useRef(0);
  const ends = useRef(onReturned);
  ends.current = onReturned;
  const goes = useRef(false);
  const line = (): HTMLElement | null => lineInView(page.current?.closest(".standing"), id);
  useLayoutEffect(() => {
    if (beside) moveMatter(page.current, [{ opacity: 0, transform: "translateX(16px)" }, { opacity: 1, transform: "none" }], "travel");
    else growth.current = growMatter(page.current, line());
    growth.current?.done.then(() => { growth.current = null; }, nothing);
    return () => growth.current?.stop();
  }, []);
  useLayoutEffect(() => {
    if (goes.current === returns) return;
    goes.current = returns;
    if (growth.current) growth.current.turn();
    else if (returns) growth.current = growMatter(page.current, line(), { back: true, pulled: pulled.current });
    pulled.current = 0;
    const now = growth.current;
    if (!now) { if (returns) ends.current(); return; }
    void now.done.then(() => { if (goes.current) ends.current(); else growth.current = null; });
  }, [returns]);
  const leave = useRef(onBack);
  leave.current = onBack;
  useEffect(() => {
    if (beside || !page.current || !scroller.current) return;
    return followPull(page.current, scroller.current, (by) => { pulled.current = by; leave.current(); });
  }, [beside]);
  // A neighbour comes from its own side.
  const seat = useRef(among?.number ?? 0);
  const stood = useRef(id);
  useLayoutEffect(() => {
    const by = (among?.number ?? 0) - seat.current;
    seat.current = among?.number ?? 0;
    if (stood.current === id) return;
    stood.current = id;
    const from = `translateX(${(by < 0 ? -20 : 20) * (page.current && getComputedStyle(page.current).direction === "rtl" ? -1 : 1)}px)`;
    for (const part of standing(scroller.current)) moveMatter(part, [{ opacity: 0, transform: from }, { opacity: 1, transform: "none" }], "surface");
  }, [id, among?.number]);
  useLayoutEffect(() => {
    scroller.current?.scrollTo?.({ top: 0 });
    heading.current?.focus({ preventScroll: true });
  }, [id]);
  useEffect(() => { if (spoken) field.current?.focus({ preventScroll: true }); }, [spoken]);
  const card = useRef<HTMLDivElement>(null);
  const drawnVersion = useRef(result?.id);
  useLayoutEffect(() => {
    const before = drawnVersion.current;
    drawnVersion.current = result?.id;
    if (before && result && before !== result.id) moveMatter(card.current, [{ opacity: 0, transform: older ? "none" : "translateY(12px)" }, { opacity: 1, transform: "none" }], "surface");
  }, [result?.id, older]);

  const [all, setAll] = useState(false);
  const [way, setWay] = useState(false);
  useEffect(() => { setAll(false); setWay(false); }, [id]);
  const region = useId();
  const setAsking = useCallback(nothing, []);
  const onRefused = useCallback((refused: boolean) => setFault(refused ? tr("standing.matter.notKept") : null), []);

  const over = turn === "over";
  // What has gone is a record: it is not corrected any more.
  const sent = leaving?.state === "going" || (base?.kind === "letter" && (leaving?.state === "gone" || leaving?.state === "unknown" || (!!went && !!result && result.at <= went.at!)));
  const editable = !sent && !held && !!result && !older && !over && turn !== "it" && state !== "question" && state !== "permission";
  const View = view?.View;
  const sources = objects(value?.sources);
  const asked = result?.asked ?? matter.asked;
  // What stands above as the result, or on the line under the name, is not said again.
  const talk = words.filter((one) => one.id !== told?.id);
  const lastTalk = all ? talk : talk.slice(-LAST_TALK);
  const copied = value && view && (view.copy ?? view.peek)(value);
  const quiet = !!matter.muted && !over && !!matters.mute;
  const mute = (next: boolean): void => { void doing(() => matters.mute!(item, next)); };
  const menu: MenuEntry[] = [
    ...(copied ? [{ id: "copy", icon: CopyIcon, label: tr("common.copy"), onSelect: () => { void copyText(copied); } }] : []),
    { id: "chat", icon: ChatIcon, label: tr("standing.page.chat"), onSelect: () => matters.chat(item) },
    ...(leaving && (waits || held) ? [{ id: "refuse", icon: StopIcon, label: refuseWords(leaving.tool), disabled: holds.offline, onSelect: () => { void holds.act(item, "refuse"); } }] : []),
    ...(matters.mute && !over ? [{ id: "mute", icon: quiet ? BellIcon : BellOffIcon, label: tr(quiet ? "standing.matter.unmute" : "standing.matter.mute"), onSelect: () => mute(!quiet) }] : []),
    ...(state === "closed" ? [{ id: "back", icon: UndoIcon, label: tr("standing.matter.back"), onSelect: () => { void act("reopen"); } }]
      : over || turn === "it" ? [] : [{ id: "close", icon: CloseIcon, label: tr("standing.page.notNeeded"), onSelect: () => { void act("accept"); } }]),
  ];
  const label = (version: { by: string; asked?: string }): string => (version.by === "person" ? trTo(matters.informal, "standing.page.yours") : version.asked ?? "");
  const editing = penned && editable;
  return (
    <section
      ref={page} className="matter-page" role={beside ? "region" : "dialog"} aria-labelledby={`${region}-name`} data-turn={turn} data-beside={beside || undefined} data-returns={returns || undefined} inert={returns}
      onFocus={onFocus} onBlur={onBlur}
    >
      <i className="matter-ground" aria-hidden="true" />
      <header className="matter-bar">
        {lent ? <span /> : <button type="button" className="matter-back" onClick={onBack}><Icon icon={BackIcon} size="md" /><span>{back}</span></button>}
        {among && among.total > 1 && (
          <nav aria-label={matters.title}>
            <IconButton size="lg" icon={ArrowUpIcon} label={tr("standing.page.before")} disabled={!among.before} onClick={() => onTurn(among.before!)} />
            <span aria-live="polite"><bdi>{tr("standing.among", { number: among.number, total: among.total })}</bdi></span>
            <IconButton size="lg" icon={ArrowDownIcon} label={tr("standing.page.after")} disabled={!among.after} onClick={() => onTurn(among.after!)} />
          </nav>
        )}
        <Menu label={tr("standing.more")} entries={menu} align="end">
          {(trigger) => <IconButton size="lg" icon={MoreIcon} label={tr("standing.more")} {...trigger} />}
        </Menu>
      </header>
      <div ref={scroller} className="matter-scroll">
        <div className="matter-head">
          <MatterSign turn={leaving?.state === "held" || leaving?.state === "going" ? "it" : leaving?.state === "gone" ? "theirs" : turn} state={leaving?.state === "held" || leaving?.state === "going" ? "working" : leaving?.state === "gone" ? "waiting" : leaving?.state === "stopped" ? "paused" : state} />
          <div>
            <h2 ref={heading} id={`${region}-name`} tabIndex={-1} dir="auto">{matter.title}</h2>
            <p role={leaving ? undefined : "status"}>
              <span dir="auto">{leaving && (!waits || leaving.back || leaving.state === "stopped") ? <LeavingSay leaving={leaving} holds={holds} id={id} time={time} informal={matters.informal} /> : leaving ? waitingWords(leaving, content?.act, matters.informal, nameOf(whole?.about && !("failed" in whole.about) ? whole.about : undefined)) : headOf(item, time, matters.informal, picks)}</span>
              {state === "working" && !leaving && <PressAct press={`${id}:stop`} icon={StopIcon} onPress={() => { void doing(() => api.abort(sessionId, "standing")); }}>{tr("standing.page.stop")}</PressAct>}
              {quiet && <button type="button" className="matter-quiet" aria-label={tr("standing.matter.muted", { title: matter.title })} onClick={() => mute(false)}><Icon icon={BellOffIcon} size="sm" /></button>}
            </p>
          </div>
        </div>

        {View && value ? (
          <div className="matter-result">
            <div ref={card} key={`${id}:${base!.kind}`} data-older={older || undefined}>
              <View
                matter={id} value={isOptions ? { ...value, ...(chosen ? { chosen } : { chosen: "" }) } : value} state={state} editing={editing} problem={problem} partial={turn === "it"}
                edit={editable ? results.edit : undefined} choose={isOptions && !older && !over ? choose : undefined}
                chat={item.session ? { projectId: item.session.projectId, sessionId } : undefined}
              />
            </div>
          </div>
        ) : results.phase === "loading" || (feed === "loading" && !words.length) ? <div className="matter-result standing-later" role="status" aria-label={tr("standing.matter.unknown")}><StandingWait lines={5} /></div>
          : results.phase === "failed" ? <StandingMishap actions={<PressAct press={`${id}:read`} onPress={results.read}>{tr("standing.matter.again")}</PressAct>}>{tr("standing.page.unread")}</StandingMishap> : null}

        {versions.length > 1 && !editing && (
          <div className="matter-versions" role="group" aria-label={tr("standing.page.versions")}>
            <IconButton size="lg" icon={ChevronLeftIcon} label={tr("standing.page.older")} disabled={index <= 0} onClick={() => setShown(versions[index - 1]!.id)} />
            <p aria-live="polite"><b>{tr("standing.page.version", { number: index + 1, total: versions.length })}</b>{label(result!) && <span dir="auto">{label(result!)}</span>}</p>
            <IconButton size="lg" icon={ChevronRightIcon} label={tr("standing.page.newer")} disabled={index >= versions.length - 1} onClick={() => setShown(index + 1 === versions.length - 1 ? null : versions[index + 1]!.id)} />
          </div>
        )}
        {sources.length > 0 && (
          <p className="matter-sources"><span>{tr("standing.page.from")}</span>{sources.map((source, at) => {
            const url = webLink(source.url);
            return url ? <a key={at} href={url} target="_blank" rel="noopener noreferrer" dir="auto">{String(source.name)}</a> : <span key={at} dir="auto">{String(source.name)}</span>;
          })}</p>
        )}

        {drawn && <OutgoingCard content={content} truncated={!!whole?.truncated} before={before} old={old} />}
        {unread && waits && <StandingMishap actions={<PressAct press={`${id}:whole`} onPress={readWhole}>{tr("standing.matter.again")}</PressAct>}>{tr(isSent(leaving!.tool) ? "standing.hold.unread" : "standing.hold.unread.do")}</StandingMishap>}
        {turn === "you" && state !== "result" && !picks && !leaving && (
          <div className="matter matter-page-need">
            <MatterNeed item={item} matters={matters} seen onAct={act} onAsking={setAsking} onRefused={onRefused} onPage onSay={saying ? undefined : say} onHeard={hear} />
          </div>
        )}
        {picks && !(matter.line && matter.line.length <= ONE_LINE) && <p className="matter-ask" dir="auto"><TextWithChats text={String(pending.kind === "question" ? pending.questions[0]!.question ?? pending.questions[0]!.prompt ?? "" : "")} /></p>}

        {(asked || talk.length > 0 || underway.length > 0) && (
          <div className="matter-talk">
            {talk.length > LAST_TALK && !all && <PressAct className="matter-earlier" press={`${id}:earlier`} onPress={() => setAll(true)}>{tr("standing.page.earlier", { count: talk.length - LAST_TALK })}</PressAct>}
            {asked && !lastTalk.some(({ text }) => text.trim() === asked.trim()) && <p className="matter-bubble" dir="auto"><span className="sr-only">{who.you}: </span>{asked}</p>}
            {[...lastTalk, ...underway].map((one) => (one.who === "you"
              ? <p key={one.id} className="matter-bubble" dir="auto"><span className="sr-only">{who.you}: </span>{one.text}</p>
              : <div key={one.id} className="matter-said" dir="auto"><MarkdownDoc text={one.text} conversation {...(projectId ? { resourceContext: { projectId, sessionId } } : {})} /></div>))}
            {underway.filter(({ failed }) => failed).map((one) => (
              <StandingMishap key={one.id} side="you" actions={<>
                <PressAct press={`${id}:resend:${one.id}`} onPress={() => deliver(one)}>{tr("standing.resend")}</PressAct>
                <PressAct press={`${id}:drop:${one.id}`} onPress={() => setOutgoing((every) => every.filter((other) => other.id !== one.id))}>{tr("common.remove")}</PressAct>
              </>}>{tr("standing.notSent")}</StandingMishap>
            ))}
            {byButton && <p className="matter-note" role="status">{tr("standing.page.byButton", { button: leaving ? tr(`standing.hold.act.${content?.act ?? actOf(leaving.tool) ?? "other"}`) : yesTo(wants ? permissionWords(wants).title : null) })}</p>}
          </div>
        )}
        <div ref={end} />

        <div className="matter-way">
          {steps.length > 1 && (
            <button type="button" className="standing-fold" aria-expanded={way} aria-controls={way ? `${region}-way` : undefined} onClick={() => setWay(!way)}>
              <span className="standing-fold-words"><b>{tr("standing.page.way")}</b>{!way && <span>{tr("standing.page.steps", { count: steps.length })}</span>}</span>
              <Icon icon={way ? ChevronDownIcon : ChevronRightIcon} size="sm" />
            </button>
          )}
          {way && <ol id={`${region}-way`}>{steps.map((step) => <li key={step.id} dir="auto" data-failed={step.failed || undefined}>{step.words}{step.failed && <small>{tr("standing.page.stepFailed")}</small>}</li>)}</ol>}
          {(way || steps.length < 2) && <PressAct press={`${id}:chat`} onPress={() => matters.chat(item)}>{tr("standing.page.chat")}</PressAct>}
        </div>
      </div>

      <footer className="matter-dock">
        {fault && <p className="matter-note" role="alert">{fault}</p>}
        {leaving && holdNote(holds, id, leaving, time) && <p className="matter-note" role="status">{holdNote(holds, id, leaving, time)}</p>}
        {leaving && holds.offline && (waits || held) && <p className="matter-note" role="status">{tr(waits ? "standing.hold.offline.open" : "standing.hold.offline.held")}</p>}
        {(waits && !unread && leaving!.undo === "none") || (leaving?.state === "gone" && leaving.undo === "later") ? <p className="matter-note">{tr(waits ? "standing.hold.undo.none" : "standing.hold.undo.later")}</p> : null}
        {!leaving && !older && !editing && base?.kind === "letter" && (sent && went ? <p className="matter-note">{leavingWords(went, time, matters.informal)}</p>
          : state === "result" ? <p className="matter-note">{tr("standing.hold.nothingSent", { button: tr("standing.matter.accept") })}</p> : null)}
        {typeof condition === "string" && !over && <p className="matter-condition" dir="auto">{condition}</p>}
        {editing ? (
          <>
            {behind && <p className="matter-note" role="status">{trTo(matters.informal, "standing.page.behind")}</p>}
            <div className="matter-decide">
              <PressButton variant="primary" press={`${id}:keep`} busy={busy} onPress={keep}>{tr(behind ? "standing.page.keepMine" : "common.done")}</PressButton>
              <PressAct press={`${id}:discard`} disabled={busy} onPress={() => { setProblem(null); results.discard(); }}>{tr("standing.page.discard")}</PressAct>
            </div>
          </>
        ) : (
          <>
            {late && onDay ? <LateStep matter={id} onSay={(text) => { setLate(false); say(text); }} onLeave={() => setLate(false)} /> : <div className="matter-decide">
              {leaving?.state === "held" ? <CancelHold item={item} holds={holds} leaving={leaving} />
              : waits && !older && unread ? (
                <PressAct press={`${id}:${leaving!.requestId}:refuse`} disabled={holds.offline || !!holds.doing(id)} onPress={() => { void holds.act(item, leaving!.state === "stopped" ? "cancel" : "refuse"); }}>{refuseWords(leaving!.tool)}</PressAct>
              ) : waits && !older ? (
                <>
                  <PressButton
                    variant={content?.act === "remove" ? "danger" : "primary"} press={`${id}:${leaving!.requestId}:go`} busy={holds.doing(id) === "start" || slow} disabled={!whole || old || holds.offline || (!!holds.doing(id) && holds.doing(id) !== "start")}
                    onPress={() => { setFault(null); void holds.act(item, "start"); }}
                  >{tr(`standing.hold.act.${content?.act ?? actOf(leaving!.tool) ?? "other"}`)}</PressButton>
                  {leaving!.state === "stopped" && <PressAct press={`${id}:${leaving!.requestId}:cancel`} disabled={holds.offline || !!holds.doing(id)} onPress={() => { void holds.act(item, "cancel"); }}>{tr("standing.hold.refuse")}</PressAct>}
                </>
              ) : older && !over ? (
                <>
                  <PressButton variant="primary" press={`${id}:take:${result!.id}`} busy={busy} disabled={turn === "it"} onPress={() => { void doing(() => results.keep(result!)); }}>{tr("standing.page.take")}</PressButton>
                  <PressAct press={`${id}:last`} onPress={() => setShown(null)}>{tr("standing.page.last")}</PressAct>
                </>
              ) : state === "result" && leaving?.state !== "going" ? (
                <>
                  {isVisit && !value?.booked ? <PressButton variant="primary" press={`${id}:book`} busy={saying} onPress={() => say(tr("standing.visit.bookSay", { visit: visitWords(value!) }))}>{tr("standing.visit.book")}</PressButton>
                  : (!isOptions || chosen) && <PressButton variant={sent ? "quiet" : "primary"} press={`${id}:accept`} busy={busy} onPress={() => { void act("accept"); }}>{tr(sent ? "standing.hold.close" : "standing.matter.accept")}</PressButton>}
                  {chosen && <PressAct press={`${id}:repick`} onPress={() => setPicking(null)}>{tr("standing.page.repick")}</PressAct>}
                </>
              ) : state === "closed" ? (
                <PressAct press={`${id}:reopen`} disabled={busy} onPress={() => { void act("reopen"); }}>{tr("standing.matter.back")}</PressAct>
              ) : (
                <>
                  {state === "waiting" && leaving?.state !== "going" && <PressButton press={`${id}:heard`} onPress={hear}>{tr("standing.page.heard")}</PressButton>}
                  {onDay && <PressButton press={`${id}:late`} disabled={saying} onPress={() => setLate(true)}>{tr("standing.late")}</PressButton>}
                  {chosen && !over && <PressAct press={`${id}:repick`} onPress={() => setPicking(null)}>{tr("standing.page.repick")}</PressAct>}
                </>
              )}
            </div>}
            <LeanComposer
              value={note?.words ?? ""} onChange={(text) => stream.note(id, { words: text })} onSend={send} inputRef={field} voice
              label={tr("standing.page.field", { name: matter.title })}
              placeholder={tr(heard ? "standing.page.whatHeard" : state === "question" || state === "after" ? "standing.page.ownWords" : state === "result" ? "standing.page.askOrChange" : "standing.page.about")}
            />
          </>
        )}
      </footer>
    </section>
  );
}
