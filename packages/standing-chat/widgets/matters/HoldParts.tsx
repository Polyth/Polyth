// The ten seconds as a person sees them. Every place says the same words and
// has the same button; only the number moves, and only for the eye.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useBackgroundSessionFeed } from "../../../../apps/web/src/backgroundSessionFeed.ts";
import { refreshBackgroundSession } from "../../../../apps/web/src/init.ts";
import { getLocale, tr } from "../../../../apps/web/src/i18n/index.ts";
import type { JsonObject } from "@polyth/contracts";
import { dayOf } from "../../src/days.ts";
import { secondsLeft, type Leaving } from "../../src/leaving.ts";
import { actOf, isSent, newFacts, outgoingContent, type OutgoingAct, type OutgoingContent, type OutgoingFact } from "../../src/outgoing.ts";
import { useStanding } from "../context.ts";
import { StandingAct } from "../pieces.tsx";
import { coveredTop } from "../scroll.ts";
import { useVisible } from "../Stream.tsx";
import type { MatterItem } from "./groups.ts";
import { useLeft, type Holds, type OutgoingRead } from "./holds.ts";
import { PressAct, PressButton } from "./press.tsx";
import { trTo, whenOf, type MatterTime } from "./say.ts";
import type { Matters } from "./state.ts";

const HOLD_MS = 10_000;

const wentWords = (leaving: Leaving, at: number, time: MatterTime): string => {
  const way = isSent(leaving.tool) ? "send" : "do";
  return tr(`standing.hold.${way}.${dayOf(at, time.timeZone) === time.today ? "gone" : "goneDay"}`, { when: whenOf(at, time) });
};

const thingOf = (tool: string): "letter" | "event" | "file" | "other" => (/gmail_/.test(tool) ? "letter" : /calendar_/.test(tool) ? "event" : /drive_/.test(tool) ? "file" : "other");

/** What is true of it now, but for the number of seconds. */
export function leavingWords(leaving: Leaving, time: MatterTime, informal: boolean): string | null {
  const way = isSent(leaving.tool) ? "send" : "do";
  switch (leaving.state) {
    case "open":
      switch (leaving.back) {
        case "person": return tr(`standing.hold.${way}.back`);
        case "late": return tr("standing.hold.back.late");
        case "release-failed": return tr("standing.hold.back.failed");
        case "changed": return tr(`standing.hold.back.changed.${thingOf(leaving.tool)}`);
        case "server-restarted": return tr("standing.hold.back.restarted");
        default: return null;
      }
    case "stopped": return tr("standing.hold.stopped");
    case "held": case "going": return tr(`standing.hold.${way}.going`);
    case "gone": return wentWords(leaving, leaving.at!, time);
    case "failed": return tr(`standing.hold.${way}.failed`);
    case "unknown": return trTo(informal, "standing.hold.unknown");
  }
}

/** The same with its seconds. Past the last one it is on its way, never sent. */
export function LeavingSay({ leaving, holds, id, time, informal }: { leaving: Leaving; holds: Holds; id: string; time: MatterTime; informal: boolean }) {
  const left = useLeft(leaving.until);
  const doing = holds.doing(id);
  const { stream } = useStanding();
  if (doing === "cancel" || doing === "stop") return <>{tr(left === 0 ? "standing.hold.checking" : "standing.hold.cancelling")}</>;
  if (leaving.state === "held" && left) return <span className="matter-seconds">{tr(`standing.hold.${isSent(leaving.tool) ? "send" : "do"}.in`, { seconds: secondsLeft(leaving.until!, stream.now()) })}</span>;
  if (holds.offline && (leaving.state === "held" || leaving.state === "going")) return <>{tr("standing.hold.offline.unknown")}</>;
  return <>{leavingWords(leaving, time, informal)}</>;
}

/** While it waits: a letter is ready, anything else is asked for. `act` and `name` are known once the call was read. */
export function waitingWords(leaving: Leaving, act: OutgoingAct | null | undefined, informal: boolean, name = ""): string {
  const what = act ?? actOf(leaving.tool);
  if (what === "send" || what === "invite" || what === "change" || what === "answer") return trTo(informal, "standing.page.ready");
  if (what === "remove" && name) return tr("standing.hold.ask.removeOf", { name });
  return tr(what && what !== "other" ? `standing.hold.ask.${what}` : "standing.matter.permission");
}

/** What the person does instead of letting it out. */
export const refuseWords = (tool: string): string => tr(isSent(tool) ? "standing.hold.refuse" : "standing.hold.refuse.do");

/** The one answer of the server that was not what they pressed for. */
export function holdNote(holds: Holds, id: string, leaving: Leaving | null, time: MatterTime): string | null {
  const note = holds.note(id);
  if (note === "released") return leaving?.at ? tr(isSent(leaving.tool) ? "standing.hold.released" : "standing.hold.releasedDo", { when: whenOf(leaving.at, time) }) : null;
  return note && tr(note === "cancelled" ? "standing.hold.cancelled" : note === "failed" ? "standing.hold.refused" : "standing.hold.notTaken");
}

