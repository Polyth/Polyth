// The living line of a matter: a sign, its name, what it says now and, when it
// is the person's move, what they can do about it right here. The same line
// stands in the stream and in the list; it changes in place and is never
// followed by a second message about itself.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent } from "react";
import { tr } from "../../../../apps/web/src/i18n/index.ts";
import { BellIcon, BellOffIcon, ChatIcon, CloseIcon, ChevronDownIcon, ChevronRightIcon, Icon, Menu, MoreIcon, type MenuEntry } from "../../../../apps/web/src/components/ui/index.ts";
import type { MatterState, MatterTurn } from "../../src/turn.ts";
import { useStanding } from "../context.ts";
import type { StandingEntryProps } from "../types.ts";
import type { MatterItem } from "./groups.ts";
import { actOf, nameOf } from "../../src/outgoing.ts";
import { LeavingNeed, LeavingSay, waitingWords } from "./HoldParts.tsx";
import { useOutgoing } from "./holds.ts";
import { MatterNeed, type MatterAsking } from "./MatterNeed.tsx";
import { PressAct, useReplacedPress } from "./press.tsx";
import { moveMatter } from "./motion.ts";
import { sayOf, stampOf, trTo, type MatterTime } from "./say.ts";
import { useMattersOptional, type MatterAct, type Matters } from "./state.ts";

const CLOCK = "M10 6.6V10l2.4 1.6";
const DONE = "M6.8 10.2l2.2 2.2 4.2-4.6";
const GLYPH: Record<MatterState, string> = {
  question: "M8 8.1a2 2 0 1 1 3 1.7c-.7.4-1 .8-1 1.5M10 13.6v.01", permission: "M7.6 9.6h4.8v3.6H7.6zM8.4 9.4V8.2a1.6 1.6 0 0 1 3.2 0v1.2",
  failed: "M10 6.2v4.6M10 13.6v.01", paused: "M8.4 7.6v4.8M11.6 7.6v4.8", result: "M7 7.6h6M7 10.2h6M7 12.8h3.4", late: CLOCK, after: "M8 8.1a2 2 0 1 1 3 1.7c-.7.4-1 .8-1 1.5M10 13.6v.01",
  working: "", planned: CLOCK, waiting: "M7.4 12.6l5.2-5.2M8.6 7.4h4v4", resumes: CLOCK, wakes: CLOCK, offline: CLOCK, unknown: "",
  closed: DONE, done: DONE, nothing: "M7 10h6",
};

export function MatterSign({ turn, state }: { turn: MatterTurn; state: MatterState }) {
  const sign = useRef<HTMLSpanElement>(null);
  const was = useRef(state);
  useLayoutEffect(() => {
    if (was.current === state) return;
    was.current = state;
    moveMatter(sign.current, [{ transform: "scale(.8)", opacity: 0.4 }, { transform: "none", opacity: 1 }]);
  }, [state]);
  return (
    <span ref={sign} className="matter-sign" data-turn={turn} data-state={state} aria-hidden="true">
      <svg viewBox="0 0 20 20" fill="none" strokeLinecap="round" strokeLinejoin="round">
        <circle className="matter-sign-ring" cx="10" cy="10" r="8.25" />
        {turn === "it" ? <circle className="matter-sign-arc" cx="10" cy="10" r="8.25" pathLength={100} /> : <path d={GLYPH[state]} />}
      </svg>
    </span>
  );
}

/** Words that give way to others in the same place. */
function Say({ children }: { children: string }) {
  const words = useRef<HTMLSpanElement>(null);
  const was = useRef(children);
  useLayoutEffect(() => {
    if (was.current === children) return;
    was.current = children;
    moveMatter(words.current, [{ transform: "translateY(4px)", opacity: 0 }, { transform: "none", opacity: 1 }]);
  }, [children]);
  return <span ref={words} className="matter-say">{children}</span>;
}