/** Takes the place of the button that let it out; its own ground runs out with the time. */
export function CancelHold({ item, holds, leaving, named = false }: { item: MatterItem; holds: Holds; leaving: Leaving; named?: boolean }) {
  const { stream } = useStanding();
  const left = useLeft(leaving.until);
  const { id, title } = item.matter;
  const over = leaving.state === "held" && !left;
  const runs = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    // Begun where the time stands, also when the page is opened in the middle.
    if (runs.current && leaving.until) runs.current.style.animationDelay = `${Math.min(0, leaving.until - stream.now() - HOLD_MS)}ms`;
  }, [leaving.until, stream]);
  return (
    <PressButton
      className="matter-cancel" press={`${id}:${leaving.requestId}:cancel`} busy={holds.doing(id) === "cancel"} disabled={holds.offline || over}
      {...(named ? { "aria-label": tr("standing.hold.cancelOf", { title }) } : {})}
      onPress={() => { void holds.act(item, "cancel"); }}
    >
      {leaving.until !== undefined && <i key={leaving.until} ref={runs} className="matter-runs" aria-hidden="true" />}
      <span>{tr("standing.hold.cancel")}</span>
    </PressButton>
  );
}

/** What can be done about it on its line: it is taken back from here with one press. */
export function LeavingNeed({ item, matters, leaving, time }: { item: MatterItem; matters: Matters; leaving: Leaving; time: MatterTime }) {
  const { holds } = matters;
  const { id } = item.matter;
  const note = holdNote(holds, id, leaving, time);
  return (
    <div className="matter-need-in">
      {holds.offline && leaving.state === "held" && <p className="matter-note">{tr("standing.hold.offline.held")}</p>}
      {note && <p className="matter-note" role="status">{note}</p>}
      <div className="matter-acts">
        {leaving.state === "stopped" && <PressButton variant="primary" press={`${id}:open`} onPress={() => matters.open(item)}>{tr("standing.matter.open")}</PressButton>}
        {leaving.state === "stopped"
          ? <PressAct press={`${id}:${leaving.requestId}:cancel`} disabled={holds.offline || !!holds.doing(id)} onPress={() => { void holds.act(item, "cancel"); }}>{tr("standing.hold.refuse")}</PressAct>
          : <CancelHold item={item} holds={holds} leaving={leaving} />}
      </div>
    </div>
  );
}

/** Reads the chat of a matter that something may leave from. */
export function HoldWatch({ item: { matter: { sessionId }, session } }: { item: MatterItem }) {
  const visible = useVisible();
  useBackgroundSessionFeed(visible ? sessionId : null, session);
  // A woken phone tells the truth at once, not at the next beat.
  const was = useRef(visible);
  useEffect(() => {
    if (visible && !was.current) refreshBackgroundSession(sessionId).catch(() => undefined);
    was.current = visible;
  }, [visible, sessionId]);
  return null;
}

/** For who listens: one word when it begins, one when it ends, none in between. */
export function HoldVoice({ matters, time }: { matters: Matters; time: MatterTime }) {
  const { holds, items } = matters;
  const [said, setSaid] = useState("");
  const was = useRef<ReadonlyMap<string, Leaving>>(new Map());
  const now = new Map(items.flatMap(({ matter }) => { const leaving = holds.of(matter.id); return leaving ? [[matter.id, leaving] as const] : []; }));
  const key = [...now].map(([id, { requestId, state, until }]) => `${id}:${requestId}:${state}:${until ?? ""}`).join("|");
  useEffect(() => {
    for (const [id, leaving] of now) {
      const before = was.current.get(id);
      const title = matters.byId.get(id)!.matter.title;
      if (leaving.state === "held" && before?.until !== leaving.until) setSaid(tr("standing.hold.start", { title }));
      // On its way is no end yet.
      else if (before && before.state !== leaving.state && leaving.state !== "going" && leaving.state !== "held") {
        const words = leavingWords(leaving, time, matters.informal);
        if (words) setSaid(`${title}: ${words}`);
      }
    }
    was.current = now;
  }, [key]);
  return <p className="sr-only" role="status">{said}</p>;
}

/** At the counterpart's name, for what leaves while neither its page nor its line is on the screen. */
export function HoldStrip({ matters, time, root }: { matters: Matters; time: MatterTime; root: { readonly current: HTMLElement | null } }) {
  const { holds } = matters;
  const running = holds.held.filter(({ matter }) => holds.of(matter.id)?.state === "held");
  const [unseen, setUnseen] = useState<ReadonlySet<string>>(new Set());
  const [top, setTop] = useState(0);
  const ids = running.map(({ matter }) => matter.id).join("|");
  useEffect(() => {
    if (!ids) { setUnseen((was) => (was.size ? new Set() : was)); return; }
    const look = (): void => {
      const within = root.current;
      if (!within) return;
      const page = within.querySelector<HTMLElement>(".matter-page:not([data-beside], [data-returns])");
      const place = within.getBoundingClientRect();
      const head = (page?.querySelector(".matter-bar") ?? within.querySelector(".standing-head"))?.getBoundingClientRect();
      setTop(Math.round((head?.bottom ?? place.top) - place.top));
      const list = within.querySelector(".matters:not([data-leaving])");
      const scroller = list ?? within.querySelector(".standing-scroll");
      const frame = scroller?.getBoundingClientRect() ?? place;
      const start = frame.top + (scroller ? coveredTop(scroller) : 0);
      const seen = (id: string): boolean => matters.page === id || (!page && [...within.querySelectorAll<HTMLElement>(".matter")].some((line) => {
        if (line.dataset.of !== id || (list && !list.contains(line))) return false;
        const { top: from, height } = line.getBoundingClientRect();
        return height > 0 && from >= start - 8 && from + Math.min(height, 40) <= frame.bottom;
      }));
      const next = ids.split("|").filter((id) => !seen(id));
      setUnseen((was) => (was.size === next.length && next.every((id) => was.has(id)) ? was : new Set(next)));
    };
    look();
    const timer = setInterval(look, 250);
    return () => clearInterval(timer);
  }, [ids, matters.page, root]);
  const shown = running.filter(({ matter }) => unseen.has(matter.id));
  if (!shown.length) return null;
  return (
    <div className="standing-holds" style={{ insetBlockStart: top }}>
      {shown.map((item) => {
        const leaving = holds.of(item.matter.id)!;
        return (
          <div key={item.matter.id} data-of={item.matter.id}>
            <button type="button" className="standing-hold-of" onClick={() => matters.open(item)}>
              <b dir="auto">{item.matter.title}</b>
              <span>{holds.offline ? tr("standing.hold.offline.held") : <LeavingSay leaving={leaving} holds={holds} id={item.matter.id} time={time} informal={matters.informal} />}</span>
            </button>
            <CancelHold item={item} holds={holds} leaving={leaving} named />
          </div>
        );
      })}
    </div>
  );
}

/** The content in the person's words, or null while it is not known. */
export function useOutgoingContent(read: Pick<OutgoingRead, "tool" | "input" | "about"> | null, time: MatterTime, reading = false): OutgoingContent | null {
  if (!read?.input) return null;
  const say = ({ date, at }: { date?: string; at?: number }): string => (date ? time.labels.date(date) : `${time.labels.date(dayOf(at!, time.timeZone))}, ${time.labels.time(at!)}`);
  return outgoingContent(read.tool, read.input, say, reading ? "reading" : read.about && "failed" in read.about ? "failed" : read.about);
}

/** What the chat's own log tells of the call before the whole of it was read. */
export function earlyRead(leaving: Leaving, messages: readonly { kind: string }[]): Pick<OutgoingRead, "tool" | "input"> | null {
  const call = (messages as readonly { kind: string; tool?: string; input?: JsonObject }[]).findLast(({ kind, tool }) => kind === "tool" && !!tool && (tool.endsWith(leaving.tool) || leaving.tool.endsWith(tool)));
  const input = call?.input && Object.keys(call.input).length ? call.input : actOf(leaving.tool) === "remove" ? { action: "delete" } : null;
  return input && { tool: leaving.tool, input };
}

const YES: Readonly<Record<string, "standing.hold.yes" | "standing.hold.no">> = { true: "standing.hold.yes", false: "standing.hold.no" };

const ROLES: Readonly<Record<string, "standing.hold.role.reader" | "standing.hold.role.commenter" | "standing.hold.role.writer">> = { reader: "standing.hold.role.reader", commenter: "standing.hold.role.commenter", writer: "standing.hold.role.writer" };

const ANSWERS: Readonly<Record<string, "standing.hold.answer.accepted" | "standing.hold.answer.declined" | "standing.hold.answer.tentative">> = { accepted: "standing.hold.answer.accepted", declined: "standing.hold.answer.declined", tentative: "standing.hold.answer.tentative" };
const KINDS: Readonly<Record<string, "folder" | "document" | "spreadsheet" | "presentation" | "drawing" | "form">> = { folder: "folder", document: "document", spreadsheet: "spreadsheet", presentation: "presentation", drawing: "drawing", form: "form" };

/** Each person on a line of their own: an address is not broken in two. */
const people = (value: string): string => value.replace(/(@[^\s,<>@]+>?), /g, "$1\n");