export function MatterLine({ item, matters, where, open, quiet, onUnfold }: {
  item: MatterItem;
  matters: Matters;
  where: "stream" | "list";
  /** Its need stands open under it. */
  open: boolean;
  /** Another one is in colour. */
  quiet: boolean;
  onUnfold(): void;
}) {
  const { stream, labels, hold } = useStanding();
  const { matter, move } = item;
  const { timeZone, today } = stream.getState();
  const time: MatterTime = { labels, timeZone, today };
  const needs = move.turn === "you";
  // What leaves is told first, whatever else its chat does meanwhile.
  const leaving = matters.holds.of(matter.id);
  const held = leaving?.state === "held" || leaving?.state === "stopped";
  // Read when the name of the call does not tell what it does, and for the name of what it deletes.
  const known = leaving ? actOf(leaving.tool) : null;
  const { shown: call } = useOutgoing(matter.sessionId, leaving?.state === "open" && (known === null || known === "remove") ? leaving : null);
  const asked = call?.input && typeof call.input.action === "string" ? actOf(call.tool, call.input.action) : null;
  const tells = !!leaving && (leaving.state !== "open" || !!leaving.back);
  // Beside its own page it only says where one is.
  // Under it nothing changes: it goes back into the very same line.
  const paged = matters.page === matter.id && matters.beside;
  const unfolded = needs && open && !paged && !held;
  // What it asks is told by the question itself once it is here.
  const [{ asking, answer }, setAsked] = useState<{ asking: MatterAsking; answer?: string | undefined }>({ asking: "no" });
  const setAsking = useCallback((next: MatterAsking, words?: string) => setAsked((was) => (was.asking === next && was.answer === words ? was : { asking: next, answer: words })), []);
  const asks = unfolded && !leaving && (move.state === "question" || move.state === "permission") ? asking : "no";
  const note = matters.notes.get(matter.id);
  const draft = paged || !note ? null : note.edit ? tr("standing.matter.draftEdit") : tr("standing.matter.draft", { words: note.words!.trim().slice(0, 80) });
  const say = asks === "answered" ? (answer ? trTo(matters.informal, "standing.matter.answered", { answer }) : tr("standing.matter.minds")) : leaving?.state === "open" ? waitingWords(leaving, asked, matters.informal, nameOf(call?.about && !("failed" in call.about) ? call.about : undefined)) : sayOf(item, time, matters.informal);
  const stamp = where === "list" && !tells ? stampOf(item, time) : null;
  const out = leaving?.state === "held" || leaving?.state === "going";

  // A need that is gone leaves the keyboard on its line.
  const line = useRef<HTMLButtonElement>(null);
  const inside = useRef(false);
  const onFocus = (): void => { inside.current = true; };
  const onBlur = (event: FocusEvent): void => { if (event.relatedTarget) inside.current = event.currentTarget.contains(event.relatedTarget); };
  const undo = matters.undoable.has(matter.id) && move.state === "closed";
  useEffect(() => {
    if (!inside.current) return;
    if (document.activeElement === document.body) line.current?.focus({ preventScroll: true });
    inside.current = false;
  }, [unfolded, move.state, undo, leaving?.state, matter.muted]);

  // ---- its menu, and the bell that says there are no reminders ----
  const over = move.turn === "over";
  const muted = !!matter.muted && !over && !paged;
  const slot = useRef<HTMLButtonElement>(null);
  const end = useRef<HTMLSpanElement>(null);
  const [menu, setMenu] = useState(false);
  const pressed = useReplacedPress(`${matter.id}:${muted ? "unmute" : "menu"}`);
  const [unmuted, setUnmuted] = useState(false);
  const mute = (next: boolean): void => {
    setUnmuted(false);
    matters.mute!(item, next).catch(() => setUnmuted(true));
  };
  const entries: MenuEntry[] = [
    { id: "chat", icon: ChatIcon, label: tr("standing.page.chat"), onSelect: () => matters.chat(item) },
    ...(matters.mute ? [{ id: "mute", icon: matter.muted ? BellIcon : BellOffIcon, label: tr(matter.muted ? "standing.matter.unmute" : "standing.matter.mute"), onSelect: () => mute(!matter.muted) }] : []),
    ...(needs ? [{ id: "close", icon: CloseIcon, label: tr("standing.page.notNeeded"), onSelect: () => { void act("accept"); } }] : []),
  ];
  /** One place at the end of the line: the way in, its menu once it is unfolded, or the crossed bell. */
  const slotted = (muted && !!matters.mute) || unfolded;

  // Kept here: what is undone draws the need anew, and this has to outlive it.
  const [refused, setRefused] = useState(false);
  const act = (what: MatterAct): Promise<boolean> => {
    setRefused(false);
    return matters.act(item, what).then(() => true, () => { setRefused(true); return false; });
  };
  return (
    <div className="matter" data-turn={move.turn} data-where={where} data-quiet={quiet || undefined} data-asks={asks === "asks" || undefined} data-paged={paged || undefined} data-leaving={held || undefined} data-of={matter.id} data-slot={slotted || undefined}
      onContextMenu={over ? undefined : (event) => {
        if (event.target instanceof Element && event.target.closest(".matter-need")) return;
        event.preventDefault();
        setMenu(true);
      }}
    >
      <button
        ref={line} type="button" className="matter-open" aria-expanded={needs && !open && !paged && !held ? false : undefined} aria-current={paged || undefined}
        onClick={(event) => {
          if (!needs || open || held) { matters.open(item); return; }
          if (where === "stream") hold(event.currentTarget);
          onUnfold();
        }}
      >
        <MatterSign turn={out ? "it" : leaving?.state === "gone" ? "theirs" : move.turn} state={out ? "working" : leaving?.state === "gone" ? "waiting" : leaving?.state === "failed" || leaving?.state === "unknown" ? "failed" : leaving?.state === "stopped" ? "paused" : move.state} />
        <span className="matter-words">
          <span className="matter-name">{matter.title}</span>
          {tells ? <span className="matter-say"><LeavingSay leaving={leaving} holds={matters.holds} id={matter.id} time={time} informal={matters.informal} /></span> : asks !== "asks" && <Say>{say}</Say>}
          {draft && <span className="matter-draft" dir="auto">{draft}</span>}
        </span>
        <span ref={end} className="matter-end">
          {stamp && <span className="matter-stamp">{stamp}</span>}
          <Icon icon={needs && !open && !held ? ChevronDownIcon : ChevronRightIcon} size="sm" />
        </span>
      </button>
      {slotted && (
        <button
          ref={slot} type="button" className="matter-slot" onFocus={onFocus} onBlur={onBlur}
          aria-label={muted ? tr("standing.matter.muted", { title: matter.title }) : tr("standing.more")} {...(muted ? {} : { "aria-haspopup": "menu" as const, "aria-expanded": menu })}
          onClick={(event) => pressed(event, () => { if (muted) mute(false); else setMenu((open) => !open); })}
        ><Icon icon={muted ? BellOffIcon : MoreIcon} size="sm" /></button>
      )}
      {!over && <Menu label={tr("standing.more")} open={menu} onOpenChange={setMenu} anchorRef={slotted ? slot : end} returnFocusRef={slotted ? slot : line} entries={entries} align="end">{() => null}</Menu>}
      {unmuted && <p className="matter-note matter-refused" role="alert">{tr("standing.matter.notKept")}</p>}
      {held && !paged && (
        <div className="matter-need" onFocus={onFocus} onBlur={onBlur}><LeavingNeed item={item} matters={matters} leaving={leaving} time={time} /></div>
      )}
      {unfolded && (
        <div className="matter-need" onFocus={onFocus} onBlur={onBlur}>
          <MatterNeed item={item} matters={matters} seen={where === "list" || !matters.covered} onAct={act} onAsking={setAsking} onRefused={setRefused} />
        </div>
      )}
      {undo && (
        <div className="matter-need" onFocus={onFocus} onBlur={onBlur}>
          <div className="matter-acts">
            <PressAct press={`${matter.id}:reopen`} onPress={() => { void act("reopen"); }}>{tr("standing.matter.back")}</PressAct>
          </div>
        </div>
      )}
      {refused && (unfolded || undo) && <p className="matter-note matter-refused" role="alert">{tr("standing.matter.notKept")}</p>}
    </div>
  );
}

/** A matter among the entries of a day: its living line, or the mark of where it once stood. */
export function MatterEntry({ entry }: StandingEntryProps) {
  const matters = useMattersOptional();
  const item = matters?.byId.get(String(entry.data?.matter ?? ""));
  if (!matters || !item) return null;
  if (entry.data?.trace || entry.at !== item.matter.spokeAt) {
    return (
      <button type="button" className="matter-trace" onClick={() => matters.open(item)}>
        <i aria-hidden="true" /><span><b>{item.matter.title}</b> {tr("standing.matter.branched")}</span>
      </button>
    );
  }
  const { id } = item.matter;
  return (
    <MatterLine
      item={item} matters={matters} where="stream" open={matters.unfolded.has(id)} quiet={matters.lead !== id}
      onUnfold={() => matters.unfold(id)}
    />
  );
}