/** A fact of a call in the person's words. */
export function factWords({ key, value, count, anyone }: OutgoingFact): string {
  switch (key) {
    case "access": return ROLES[value] ? tr(ROLES[value]!) : value;
    case "way": return tr("standing.hold.mail");
    case "to": return value === "anyone" ? tr("standing.hold.anyone") : people(value);
    case "cc": return people(value) || tr("standing.hold.nobody");
    case "bcc": case "guests": case "joins": case "leaves": return people(value);
    case "answer": return ANSWERS[value] ? tr(ANSWERS[value]!) : value;
    case "repeats": return tr(value === "series" ? "standing.hold.series" : "standing.hold.occurrence");
    case "told": return value === "externalOnly" ? tr("standing.hold.told.external") : tr(new Intl.PluralRules(getLocale()).select(Number(value)) === "one" ? "standing.hold.told.one" : "standing.hold.told.count", { count: Number(value) });
    // Whose it is matters here, not where to write to them.
    case "has": return [value ? `${count}: ${value.replace(/ <[^<>]*>/g, "")}${(count ?? 0) > value.split(", ").length ? "…" : ""}` : count ? String(count) : "", anyone ? tr("standing.hold.link") : ""].filter(Boolean).join("\n");
    default: return !key && YES[value] ? tr(YES[value]!) : value;
  }
}

function Facts({ facts, fresh }: { facts: readonly OutgoingFact[]; fresh: ReadonlySet<OutgoingFact> }) {
  if (!facts.length) return null;
  const first = facts.find(({ wait }) => wait);
  return (
    <dl className="matter-facts">
      {facts.map((fact, index) => {
        const { key, name, value, was, wait, kind } = fact;
        const kindKey = kind ? KINDS[kind] : undefined;
        const quiet = wait && <span className="matter-comes" aria-hidden={fact !== first || undefined}>{fact === first ? tr("standing.hold.reading") : "…"}</span>;
        return (
          <div key={`${key ?? name}:${index}`} data-new={fresh.has(fact) || undefined}>
            <dt dir="auto">{key ? tr(`standing.hold.fact.${key}`) : name}</dt>
            <dd>
              {wait && !value ? quiet : (
                <>
                  {wait ? quiet : was !== undefined && <span className="matter-was" dir="auto">{was === value ? tr("standing.hold.same") : tr("standing.hold.was", { value: people(was) || tr("standing.hold.empty") })}</span>}
                  <span dir="auto">{factWords(fact)}{kindKey && <small>{tr(`standing.hold.kind.${kindKey}`)}</small>}</span>
                </>
              )}
              {fresh.has(fact) && <span className="sr-only">{tr("standing.hold.new")}</span>}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/** Longer than this it is folded, and says how to see the rest. */
const LONG = 900;
const isLong = (text: string): boolean => text.length > LONG || text.split("\n").length > 16;
function Words({ text, fold, fresh = false }: { text: string; fold: boolean; fresh?: boolean }) {
  const [open, setOpen] = useState(false);
  const long = fold && isLong(text);
  return (
    <>
      <div className="matter-text" dir="auto" data-folded={(long && !open) || undefined} data-new={fresh || undefined}>{text}</div>
      {long && <StandingAct aria-expanded={open} onClick={() => setOpen(!open)}>{tr(open ? "standing.hold.less" : "standing.hold.whole")}</StandingAct>}
    </>
  );
}

const NONE: ReadonlySet<OutgoingFact> = new Set();

/** To whom, which way, what it says: all of it, before the press and after. `before`: what stood here until it changed. */
export function OutgoingCard({ content, truncated, before = null, old = false }: { content: OutgoingContent | null; truncated: boolean; before?: OutgoingContent | null; old?: boolean }) {
  return (
    <div className="matter-card matter-outgoing" data-old={old || undefined}>
      <h3 className="matter-card-title">{tr(content && !["send", "invite", "change", "answer"].includes(content.act) ? "standing.hold.what.do" : "standing.hold.what")}</h3>
      {!content && <p className="matter-note matter-comes">{tr("standing.hold.reading")}</p>}
      {content && (
        <>
          <Facts facts={content.facts} fresh={before ? newFacts(content.facts, before.facts) : NONE} />
          {content.text && <Words text={content.text} fold={!!content.read} fresh={!!before && before.text !== content.text} />}
          {content.original && <><h4 className="matter-card-part">{tr("standing.hold.original")}</h4><Words text={content.original} fold fresh={!!before && before.original !== content.original} /></>}
          <Facts facts={content.after} fresh={before ? newFacts(content.after, before.after) : NONE} />
          {content.missing.map((one) => <p key={one} className="matter-note">{tr(`standing.hold.missing.${one}`)}</p>)}
          {(truncated || content.more) && <p className="matter-note">{tr(truncated ? "standing.hold.truncated" : "standing.hold.more")}</p>}
        </>
      )}
    </div>
  );
}
